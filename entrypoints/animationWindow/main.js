import { audioHasSound, hideAudioNotice, showAudioNotice } from '@/src/utils/audioNotice';
import { audioChannelName, audioProblem, captureSource, messageAction, messageTarget } from '@/src/utils/eventMessage';
import { STORAGE_PREFIX } from '@/src/utils/settings';

let theFrame = null;

/**
 * Offscreen documents are headless and can't display a permission prompt, so
 * microphone permission must be acquired from a visible extension context
 * first. Once granted for the extension origin, it persists and the offscreen
 * document's getUserMedia call succeeds silently. Called only when background
 * requests a mic prime during a warm Tab→Mic restart.
 */
async function runMicrophonePrime() {
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        for (const track of stream.getTracks()) track.stop();
        chrome.runtime.sendMessage({
            target: messageTarget.background,
            action: messageAction.micPrimeSucceeded,
        });
    } catch (err) {
        // biome-ignore lint/suspicious/noConsole: surface missing mic permission so the user sees it
        console.error(
            'Microphone permission denied. Grant it via chrome://extensions → this extension → Details → Site settings → Microphone → Allow.',
            err,
        );
        try {
            chrome.runtime.sendMessage({
                target: messageTarget.background,
                action: messageAction.primeMicrophoneFailed,
            });
        } catch {
            // Receiving end may not exist
        }
    }
}

/** Read all saved settings from localStorage and return as { settingsName: jsonValue } */
function getAllStoredSettings() {
    const entries = {};
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(STORAGE_PREFIX)) {
            const settingsName = key.slice(STORAGE_PREFIX.length);
            entries[settingsName] = localStorage.getItem(key);
        }
    }
    return entries;
}

window.addEventListener('load', function () {
    theFrame = document.getElementById('theFrame');
    // Keys go to the focused document: focus the sandbox, which hosts the scene and the settings panel
    theFrame?.focus();
    theFrame?.contentWindow?.postMessage(
        { target: 'animation', action: 'animation-ready', storedSettings: getAllStoredSettings() },
        '*',
    );
});

// Tab capture can fail before this window listens, so ask background once whether it did.
chrome.runtime
    .sendMessage({ target: messageTarget.background, action: messageAction.getAudioProblem })
    .then((response) => {
        if (response?.problem) showAudioNotice(response.problem);
    })
    .catch(() => {
        // Background unreachable: nothing to show
    });

// First-run hint: capture works but the tab (or mic input) plays nothing yet (the user hasn't pressed play, or
// started from a page with no sound). Decided per frame on capture timestamps, not by a timer, so a
// main thread blocked by a slow scene build can't show it ahead of queued frames with sound. Shown
// at most once per capture (each new capture: source switch, capture moved to another tab, restart);
// after the first sound the check stops, so later quiet parts or pauses can't show it.
const NO_SOUND_HINT_MS = 5000;
let soundHeard = false;
let noSoundHintShown = false;
let firstSilentFrameTime = null;
// Frames captured before the last new capture (still in flight from the old one) are ignored
let ignoreFramesBefore = 0;

/** Start the "No sound yet" check over for a new capture. */
function restartNoSoundCheck() {
    soundHeard = false;
    noSoundHintShown = false;
    firstSilentFrameTime = null;
    ignoreFramesBefore = Date.now();
}

// The capture source background runs, for the hint's text. The window always opens on Tab; background
// says which source runs in every restart-capture ack (each dropdown change, success or failure), in
// capture-source-changed (the mic track ended: back to Tab, nothing captured) and in
// close-settings-window (the embedded panel is rebuilt with it).
let activeSource = captureSource.tab;

/** A new source gets its own "No sound yet" check: a hint about the old source goes, and silence
 *  from the new one can show it again (once). */
function setActiveSource(value) {
    const next = value === captureSource.microphone ? captureSource.microphone : captureSource.tab;
    if (next === activeSource) return;
    activeSource = next;
    restartNoSoundCheck();
    hideAudioNotice(audioProblem.noSoundYet);
}

/** Called with every audio frame from offscreen (number[] arrays, see the channel handler below). */
function checkForSound(audioData) {
    const frameTime = audioData?.timestamp ?? Date.now();
    if (soundHeard || frameTime < ignoreFramesBefore) return;
    if (audioHasSound(audioData)) {
        soundHeard = true;
        hideAudioNotice(audioProblem.noSoundYet);
    } else if (!noSoundHintShown) {
        firstSilentFrameTime ??= frameTime;
        if (frameTime - firstSilentFrameTime > NO_SOUND_HINT_MS) {
            noSoundHintShown = true;
            showAudioNotice(audioProblem.noSoundYet, activeSource);
        }
    }
}

// Per-frame audio from offscreen arrives on a BroadcastChannel as Uint8Arrays. Scenes expect number[],
// so convert here, once, into reused plain arrays (postMessage copies them synchronously). Relaying
// the channel's cloned object as-is cost the sandbox 2.5-3.5 ms per Butterchurn frame to deserialize.
const plainAudioArrays = new Map();
function toPlainArray(key, src) {
    let dst = plainAudioArrays.get(key);
    if (!dst || dst.length !== src.length) {
        dst = new Array(src.length).fill(0);
        plainAudioArrays.set(key, dst);
    }
    for (let i = 0; i < src.length; i++) {
        dst[i] = src[i];
    }
    return dst;
}
new BroadcastChannel(audioChannelName).onmessage = (e) => {
    const message = e.data;
    if (message?.action !== messageAction.updateAudioData || !message.audioData) return;
    const audioData = {};
    for (const [key, value] of Object.entries(message.audioData)) {
        audioData[key] = ArrayBuffer.isView(value) ? toPlainArray(key, value) : value;
    }
    checkForSound(audioData);
    theFrame?.contentWindow?.postMessage({ target: message.target, action: message.action, audioData }, '*');
};

chrome.runtime.onMessage.addListener((message) => {
    if (
        message.action === messageAction.restartCaptureAck ||
        message.action === messageAction.captureSourceChanged
    ) {
        setActiveSource(message.activeSource);
    }
    if (message.action === messageAction.closeSettingsWindow && message.source) setActiveSource(message.source);
    if (message.target === messageTarget.animation && message.action === messageAction.audioProblem) {
        showAudioNotice(message.problem);
        return;
    }
    // Offscreen started a capture (first one, capture moved to another tab, restart): it gets its own check
    if (message.target === messageTarget.animation && message.action === messageAction.audioStarted) {
        restartNoSoundCheck();
        hideAudioNotice();
        return;
    }
    if (message.target === messageTarget.animation && message.action === messageAction.primeMicrophone) {
        runMicrophonePrime();
        return;
    }
    if (
        message.target === messageTarget.animation &&
        message.action === messageAction.toggleFullScreen
    ) {
        if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen();
        } else if (document.exitFullscreen) {
            document.exitFullscreen();
        }
    }
    theFrame?.contentWindow?.postMessage(message, '*');
});

// Only forward messages that target extension contexts (background, offscreen, settings)
// to avoid broadcasting high-frequency internal sandbox messages to all extension contexts
const forwardTargets = new Set([messageTarget.background, messageTarget.offscreen, messageTarget.settings]);

window.addEventListener('storage', (e) => {
    if (!e.key?.startsWith(STORAGE_PREFIX)) return;
    const settingsName = e.key.slice(STORAGE_PREFIX.length);
    theFrame?.contentWindow?.postMessage(
        { target: messageTarget.animation, action: messageAction.updateSettingsCache, key: settingsName, value: e.newValue },
        '*',
    );
});

window.addEventListener('message', function (e) {
    if (!e.data) {
        return;
    }

    // Handle settings save requests from the sandbox
    if (e.data.action === messageAction.saveSettings) {
        localStorage.setItem(STORAGE_PREFIX + e.data.key, e.data.value);
        return;
    }

    if (!forwardTargets.has(e.data.target)) {
        return;
    }
    try {
        chrome.runtime.sendMessage(e.data);
    } catch (_ex) {
        // Receiving end may not exist if extension context is invalidated
    }
});
