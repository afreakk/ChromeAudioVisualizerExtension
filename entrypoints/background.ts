import { SettingsWindowEvent } from '@/src/userInterface/settings/events/SettingsWindowEvent';
import {
    AudioProblemEvent,
    audioProblem,
    CaptureSourceChangedEvent,
    captureSource,
    GenericEvent,
    InitiateStreamEvent,
    messageAction,
    messageTarget,
    RestartCaptureAckEvent,
    type RestartCaptureEvent,
} from '@/src/utils/eventMessage';

type BackgroundMessage = SettingsWindowEvent | GenericEvent | RestartCaptureEvent;

function toCaptureSource(value: unknown): captureSource {
    return value === captureSource.microphone ? captureSource.microphone : captureSource.tab;
}

export default defineBackground(() => {
    let streaming = false;
    let animationWindowId: number | null = null;
    let settingsWindowId: number | null = null;
    let settingsWindowOpening = false;
    let tabId: number | null = null;
    let activeCaptureSource: captureSource = captureSource.tab;
    let priorCaptureSource: captureSource = captureSource.tab;
    let restartInFlight = false;
    let pendingRestartNonce: string | null = null;
    // Restarts that arrived while another was in flight. Their failure acks wait for its outcome,
    // so they carry the source that really runs (set early to the restart's target).
    let rejectedRestartNonces: string[] = [];
    let awaitingMicPrime = false;
    // Set after a service-worker restart adopted an open visualizer without finding a tab capture:
    // the offscreen document may be capturing the microphone. Until a restart ack, offscreen
    // recovery or closing the window tells us the real source, clicks only focus.
    let sourceUnknown = false;
    // Why the current animation window has no audio. Kept for the window to ask for on load,
    // because a capture failure at startup happens before the window can receive messages.
    let currentAudioProblem: audioProblem | null = null;
    // The captured track ended and capture was stopped on purpose: offscreen's retry requests
    // (sent on every scene build) must not start a capture the user didn't pick. Cleared when the
    // user starts one (icon click, dropdown) or the window closes.
    let stoppedAfterTrackEnded = false;

    function reportAudioProblem(problem: audioProblem): void {
        currentAudioProblem = problem;
        try {
            chrome.runtime.sendMessage(new AudioProblemEvent(problem).toMessage()).catch(() => {
                // The window may not be listening yet; it asks for currentAudioProblem on load.
            });
        } catch (_e) {
            // Receiving end may not exist
        }
    }

    function flushRejectedRestarts(): void {
        for (const nonce of rejectedRestartNonces) {
            chrome.runtime
                .sendMessage(new RestartCaptureAckEvent(nonce, false, activeCaptureSource).toMessage())
                .catch(() => {});
        }
        rejectedRestartNonces = [];
    }

    function sendRestartAck(success: boolean): void {
        if (pendingRestartNonce === null) return;
        flushRejectedRestarts();
        const ack = new RestartCaptureAckEvent(pendingRestartNonce, success, activeCaptureSource);
        try {
            chrome.runtime.sendMessage(ack.toMessage()).catch(() => {});
        } catch (_e) {
            // Receiving end may not exist
        }
        pendingRestartNonce = null;
        restartInFlight = false;
        awaitingMicPrime = false;
        sourceUnknown = false; // the ack above told the UI the authoritative source
    }

    async function initiateTabStream(targetTabId: number) {
        const streamId = await chrome.tabCapture.getMediaStreamId({
            targetTabId: targetTabId,
        });
        sendTabStream(streamId);
    }

    function sendTabStream(streamId: string) {
        const startStreamMessage = new InitiateStreamEvent(
            messageTarget.offscreen,
            messageAction.initiateStream,
            streamId,
            captureSource.tab,
        );
        // MV3 sendMessage returns a promise; a missing receiver rejects it rather than throwing.
        chrome.runtime.sendMessage(startStreamMessage.toMessage()).catch(() => {});
        streaming = true;
    }

    function initiateMicrophoneStream() {
        const initiate = new InitiateStreamEvent(
            messageTarget.offscreen,
            messageAction.initiateStream,
            '',
            captureSource.microphone,
        );
        chrome.runtime.sendMessage(initiate.toMessage());
        streaming = true;
    }

    // Re-initiate stream after hot-reload, using the source the offscreen document reports.
    async function reinitiateStream(source: captureSource) {
        activeCaptureSource = source;
        sourceUnknown = false;
        if (source === captureSource.microphone) {
            initiateMicrophoneStream();
            return;
        }
        const [audibleTab] = await chrome.tabs.query({ audible: true });
        if (audibleTab?.id) {
            await initiateTabStream(audibleTab.id);
        } else {
            // biome-ignore lint/suspicious/noConsole: surface missing audible tab during hot-reload recovery
            console.warn('reinitiateStream: no audible tab found');
        }
    }

    function stopStream() {
        const stopStreamMessage = new GenericEvent(messageTarget.offscreen, messageAction.stopStream);
        chrome.runtime.sendMessage(stopStreamMessage.toMessage()).catch(() => {});
        streaming = false;
    }

    /** Bring the visualizer window to the front, restoring it first if it is minimized. */
    async function focusAnimationWindow(): Promise<void> {
        if (animationWindowId === null) return;
        try {
            const win = await chrome.windows.get(animationWindowId);
            await chrome.windows.update(
                animationWindowId,
                win.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true },
            );
        } catch (error) {
            // biome-ignore lint/suspicious/noConsole: focus failures should be visible in extension logs
            console.warn('Could not focus the visualizer window:', error);
        }
    }

    /** True for tabs in the extension's own windows (visualizer, settings) or showing its pages. */
    function isOwnTab(tab: chrome.tabs.Tab): boolean {
        if (tab.windowId === animationWindowId || tab.windowId === settingsWindowId) return true;
        return tab.url?.startsWith(chrome.runtime.getURL('')) ?? false;
    }

    /**
     * Capture `targetTabId` for the already-open visualizer window, replacing whatever the
     * offscreen document captures now. The stream id is requested before anything is stopped, so a tab
     * that cannot be captured (chrome:// pages, the Web Store, a tab that is already captured, any
     * getMediaStreamId error) leaves the running capture, tabId and `streaming` as they were.
     * Holds restartInFlight so a capture-source restart from the dropdown cannot interleave; it gets
     * a reject ack instead. restartInFlight is always released.
     */
    async function captureTabForOpenWindow(targetTabId: number): Promise<void> {
        restartInFlight = true;
        priorCaptureSource = activeCaptureSource;
        try {
            const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId });
            if (animationWindowId === null) return; // closed while we waited
            // Always stop first (idempotent): after a service-worker restart `streaming` can be
            // false while the offscreen document still runs a capture (e.g. the microphone).
            stopStream();
            tabId = targetTabId;
            stoppedAfterTrackEnded = false;
            sendTabStream(streamId);
        } catch (error) {
            // biome-ignore lint/suspicious/noConsole: capture failures should be visible in extension logs
            console.warn('Could not capture the clicked tab:', error);
        } finally {
            restartInFlight = false;
            flushRejectedRestarts();
        }
    }

    /**
     * After the service worker was stopped and restarted, its in-memory state is gone while the
     * visualizer window, its settings pop-out and the capture in the offscreen document may still
     * be running. Adopt the windows, and the tab this extension is capturing, so a click focuses
     * the visualizer instead of opening a second one. If no tab capture is found, the source may be
     * the microphone or a failed capture: sourceUnknown is set and clicks only focus.
     */
    async function adoptOpenWindows(): Promise<void> {
        try {
            const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
            const windowOf = (page: string) =>
                contexts.find((c) => c.windowId >= 0 && c.documentUrl?.startsWith(chrome.runtime.getURL(page)))
                    ?.windowId;
            const visualizerWindowId = windowOf('animationWindow.html');
            if (visualizerWindowId === undefined) return;
            animationWindowId = visualizerWindowId;
            settingsWindowId = windowOf('settingsWindow.html') ?? null;
            const captured = (await chrome.tabCapture.getCapturedTabs()).find(
                (c) => c.status === 'active' || c.status === 'pending',
            );
            if (!captured) {
                sourceUnknown = true;
                return;
            }
            tabId = captured.tabId;
            activeCaptureSource = captureSource.tab;
            streaming = true;
        } catch (error) {
            // biome-ignore lint/suspicious/noConsole: adoption failures should be visible in extension logs
            console.warn('Could not look up open extension windows:', error);
        }
    }

    // Set while a click is being handled, so a double click cannot open two windows.
    let actionInFlight = false;

    chrome.action.onClicked.addListener(async (tab) => {
        if (actionInFlight) {
            await focusAnimationWindow();
            return;
        }
        actionInFlight = true;
        try {
            if (animationWindowId === null) await adoptOpenWindows();
            if (animationWindowId !== null) {
                // The window is already open. In Tab mode, move the capture to the clicked tab if it
                // is not the captured one (or the capture failed, e.g. it started on a chrome:// or
                // New Tab page), whether or not that tab plays sound. A tab that cannot be captured
                // keeps the running capture (see captureTabForOpenWindow). Microphone mode, a restart
                // in flight and an adopted window with an unknown source (sourceUnknown) only focus.
                if (
                    !sourceUnknown &&
                    (!streaming || tab.id !== tabId) &&
                    !restartInFlight &&
                    activeCaptureSource === captureSource.tab &&
                    tab.id !== undefined &&
                    !isOwnTab(tab)
                ) {
                    await captureTabForOpenWindow(tab.id);
                }
                await focusAnimationWindow();
                return;
            }
            await startVisualizer(tab);
        } finally {
            actionInFlight = false;
        }
    });

    async function startVisualizer(tab: chrome.tabs.Tab) {
        tabId = tab.id as number;
        // captureSource is session-only and always starts on Tab. The sandbox dropdown
        // drives later switches via restart-capture messages that carry the new source.
        activeCaptureSource = captureSource.tab;
        currentAudioProblem = null;
        stoppedAfterTrackEnded = false;
        let windowOpened = false;

        try {
            const existingContexts = await chrome.runtime.getContexts({});
            const offscreenDocument = existingContexts.find((c) => c.contextType === 'OFFSCREEN_DOCUMENT');
            if (!offscreenDocument) {
                await chrome.offscreen.createDocument({
                    url: 'offscreenWindow.html',
                    reasons: [chrome.offscreen.Reason.USER_MEDIA],
                    justification: 'Audio visualization capture and processing',
                });
            }

            const win = await chrome.windows.create({
                url: chrome.runtime.getURL('animationWindow.html'),
                type: 'popup',
                width: 1600,
                height: 900,
            });
            if (!win) {
                throw new Error('Failed to create animation window');
            }
            animationWindowId = win.id as number;
            windowOpened = true;

            await initiateTabStream(tabId);
        } catch (error) {
            // biome-ignore lint/suspicious/noConsole: startup failures should be visible in extension logs
            console.error('Failed to start visualization:', error);
            streaming = false;
            if (windowOpened) {
                reportAudioProblem(audioProblem.tabCaptureFailed);
            }
        }
    }

    chrome.runtime.onMessage.addListener((message: BackgroundMessage, _sender, sendResponse) => {
        // Offscreen tells the animation window that capture started; the problem is over.
        if (message.action === messageAction.audioStarted) {
            currentAudioProblem = null;
            return;
        }
        // Only handle messages targeted at background
        if (message.target !== messageTarget.background) {
            return;
        }

        // Offscreen: the captured track ended.
        if (message.action === messageAction.captureEnded) {
            captureEnded();
            return;
        }

        // The animation window asks once on load whether capture already failed.
        if (message.action === messageAction.getAudioProblem) {
            sendResponse({ problem: currentAudioProblem });
            return;
        }

        // 1 Hz from offscreen while capturing. Receiving it is the point: each event resets the service
        // worker's idle timer, so this in-memory state survives a long session (audio itself goes
        // over a BroadcastChannel, which the service worker does not see).
        if (message.action === messageAction.keepAlive) {
            return;
        }

        // Handle offscreen stream-recovery request (hot-reload / retry path).
        if (message.action === messageAction.initiateStream) {
            if (animationWindowId === null || stoppedAfterTrackEnded) {
                // No animation window exists, or its capture ended and was stopped; drop silently.
                // Restart ack flags are owned by the mic-prime-succeeded path.
                return;
            }
            const recoverySource = toCaptureSource((message as InitiateStreamEvent).source);
            (async () => {
                try {
                    await reinitiateStream(recoverySource);
                } catch (_error) {
                    // Recovery will reschedule via offscreen retry logic.
                }
            })();
            return;
        }

        // Handle mic permission prime completion from the animation window.
        if (message.action === messageAction.micPrimeSucceeded) {
            if (animationWindowId === null) {
                if (awaitingMicPrime) {
                    sendRestartAck(false);
                }
                return;
            }
            initiateMicrophoneStream();
            if (awaitingMicPrime) {
                sendRestartAck(true);
            }
            return;
        }

        if (message.action === messageAction.primeMicrophoneFailed) {
            streaming = false;
            activeCaptureSource = captureSource.tab;
            if (tabId === null) {
                if (restartInFlight) {
                    sendRestartAck(false);
                }
                return;
            }
            const targetTabId = tabId;
            (async () => {
                try {
                    await initiateTabStream(targetTabId);
                } catch (error) {
                    // biome-ignore lint/suspicious/noConsole: tab-restore failure should be visible
                    console.error('Failed to restore tab capture after mic denial:', error);
                } finally {
                    if (restartInFlight) {
                        sendRestartAck(false);
                    }
                }
            })();
            return;
        }

        if (message.action === messageAction.restartCapture) {
            const restartMessage = message as RestartCaptureEvent;
            const nonce = restartMessage.nonce;
            if (restartInFlight) {
                // Already processing a restart; reject this one once that one is done (sendRestartAck),
                // so the UI re-enables on the source that really runs.
                rejectedRestartNonces.push(nonce);
                return;
            }
            restartInFlight = true;
            pendingRestartNonce = nonce;
            stoppedAfterTrackEnded = false;
            priorCaptureSource = activeCaptureSource;
            (async () => {
                try {
                    stopStream();
                    activeCaptureSource = toCaptureSource(restartMessage.source);
                    if (activeCaptureSource === captureSource.microphone) {
                        // Reserve streaming and ask animation window to prime mic permission.
                        // Ack will fire from the initiate-stream handler (success) or the
                        // primeMicrophoneFailed handler (failure).
                        streaming = true;
                        awaitingMicPrime = true;
                        const primeMessage = new GenericEvent(messageTarget.animation, messageAction.primeMicrophone);
                        try {
                            chrome.runtime.sendMessage(primeMessage.toMessage());
                        } catch (_e) {
                            sendRestartAck(false);
                        }
                    } else {
                        if (tabId === null) {
                            sendRestartAck(false);
                            return;
                        }
                        await initiateTabStream(tabId);
                        sendRestartAck(true);
                    }
                } catch (error) {
                    // biome-ignore lint/suspicious/noConsole: restart failures should be visible
                    console.error('Failed to restart capture:', error);
                    sendRestartAck(false);
                }
            })();
            return;
        }

        if (message.action === messageAction.openSettingsWindow) {
            // One pop-out: a double click sends a second request while the first is handled, and a click
            // can land before the embedded panel is removed.
            if (settingsWindowOpening) return;
            settingsWindowOpening = true;
            (async () => {
                const openId = settingsWindowId;
                if (openId !== null) {
                    try {
                        const open = await chrome.windows.get(openId);
                        // Restore a minimized pop-out; a maximized one stays maximized
                        await chrome.windows.update(
                            openId,
                            open.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true },
                        );
                        // The embedded panel goes while the pop-out is open (a visualizer reload brings it back)
                        chrome.runtime
                            .sendMessage(
                                new SettingsWindowEvent(
                                    messageTarget.animation,
                                    messageAction.openSettingsWindow,
                                ).toMessage(),
                            )
                            .catch(() => {});
                        return;
                    } catch (error) {
                        // Gone without background noticing: open a new one rather than leave the button dead
                        // biome-ignore lint/suspicious/noConsole: focus failures should be visible in extension logs
                        console.warn('Could not focus the settings window; opening a new one:', error);
                        if (settingsWindowId === openId) settingsWindowId = null;
                        // If it still exists, close it: untracked, it would outlive the visualizer
                        await chrome.windows.remove(openId).catch(() => {});
                    }
                }
                const urlSource = restartInFlight ? priorCaptureSource : activeCaptureSource;
                const params = new URLSearchParams({ source: urlSource });
                // The running scene and its settings, for the pop-out to show instead of rebuilding the scene
                const { sceneName, sceneSettings } = message as { sceneName?: unknown; sceneSettings?: unknown };
                if (typeof sceneName === 'string' && sceneSettings) {
                    params.set('scene', sceneName);
                    params.set('settings', JSON.stringify(sceneSettings));
                }
                // Scenes that failed in the animation window, for the pop-out's scene cycling to skip
                const { unusableScenes } = message as { unusableScenes?: unknown };
                if (Array.isArray(unusableScenes) && unusableScenes.length > 0) {
                    params.set('unusable', JSON.stringify(unusableScenes));
                }
                const win = await chrome.windows.create({
                    url: `${chrome.runtime.getURL('settingsWindow.html')}?${params}`,
                    type: 'popup',
                    width: 400,
                    height: 600,
                });
                if (!win) {
                    throw new Error('Failed to create settings window');
                }
                settingsWindowId = win.id as number;

                const closeSettingsInAnimation = new SettingsWindowEvent(
                    messageTarget.animation,
                    messageAction.openSettingsWindow,
                );
                chrome.runtime.sendMessage(closeSettingsInAnimation.toMessage());
            })().finally(() => {
                settingsWindowOpening = false;
            });
            return;
        }
    });
    // The capture is dead (captured tab closed or crashed, mic unplugged): stop it so a later
    // icon click can start a new one, and tell the window.
    function captureEnded(): void {
        if (!streaming || restartInFlight || animationWindowId === null) return;
        const problem = activeCaptureSource === captureSource.tab ? audioProblem.tabClosed : audioProblem.micEnded;
        stopStream();
        stoppedAfterTrackEnded = true;
        if (activeCaptureSource === captureSource.microphone) {
            // Re-picking the selected dropdown option fires no change, so the UIs show Current tab
            // with nothing captured; picking Microphone again restarts it.
            activeCaptureSource = captureSource.tab;
            try {
                chrome.runtime
                    .sendMessage(new CaptureSourceChangedEvent(captureSource.tab).toMessage())
                    .catch(() => {});
            } catch (_e) {
                // Receiving end may not exist
            }
        }
        reportAudioProblem(problem);
    }

    // Listen for windows being closed and handle both settings and animation windows
    chrome.windows.onRemoved.addListener((windowId) => {
        if (windowId === settingsWindowId) {
            settingsWindowId = null;
            const sourceForSandbox = restartInFlight ? priorCaptureSource : activeCaptureSource;
            const closeSettingsWindow = new SettingsWindowEvent(
                messageTarget.animation,
                messageAction.closeSettingsWindow,
                sourceForSandbox,
            );
            // Rejects when the visualizer closed first (closing it removes the pop-out too)
            chrome.runtime.sendMessage(closeSettingsWindow.toMessage()).catch(() => {});
        }

        if (windowId === animationWindowId) {
            animationWindowId = null;
            tabId = null;
            sourceUnknown = false;
            currentAudioProblem = null;
            stoppedAfterTrackEnded = false;
            if (settingsWindowId) {
                chrome.windows.remove(settingsWindowId);
            }
            // Always (idempotent): `streaming` can be false while the offscreen document still
            // captures, e.g. the microphone after a service-worker restart.
            stopStream();
            if (restartInFlight) {
                sendRestartAck(false);
            }
        } else if (animationWindowId === null) {
            // A service-worker restart forgets animationWindowId and streaming, so closing the
            // visualizer after one lands here instead of above.
            stopCaptureIfNoVisualizer().catch((error) => {
                // biome-ignore lint/suspicious/noConsole: a capture left running should be traceable
                console.error('Failed to check for a capture without a visualizer:', error);
            });
        }
    });

    // Stop the offscreen capture (mic open or tab captured) when no visualizer page is left.
    // Reads live contexts instead of in-memory state, which a service-worker restart wipes.
    async function stopCaptureIfNoVisualizer(): Promise<void> {
        const contexts = await chrome.runtime.getContexts({});
        if (!contexts.some((c) => c.contextType === 'OFFSCREEN_DOCUMENT')) return;
        const animationUrl = chrome.runtime.getURL('animationWindow.html');
        if (contexts.some((c) => c.contextType === 'TAB' && c.documentUrl?.startsWith(animationUrl))) return;
        // A click may have opened a new visualizer while getContexts was pending.
        if (animationWindowId !== null) return;
        stopStream();
    }
});
