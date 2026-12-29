import type { IScene } from '@/src/scene/scene';
import { SceneManager } from '@/src/scene/sceneManager';
import { sceneRegistry } from '@/src/scene/sceneRegistry';
import type { ISceneSetting } from '@/src/scene/sceneSetting';
import { registerEmbeddedUiHost } from '@/src/userInterface/settings/settingsManager';
import { SettingsUserInterface } from '@/src/userInterface/settings/settingsUserInterface';
import {
    appMessage,
    captureSource,
    type IAudioDataDto,
    messageAction,
    messageTarget,
    setFpsMessage,
} from '@/src/utils/eventMessage';
import { addRuntimeMessageListener, sendRuntimeMessage } from '@/src/utils/runtimeBridge';
import { loadSettings, populateSettingsCache, updateCacheEntry } from '@/src/utils/settings';

// Scenes (incl. butterchurn) and the embedded dat.gui render in this sandboxed page,
// an iframe of the animation window. Chromium runs it in its own renderer process, so
// a scene that blocks its main thread (GPU readbacks without a GPU) cannot starve the
// offscreen document's audio capture, which shares the animation window's process.
// Sandboxed pages have no chrome.* APIs or localStorage: the animation window relays
// chrome.runtime traffic and settings (see src/utils/runtimeBridge.ts).

/** Shape of the messages this page receives, relayed by the animation window. */
interface AnimationMessage {
    target?: messageTarget;
    action?: messageAction;
    audioData?: IAudioDataDto;
    sceneName?: string;
    sceneSettings?: ISceneSetting;
    value?: boolean;
    source?: captureSource;
    // update-settings-cache: a localStorage `storage` event's key and new value
    key?: string;
    newValue?: string | null;
    // animation-ready
    storedSettings?: Record<string, string>;
}

// The animation window owns fullscreen (a sandboxed iframe cannot go fullscreen itself).
function toggleFullScreen() {
    sendRuntimeMessage(appMessage(messageTarget.animation, messageAction.toggleFullScreen));
}

// Build scene factory map from registry (creates fresh instances on each switch)
const sceneFactoryMap = new Map<string, () => IScene>();
for (const entry of sceneRegistry) {
    sceneFactoryMap.set(entry.sceneName.toString(), entry.createScene);
}

const sceneManager = new SceneManager();
let settingsUserInterface = new SettingsUserInterface(false);
let uiBuilt = false;

// FPS overlay state
let showFpsOverlay = false;
let currentFps = 0;
let cachedFpsOverlay: HTMLElement | null = null;

// The embedded dat.gui lives in this page, so it drives the scene through these
// direct calls. Only the external settings popup goes through chrome.runtime.
registerEmbeddedUiHost({
    setScene(sceneName, sceneSettings) {
        const createScene = sceneFactoryMap.get(sceneName);
        if (createScene) {
            sceneManager.setScene(createScene(), sceneSettings);
        }
    },
    setSceneSettings(sceneSettings) {
        sceneManager.updateSettings(sceneSettings);
    },
    setShowFpsOverlay(value) {
        showFpsOverlay = value;
    },
    toggleFullScreen,
});

// Incoming messages, all relayed by the animation window: its own animation-ready and
// settings-cache updates, plus every chrome.runtime message it receives (audio from
// offscreen, scene/settings/control from background + the external settings window).
// Filter to this page's target; the runtime bus also carries other contexts' traffic.
addRuntimeMessageListener((data: unknown) => {
    const message = data as AnimationMessage | null;
    if (!message) return;

    // Settings written by another window (e.g. the external settings popup)
    if (message.action === messageAction.updateSettingsCache) {
        if (typeof message.key !== 'string') return;
        updateCacheEntry(message.key, typeof message.newValue === 'string' ? message.newValue : null);
        if (message.key === 'customPresets') {
            settingsUserInterface.onPresetsChanged();
        }
        return;
    }

    // The stored settings from the animation window: seed the cache, then build the UI + scene.
    // It may send them twice (answer to sandbox-ready, and its own load event): build once.
    if (message.action === messageAction.animationReady) {
        if (uiBuilt) return;
        uiBuilt = true;
        if (message.storedSettings) {
            populateSettingsCache(message.storedSettings);
        }
        showFpsOverlay = loadSettings<boolean>('showFps') ?? false;
        settingsUserInterface.buildScene();
        return;
    }

    if (message.target !== messageTarget.animation) {
        return;
    }

    switch (message.action) {
        case messageAction.updateAudioData: {
            if (message.audioData) sceneManager.updateAudioData(message.audioData);
            break;
        }
        case messageAction.setScene: {
            const createScene = message.sceneName ? sceneFactoryMap.get(message.sceneName) : undefined;
            if (createScene) {
                sceneManager.setScene(createScene(), message.sceneSettings ?? {});
            }
            break;
        }
        case messageAction.setSceneSettings: {
            if (message.sceneSettings) sceneManager.updateSettings(message.sceneSettings);
            break;
        }
        case messageAction.openSettingsWindow: {
            settingsUserInterface.destroy();
            break;
        }
        case messageAction.closeSettingsWindow: {
            const initialSource =
                message.source === captureSource.microphone ? captureSource.microphone : captureSource.tab;
            settingsUserInterface = new SettingsUserInterface(false, initialSource);
            settingsUserInterface.buildScene();
            break;
        }
        case messageAction.showFpsOverlay: {
            showFpsOverlay = message.value ?? false;
            break;
        }
    }
});

// Notify the external settings window when butterchurn auto-cycles its preset so
// its dropdown stays in sync. (The embedded UI already mirrors via its own listener.)
window.addEventListener('butterchurn-preset-cycled', (event) => {
    const preset = (event as CustomEvent<string>).detail;
    sendRuntimeMessage({
        target: messageTarget.settings,
        action: 'butterchurn-preset-cycled',
        preset,
    });
});

let lastRenderedFps = -1;
function updateFpsOverlay() {
    if (showFpsOverlay) {
        if (!cachedFpsOverlay) {
            cachedFpsOverlay = document.createElement('div');
            cachedFpsOverlay.id = 'fps-overlay';
            cachedFpsOverlay.style.cssText =
                'position:fixed;top:8px;left:8px;z-index:999999;color:#00ff00;font-family:monospace;font-size:14px;background:rgba(0,0,0,0.5);padding:4px 8px;border-radius:4px;pointer-events:none;';
            document.body.appendChild(cachedFpsOverlay);
            lastRenderedFps = -1;
        }
        // currentFps only changes every 2s; skip the per-frame text-node replacement
        if (currentFps !== lastRenderedFps) {
            cachedFpsOverlay.textContent = `${currentFps} FPS`;
            lastRenderedFps = currentFps;
        }
    } else if (cachedFpsOverlay) {
        cachedFpsOverlay.remove();
        cachedFpsOverlay = null;
    }
}

// FPS measurement for dynamic audio capture rate
let lastFrameTime = performance.now();
let lastFpsUpdate = Date.now();
const frameTimes: number[] = [];
const FPS_UPDATE_INTERVAL = 2000; // Update every 2 seconds
const MAX_FRAME_SAMPLES = 120; // Keep last 120 frames for averaging

// A throwing scene must not kill the render loop, nor flood the console at 60 fps:
// report a repeated error at most once per interval, a different error right away.
const RENDER_ERROR_LOG_INTERVAL_MS = 5000;
let lastRenderErrorLogTime = -Infinity;
let lastRenderError = '';

function render() {
    // Re-arm first so nothing thrown below can stop the loop
    requestAnimationFrame(render);
    const currentFrameTime = performance.now();
    try {
        sceneManager.renderScene();
    } catch (error) {
        const errorText = String(error);
        if (
            errorText !== lastRenderError ||
            currentFrameTime - lastRenderErrorLogTime >= RENDER_ERROR_LOG_INTERVAL_MS
        ) {
            lastRenderError = errorText;
            lastRenderErrorLogTime = currentFrameTime;
            // Report as an uncaught error (console + error event) without unwinding the loop
            reportError(error);
        }
    }

    // Measure actual frame time (time between frames, not render time)
    const frameTime = currentFrameTime - lastFrameTime;
    lastFrameTime = currentFrameTime;

    // Track frame times (skip first frame which might be inaccurate)
    if (frameTime > 0 && frameTime < 100) {
        // Sanity check: frame time should be 0-100ms
        frameTimes.push(frameTime);
        if (frameTimes.length > MAX_FRAME_SAMPLES) {
            frameTimes.shift();
        }
    }

    // Send FPS update every 2 seconds (≥30 samples) so offscreen can match capture rate
    const now = Date.now();
    if (now - lastFpsUpdate >= FPS_UPDATE_INTERVAL && frameTimes.length >= 30) {
        try {
            // Calculate average frame time from recent frames
            const avgFrameTime = frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length;
            const fps = Math.round(1000 / avgFrameTime);
            currentFps = fps;

            // Clamp FPS to reasonable range (30-120fps)
            const clampedFps = Math.max(30, Math.min(120, fps));

            sendRuntimeMessage(setFpsMessage(clampedFps));

            lastFpsUpdate = now;
        } catch (_error) {
            // Don't break the render loop on error (e.g. offscreen not listening)
        }
    }

    updateFpsOverlay();
}

// The embedded UI and first scene are built on animation-ready, once the animation
// window has sent the stored settings (this page cannot read localStorage). Ask for them now
// that every listener is in place; this also covers a reload of this frame alone.
render();
sendRuntimeMessage(appMessage(messageTarget.animation, messageAction.sandboxReady));
