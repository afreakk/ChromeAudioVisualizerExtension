import {
    AudioDataEvent,
    AudioProblemEvent,
    audioProblem,
    ButterChurnAudioDataDto,
    captureSource,
    GenericEvent,
    InitiateStreamEvent,
    messageAction,
    messageTarget,
    NormalAudioDataDto,
    type SetFpsEvent,
    type StartStreamEvent,
    streamType,
} from '@/src/utils/eventMessage';

// Extend Window interface for offscreen-specific properties
declare global {
    interface Window {
        captureIsActive: boolean;
    }
}

let currentStreamType: streamType | null = null;
let stream: MediaStream | null = null;
let audioContext: AudioContext | null = null;

const numSamplesNormal = 2048;
const numSamplesButterChurn = 1024;

// Pre-allocated buffers to avoid per-frame GC pressure
const normalDataArray = new Uint8Array(numSamplesNormal / 4);
const butterChurnDataArray = new Uint8Array(numSamplesButterChurn);
const butterChurnDataArrayL = new Uint8Array(numSamplesButterChurn);
const butterChurnDataArrayR = new Uint8Array(numSamplesButterChurn);

// Pre-allocated plain arrays for message serialization (avoids Array.from() per frame)
const normalPlainArray: number[] = new Array(numSamplesNormal / 4).fill(0);
const butterChurnPlainArray: number[] = new Array(numSamplesButterChurn).fill(0);
const butterChurnPlainArrayL: number[] = new Array(numSamplesButterChurn).fill(0);
const butterChurnPlainArrayR: number[] = new Array(numSamplesButterChurn).fill(0);

function copyToPlainArray(src: Uint8Array, dst: number[]): void {
    for (let i = 0; i < src.length; i++) {
        dst[i] = src[i];
    }
}

let analyserNormal: AnalyserNode | null = null;
let analyserButterChurn: AnalyserNode | null = null;
let analyserButterChurnL: AnalyserNode | null = null;
let analyserButterChurnR: AnalyserNode | null = null;

// Stream ID - will be set when InitiateStreamEvent is received
// Note: Stream IDs become invalid after hot-reload, so we request a new one from background when needed
let initiateStreamId: string | null = null;
let lastCaptureSource: captureSource = captureSource.tab;

// Dynamic FPS matching - capture rate adapts to render rate
let captureInterval = 17; // Default 60fps (1000/60 ≈ 17ms)
let targetFps = 60;
let captureTimeoutId: ReturnType<typeof setTimeout> | null = null;
let captureTick: (() => void) | null = null;
let captureScheduledAt = 0;

// Apply a new capture interval to the pending capture at once, measured from when it was scheduled:
// a window coming back from 1 Hz must not wait out the rest of a 1 s timer.
function rescheduleCapture(): void {
    if (captureTimeoutId === null || captureTick === null) return;
    clearTimeout(captureTimeoutId);
    captureTimeoutId = setTimeout(captureTick, Math.max(0, captureScheduledAt + captureInterval - performance.now()));
}

// Stream recovery backoff
const MAX_STREAM_RETRIES = 5;
const BASE_RETRY_DELAY_MS = 500;
let streamRetryCount = 0;
let retryTimeoutId: ReturnType<typeof setTimeout> | null = null;
let recoveryState: 'idle' | 'pending' = 'idle';

/** Tell the animation window about capture state (it shows or hides the no-audio notice). */
function notifyAnimation(event: GenericEvent): void {
    try {
        chrome.runtime.sendMessage(event.toMessage()).catch(() => {
            // Receiving end may not exist if the animation window is closed
        });
    } catch (_e) {
        // Extension context may be invalidated
    }
}

function notifyBackgroundCaptureEnded(): void {
    try {
        chrome.runtime
            .sendMessage(new GenericEvent(messageTarget.background, messageAction.captureEnded).toMessage())
            .catch(() => {});
    } catch (_e) {
        // Extension context may be invalidated
    }
}

function scheduleRecovery(): void {
    if (recoveryState === 'pending') {
        return;
    }

    recoveryState = 'pending';
    streamRetryCount++;

    if (streamRetryCount > MAX_STREAM_RETRIES) {
        recoveryState = 'idle';
        // biome-ignore lint/suspicious/noConsole: permanent capture loss must be visible in the offscreen console
        console.error(`Stream recovery failed after ${MAX_STREAM_RETRIES} attempts, giving up`);
        notifyAnimation(new AudioProblemEvent(audioProblem.recoveryFailed));
        return;
    }

    const delay = BASE_RETRY_DELAY_MS * 2 ** (streamRetryCount - 1);
    // biome-ignore lint/suspicious/noConsole: recovery attempts should be traceable when debugging capture drops
    console.warn(`Stream recovery attempt ${streamRetryCount}/${MAX_STREAM_RETRIES}, retrying in ${delay}ms`);

    retryTimeoutId = setTimeout(() => {
        recoveryState = 'idle';
        retryTimeoutId = null;
        const requestNewStream = new InitiateStreamEvent(
            messageTarget.background,
            messageAction.initiateStream,
            '',
            lastCaptureSource,
        );
        try {
            chrome.runtime.sendMessage(requestNewStream.toMessage());
        } catch (_e) {
            // Receiving end may not exist
        }
    }, delay);
}

chrome.runtime.onMessage.addListener((message: GenericEvent | StartStreamEvent | InitiateStreamEvent | SetFpsEvent) => {
    // Only process messages targeted at offscreen
    if (message.target !== messageTarget.offscreen) {
        return;
    }

    switch (message.action) {
        case messageAction.toggleFullScreen: {
            const fullScreenEventMessage = new GenericEvent(messageTarget.animation, messageAction.toggleFullScreen);
            try {
                chrome.runtime.sendMessage(fullScreenEventMessage.toMessage());
            } catch (_e) {
                // Receiving end may not exist if animation window is closed
            }
            break;
        }
        case messageAction.startStream: {
            const startStreamMessage = message as StartStreamEvent;
            currentStreamType = startStreamMessage.streamType;
            startStream();
            break;
        }
        case messageAction.initiateStream: {
            const initiateStreamMessage = message as InitiateStreamEvent;
            initiateStreamId = initiateStreamMessage.streamId;
            lastCaptureSource = initiateStreamMessage.source ?? captureSource.tab;
            initiateStream(initiateStreamId, lastCaptureSource)
                .then(() => {
                    // After successfully initiating stream, start the capture loop if we have a stream type
                    if (currentStreamType !== null) {
                        startStream();
                    }
                })
                .catch(() => {
                    // initiateStream already released this attempt and scheduled recovery
                });
            break;
        }
        case messageAction.stopStream: {
            // Background stopped this capture (window closed, or a source switch that sends its own
            // initiate-stream next). Forget the source so the next window's startStream can't
            // reopen the mic through the retry and recovery paths: each window starts on Tab.
            lastCaptureSource = captureSource.tab;
            stopStream();
            // This document outlives the window (closed, or capture restarted): the next window must
            // start at the default rate, not at a minimized window's 1 Hz
            captureInterval = 17;
            targetFps = 60;
            break;
        }
        case messageAction.setFps: {
            const fpsMessage = message as SetFpsEvent;
            targetFps = fpsMessage.fps;
            // Calculate capture interval from FPS (with small buffer to ensure fresh data)
            captureInterval = Math.round(1000 / targetFps);
            // Clamp to reasonable range (8ms = 120fps max, 33ms = 30fps min). The sandbox asks for 1 fps
            // while its window renders nothing (minimized, hidden): then send once a second, which
            // still wakes the service worker well within its 30 s idle timeout.
            captureInterval = targetFps <= 1 ? 1000 : Math.max(8, Math.min(33, captureInterval));
            rescheduleCapture();
            break;
        }
    }
});
async function initiateStream(streamId: string, streamSource: captureSource) {
    let nextStream: MediaStream | null = null;
    let nextAudioContext: AudioContext | null = null;
    try {
        if (streamSource === captureSource.microphone) {
            nextStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } else {
            nextStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    mandatory: {
                        chromeMediaSource: 'tab',
                        chromeMediaSourceId: streamId,
                    },
                } as MediaTrackConstraints,
            });
        }
        nextAudioContext = new AudioContext();

        const source = nextAudioContext.createMediaStreamSource(nextStream);
        // Create the normal analyser
        const nextAnalyserNormal = nextAudioContext.createAnalyser();
        nextAnalyserNormal.fftSize = numSamplesNormal;
        source.connect(nextAnalyserNormal);
        // Tab capture mutes the original tab audio, so we route it back to the speakers.
        // Microphone input isn't muted by the OS — routing it would cause feedback.
        if (streamSource !== captureSource.microphone) {
            nextAnalyserNormal.connect(nextAudioContext.destination);
        }

        // Create the butterchurn analysers
        const nextAnalyserButterChurn = nextAudioContext.createAnalyser();
        nextAnalyserButterChurn.smoothingTimeConstant = 0.0;
        nextAnalyserButterChurn.fftSize = numSamplesButterChurn;

        const nextAnalyserButterChurnL = nextAudioContext.createAnalyser();
        nextAnalyserButterChurnL.smoothingTimeConstant = 0.0;
        nextAnalyserButterChurnL.fftSize = numSamplesButterChurn;

        const nextAnalyserButterChurnR = nextAudioContext.createAnalyser();
        nextAnalyserButterChurnR.smoothingTimeConstant = 0.0;
        nextAnalyserButterChurnR.fftSize = numSamplesButterChurn;

        source.connect(nextAnalyserButterChurn);

        const splitter = nextAudioContext.createChannelSplitter(2);

        source.connect(splitter);
        splitter.connect(nextAnalyserButterChurnL, 0);
        splitter.connect(nextAnalyserButterChurnR, 1);

        // Release a capture this one replaces: its tab would stay captured and its context would
        // keep playing to the speakers.
        const oldStream = stream;
        const oldContext = audioContext;

        // A track ends when its source goes away (captured tab closed or crashed, mic unplugged),
        // not on our own track.stop(). Background then stops the capture and tells the window.
        const capturedStream = nextStream;
        for (const track of capturedStream.getAudioTracks()) {
            track.addEventListener('ended', () => {
                if (stream !== capturedStream) return;
                notifyBackgroundCaptureEnded();
            });
        }

        stream = nextStream;
        audioContext = nextAudioContext;
        analyserNormal = nextAnalyserNormal;
        analyserButterChurn = nextAnalyserButterChurn;
        analyserButterChurnL = nextAnalyserButterChurnL;
        analyserButterChurnR = nextAnalyserButterChurnR;
        if (oldStream) {
            for (const track of oldStream.getTracks()) {
                track.stop();
            }
        }
        oldContext?.close().catch(() => {});

        window.captureIsActive = true;
        streamRetryCount = 0; // Reset on success
        recoveryState = 'idle';
    } catch (error) {
        // Clear the invalid stream ID synchronously before awaiting close(),
        // so a newer initiateStream cannot have its fresh ID clobbered.
        if (initiateStreamId === streamId) {
            initiateStreamId = null;
        }
        // Release resources obtained in this attempt so a captured tab does not
        // stay muted or leak streams/contexts across recovery retries.
        if (nextStream) {
            for (const track of nextStream.getTracks()) {
                track.stop();
            }
        }
        if (nextAudioContext) {
            try {
                await nextAudioContext.close();
            } catch {
                // Ignore close errors so recovery still runs and the original error propagates
            }
        }
        scheduleRecovery();
        throw error; // Re-throw so caller knows it failed
    }
    notifyAnimation(new GenericEvent(messageTarget.animation, messageAction.audioStarted));
}

async function startStream() {
    // Clear any existing capture loop before starting a new one
    if (captureTimeoutId !== null) {
        clearTimeout(captureTimeoutId);
        captureTimeoutId = null;
    }

    const updateAudioDataEvent = async () => {
        captureTimeoutId = null; // this capture is no longer pending
        if (!window.captureIsActive) {
            const savedStreamId = initiateStreamId;
            const savedSource = lastCaptureSource;
            const canRetryLocally = savedSource === captureSource.microphone || savedStreamId !== null;
            if (canRetryLocally) {
                try {
                    await stopStream();
                    await initiateStream(savedStreamId ?? '', savedSource);
                } catch {
                    // initiateStream's error handler schedules recovery
                    return;
                }
            } else {
                scheduleRecovery();
                return;
            }
        }
        const captureTimestamp = Date.now(); // Capture timestamp as early as possible (using Date.now() for cross-context synchronization)

        if (currentStreamType === streamType.normal && analyserNormal !== null) {
            analyserNormal.getByteFrequencyData(normalDataArray);

            copyToPlainArray(normalDataArray, normalPlainArray);
            const audioData = new NormalAudioDataDto(normalPlainArray, captureTimestamp);
            const audioDataMessage = new AudioDataEvent(
                messageTarget.animation,
                messageAction.updateAudioData,
                audioData,
            );
            try {
                chrome.runtime.sendMessage(audioDataMessage.toMessage());
            } catch (_e) {
                // Receiving end may not exist if animation window is closed
            }
        } else if (
            currentStreamType === streamType.butterChurn &&
            analyserButterChurn !== null &&
            analyserButterChurnL !== null &&
            analyserButterChurnR !== null
        ) {
            analyserButterChurn.getByteTimeDomainData(butterChurnDataArray);
            analyserButterChurnL.getByteTimeDomainData(butterChurnDataArrayL);
            analyserButterChurnR.getByteTimeDomainData(butterChurnDataArrayR);

            copyToPlainArray(butterChurnDataArray, butterChurnPlainArray);
            copyToPlainArray(butterChurnDataArrayL, butterChurnPlainArrayL);
            copyToPlainArray(butterChurnDataArrayR, butterChurnPlainArrayR);
            const audioData = new ButterChurnAudioDataDto(
                butterChurnPlainArray,
                butterChurnPlainArrayL,
                butterChurnPlainArrayR,
                captureTimestamp,
            );
            const audioDataMessage = new AudioDataEvent(
                messageTarget.animation,
                messageAction.updateAudioData,
                audioData,
            );
            try {
                chrome.runtime.sendMessage(audioDataMessage.toMessage());
            } catch (_e) {
                // Receiving end may not exist if animation window is closed
            }
        }

        // Dynamic capture rate - matches render FPS
        captureScheduledAt = performance.now();
        captureTimeoutId = setTimeout(updateAudioDataEvent, captureInterval);
    };
    captureTick = updateAudioDataEvent;

    updateAudioDataEvent();
}

async function stopStream() {
    window.captureIsActive = false;
    initiateStreamId = null;
    streamRetryCount = 0;
    recoveryState = 'idle';
    if (retryTimeoutId !== null) {
        clearTimeout(retryTimeoutId);
        retryTimeoutId = null;
    }
    if (captureTimeoutId !== null) {
        clearTimeout(captureTimeoutId);
        captureTimeoutId = null;
    }
    // Null globals synchronously, then await close() on a local ref. If a new
    // initiateStream runs while close() is pending, it must not see its fresh
    // globals overwritten when we resume.
    const oldStream = stream;
    const oldContext = audioContext;
    stream = null;
    audioContext = null;
    analyserNormal = null;
    analyserButterChurn = null;
    analyserButterChurnL = null;
    analyserButterChurnR = null;
    if (oldStream) {
        for (const track of oldStream.getTracks()) {
            track.stop();
        }
    }
    if (oldContext) {
        await oldContext.close();
    }
}
