import { messageAction, messageTarget } from '@/src/utils/eventMessage';
import { STORAGE_PREFIX } from '@/src/utils/settings';

// Scenes and the embedded dat.gui render in the sandboxed iframe (entrypoints/sandbox),
// which Chromium runs in its own renderer process. Without a GPU, scene rendering
// blocks its main thread on GPU readbacks; in this window's process that starved the
// offscreen document's audio capture (they share the extension renderer). This window
// only relays, as in 12.2.3: chrome.runtime ↔ iframe, settings (the sandbox has no
// localStorage), fullscreen and the microphone permission prompt.

const theFrame = document.getElementById('theFrame') as HTMLIFrameElement | null;

function postToFrame(message: unknown) {
    theFrame?.contentWindow?.postMessage(message, '*');
}

/**
 * Offscreen documents are headless and can't display a permission prompt, so
 * microphone permission must be acquired from a visible extension context first.
 * Once granted for the extension origin, it persists and the offscreen document's
 * getUserMedia call succeeds silently. Called only when background requests a mic
 * prime during a warm Tab→Mic restart.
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

function toggleFullScreen() {
    if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen();
    } else if (document.exitFullscreen) {
        document.exitFullscreen();
    }
}

/** Read all saved settings from localStorage and return as { settingsName: jsonValue } */
function getAllStoredSettings(): Record<string, string> {
    const entries: Record<string, string> = {};
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(STORAGE_PREFIX)) {
            const value = localStorage.getItem(key);
            if (value !== null) entries[key.slice(STORAGE_PREFIX.length)] = value;
        }
    }
    return entries;
}

/** Hand the frame the stored settings so it can build the embedded UI and the saved scene. */
function sendStoredSettings() {
    // Keyboard shortcuts (dat.gui's "h") go to the focused frame, so focus the scene frame.
    theFrame?.focus();
    postToFrame({
        target: messageTarget.animation,
        action: messageAction.animationReady,
        storedSettings: getAllStoredSettings(),
    });
}

// Every (re)load of the frame asks for the settings with sandbox-ready, answered in the message
// listener below. This load event (which waits for the frame) also sends them, in case the frame
// asked before this script was listening; the frame builds once per load and ignores repeats.
window.addEventListener('load', sendStoredSettings);

chrome.runtime.onMessage.addListener((message) => {
    if (message?.target === messageTarget.animation) {
        if (message.action === messageAction.primeMicrophone) {
            runMicrophonePrime();
            return;
        }
        if (message.action === messageAction.toggleFullScreen) {
            toggleFullScreen();
            return;
        }
        postToFrame(message);
        return;
    }
    // The embedded settings UI needs the background's answer to its capture-source restart.
    // Nothing else is forwarded (e.g. offscreen's initiate-stream with its stream ID).
    if (message?.target === messageTarget.settings && message.action === messageAction.restartCaptureAck) {
        postToFrame(message);
    }
});

// Settings written by another window (e.g. the external settings popup): refresh the
// sandbox's in-memory cache.
window.addEventListener('storage', (e) => {
    if (!e.key?.startsWith(STORAGE_PREFIX)) return;
    postToFrame({
        target: messageTarget.animation,
        action: messageAction.updateSettingsCache,
        key: e.key.slice(STORAGE_PREFIX.length),
        newValue: e.newValue,
    });
});

// Only forward messages that target extension contexts (background, offscreen, settings)
// to avoid broadcasting high-frequency internal sandbox messages to all extension contexts
const forwardTargets = new Set<unknown>([messageTarget.background, messageTarget.offscreen, messageTarget.settings]);

window.addEventListener('message', (e: MessageEvent) => {
    if (!theFrame || e.source !== theFrame.contentWindow || !e.data) {
        return;
    }
    const data = e.data as { target?: unknown; action?: unknown; key?: unknown; value?: unknown };

    // The frame has (re)loaded and is listening
    if (data.action === messageAction.sandboxReady) {
        sendStoredSettings();
        return;
    }

    // Settings saves from the sandbox
    if (data.action === messageAction.saveSettings) {
        if (typeof data.key === 'string' && typeof data.value === 'string') {
            localStorage.setItem(STORAGE_PREFIX + data.key, data.value);
        }
        return;
    }

    // The embedded settings UI's "Toggle Fullscreen"
    if (data.target === messageTarget.animation && data.action === messageAction.toggleFullScreen) {
        toggleFullScreen();
        return;
    }

    if (!forwardTargets.has(data.target)) {
        return;
    }
    try {
        chrome.runtime.sendMessage(data);
    } catch (_ex) {
        // Receiving end may not exist if extension context is invalidated
    }
});
