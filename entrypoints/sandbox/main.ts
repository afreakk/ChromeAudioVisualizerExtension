import type { SetSceneEvent } from '@/src/scene/events/setSceneEvent';
import type { SetSceneSettingsEvent } from '@/src/scene/events/setSceneSettingsEvent';
import type { IScene } from '@/src/scene/scene';
import {
    markCurrentSceneUnusable,
    onSceneMarkedUnusable,
    setCurrentScene,
    UNUSABLE_SCENES_ACTION,
    unusableScenesList,
} from '@/src/scene/sceneHealth';
import { SceneManager } from '@/src/scene/sceneManager';
import { sceneRegistry } from '@/src/scene/sceneRegistry';
import type { ISceneSetting } from '@/src/scene/sceneSetting';
import { startIdleHide } from '@/src/userInterface/idleHide';
import { SettingsUserInterface } from '@/src/userInterface/settings/settingsUserInterface';
import {
    type AnimationReadyEvent,
    type AudioDataEvent,
    captureSource,
    GenericEvent,
    messageAction,
    messageTarget,
    SetFpsEvent,
    type ShowFpsOverlayEvent,
    type UpdateSettingsCacheEvent,
} from '@/src/utils/eventMessage';
import { loadSettings, populateSettingsCache, updateCacheEntry } from '@/src/utils/settings';

// Extend Window interface for sandbox-specific properties
declare global {
    interface Window {
        sandboxEventMessageHolder: MessageEvent<GenericEvent> | null;
    }
}

// Build scene factory map from registry (creates fresh instances on each switch)
const sceneFactoryMap = new Map<string, () => IScene>();
for (const entry of sceneRegistry) {
    sceneFactoryMap.set(entry.sceneName.toString(), entry.createScene);
}
// Initialize scene manager
const sceneManager = new SceneManager();
window.sandboxEventMessageHolder = null;

// Initialize settings UI
let settingsUserInterface = new SettingsUserInterface(false);
startIdleHide();

// Scene last switched to, so a lost WebGL context can rebuild it (see webglcontextlost below)
let currentSceneName: string | null = null;
let contextLossRebuildTimer: ReturnType<typeof setTimeout> | undefined;
let contextLossRebuilt = false;
function sceneSwitched(sceneName: string) {
    currentSceneName = sceneName;
    setCurrentScene(sceneName);
    // A scene switch replaces a scene whose context was lost: no rebuild needed, and the next loss
    // may rebuild again
    clearTimeout(contextLossRebuildTimer);
    contextLossRebuildTimer = undefined;
    contextLossRebuilt = false;
    restartFpsMeasurement();
}

// Measure the new scene's frame rate, not the old one's: drop old frames and the frame interval
// that spans the scene build
function restartFpsMeasurement() {
    frameTimes.length = 0;
    lastFrameTime = Number.POSITIVE_INFINITY;
}

// Consolidated message listener - handles all postMessage events
window.addEventListener('message', (message: MessageEvent<GenericEvent>) => {
    // Store message for potential reply (used by custom event listeners)
    window.sandboxEventMessageHolder = message;

    const { target, action } = message.data;

    // Handle settings cache updates from other windows (via storage event)
    if (action === messageAction.updateSettingsCache) {
        const { key, value } = message.data as UpdateSettingsCacheEvent;
        updateCacheEntry(key, value);
        if (key === 'customPresets') {
            settingsUserInterface.onPresetsChanged();
        }
        return;
    }

    // Handle special case for animation window ready event
    if (action === messageAction.animationReady) {
        // Populate settings cache from stored settings sent by animation window
        const { storedSettings } = message.data as AnimationReadyEvent;
        if (storedSettings) {
            populateSettingsCache(storedSettings);
        }
        showFpsOverlay = loadSettings<boolean>('showFps') ?? false;
        settingsUserInterface.buildScene();
        return;
    }

    // Only process messages targeted at animation
    if (target !== messageTarget.animation) {
        return;
    }

    // Route messages based on action
    switch (action) {
        case messageAction.toggleFullScreen: {
            if (!window.sandboxEventMessageHolder?.source) break;
            const fullScreenEventMessage = new GenericEvent(messageTarget.animation, messageAction.toggleFullScreen);
            window.sandboxEventMessageHolder.source.postMessage(fullScreenEventMessage.toMessage(), {
                targetOrigin: window.sandboxEventMessageHolder.origin,
            });
            break;
        }

        case messageAction.setScene: {
            const setSceneMessage = message as MessageEvent<SetSceneEvent>;
            const createScene = sceneFactoryMap.get(setSceneMessage.data.sceneName);
            if (createScene) {
                sceneSwitched(setSceneMessage.data.sceneName);
                sceneManager.setScene(createScene(), setSceneMessage.data.sceneSettings);
            }
            // set-scene by postMessage comes from the pop-out settings window: tell it which
            // scenes to skip when cycling (it opened after they were marked)
            if (unusableScenesList().length > 0) postUnusableScenes(unusableScenesList());
            break;
        }

        case messageAction.setSceneSettings: {
            const setSceneSettingsMessage = message as MessageEvent<SetSceneSettingsEvent>;
            sceneManager.updateSettings(setSceneSettingsMessage.data.sceneSettings);
            break;
        }

        case messageAction.updateAudioData: {
            const audioDataMessage = message as MessageEvent<AudioDataEvent>;
            sceneManager.updateAudioData(audioDataMessage.data.audioData);
            keepLowAudioRate();
            break;
        }

        case messageAction.openSettingsWindow:
            settingsUserInterface.destroy();
            break;

        case messageAction.getButterchurnPreset: {
            // From the pop-out settings window once it listens: a preset cycled while it loaded never reached it
            const { preset } = sceneManager.currentSettings as { preset?: unknown };
            if (typeof preset !== 'string') break;
            window.sandboxEventMessageHolder?.source?.postMessage(
                { target: messageTarget.settings, action: messageAction.butterchurnPresetPlaying, preset },
                { targetOrigin: window.sandboxEventMessageHolder.origin },
            );
            break;
        }

        case messageAction.closeSettingsWindow: {
            const closeMessage = message.data as { source?: unknown };
            const initialSource =
                closeMessage.source === captureSource.microphone ? captureSource.microphone : captureSource.tab;
            // A reload of this window while the pop-out was open built a panel already: replace it
            settingsUserInterface.destroy();
            settingsUserInterface = new SettingsUserInterface(false, initialSource);
            settingsUserInterface.buildScene(
                currentSceneName
                    ? { sceneName: currentSceneName, sceneSettings: sceneManager.currentSettings }
                    : undefined,
            );
            break;
        }

        case messageAction.showFpsOverlay: {
            const showFpsMessage = message.data as ShowFpsOverlayEvent;
            showFpsOverlay = showFpsMessage.value;
            break;
        }
    }
});

// Keyboard shortcuts (dat.gui's own H hides the panel). Not with modifier keys (Ctrl+Q is the
// extension's own shortcut), not on key repeat (scene builds are heavy). event.code, so they work on
// any keyboard layout.
// Keys stay with a panel control while it has focus or was the last one clicked: a slider or checkbox
// click leaves focus on <body>, and → right after a slider tweak must not switch scene and lose it.
// A dropdown (it stays focused after a pick) keeps only its navigation keys: F and N still work there,
// and their preventDefault() stops its type-ahead from jumping to a scene or preset.
// Buttons (dat.gui function rows), folder titles and the Close Controls bar keep no keys: the user is done
// with the panel then. A click on the visuals also gives the keys back, and so does a rebuild that removes
// the clicked control (pop-out round trip, scene switch).
const SELECT_KEYS = new Set([
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'Space',
    'Enter',
    'NumpadEnter',
    'Home',
    'End',
    'PageUp',
    'PageDown',
]);
let lastPointerTarget: EventTarget | null = null;
window.addEventListener(
    'pointerdown',
    (event) => {
        lastPointerTarget = event.target;
    },
    true,
);
function keepsKey(node: EventTarget | null, code: string): boolean {
    if (!(node instanceof Element) || !node.isConnected) return false;
    const control = node.closest('input, select, textarea, .dg li.cr:not(.function)');
    if (!control) return false;
    const isDropdown = control instanceof HTMLSelectElement || control.querySelector('select') !== null;
    return !isDropdown || SELECT_KEYS.has(code);
}
window.addEventListener('keydown', (event) => {
    if (event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (keepsKey(event.target, event.code) || keepsKey(lastPointerTarget, event.code)) return;
    switch (event.code) {
        case 'KeyF':
            settingsUserInterface.toggleFullScreen();
            break;
        case 'ArrowRight':
            settingsUserInterface.stepScene(1);
            break;
        case 'ArrowLeft':
            settingsUserInterface.stepScene(-1);
            break;
        case 'KeyN':
            settingsUserInterface.nextButterchurnPreset();
            break;
        default:
            return;
    }
    event.preventDefault();
});
// Double-click on the visuals (not on the settings panel) toggles fullscreen
window.addEventListener('dblclick', (event) => {
    if (event.target instanceof Element && event.target.closest('.dg')) return;
    settingsUserInterface.toggleFullScreen();
});

// Custom event listeners (for events dispatched via CustomEvent, not postMessage)
window.addEventListener(messageAction.toggleFullScreen, (_event) => {
    if (!window.sandboxEventMessageHolder?.source) return;

    const toggleFullScreenViaOffscreen = new GenericEvent(messageTarget.offscreen, messageAction.toggleFullScreen);

    window.sandboxEventMessageHolder.source.postMessage(toggleFullScreenViaOffscreen.toMessage(), {
        targetOrigin: window.sandboxEventMessageHolder.origin,
    });
});

window.addEventListener(messageAction.setScene, (event) => {
    const customEvent = event as CustomEvent<{ event: SetSceneEvent }>;
    const sceneEvent = customEvent.detail.event;
    const createScene = sceneFactoryMap.get(sceneEvent.sceneName);
    if (createScene) {
        sceneSwitched(sceneEvent.sceneName);
        sceneManager.setScene(createScene(), sceneEvent.sceneSettings as ISceneSetting);
    }
});

// A lost WebGL context (GPU reset, driver update, sleep/resume, GPU process crash) leaves the scene
// black until it is rebuilt. Rebuild it once, with a fresh instance and its current settings, through
// the normal scene switch. Capture phase, because context events don't bubble.
// Only once per loss episode: if the scene itself reset the GPU, running it again could reset it again,
// and Chrome blocks WebGL for the extension after a second context loss within 2 minutes (and turns
// off GPU acceleration after 3 GPU process crashes). A user scene switch starts a new episode.
const CONTEXT_LOSS_EPISODE_MS = 120_000; // a loss after this long without one starts a new episode
let lastContextLossTime = -Infinity;
// No preventDefault(): that asks the browser to restore the old context, which the fresh scene
// instance never uses.
document.addEventListener(
    'webglcontextlost',
    () => {
        if (contextLossRebuildTimer !== undefined) return;
        const now = Date.now(); // wall clock: performance.now() may not advance during system sleep
        if (now - lastContextLossTime >= CONTEXT_LOSS_EPISODE_MS) contextLossRebuilt = false;
        lastContextLossTime = now;
        if (contextLossRebuilt) {
            // Lost again after its rebuild: scene cycling skips it from now on. (A rebuild that
            // fails is marked by SceneManager or the WebGL notice.)
            markCurrentSceneUnusable();
            // biome-ignore lint/suspicious/noConsole: explain the black scene in the sandbox console
            console.warn('WebGL context lost again; not rebuilding the scene. Switch scene or reopen the window.');
            return;
        }
        contextLossRebuilt = true;
        contextLossRebuildTimer = setTimeout(() => {
            contextLossRebuildTimer = undefined;
            rebuildAfterContextLoss();
        }, 1000);
    },
    true,
);

function rebuildAfterContextLoss() {
    const createScene = currentSceneName ? sceneFactoryMap.get(currentSceneName) : undefined;
    if (!createScene) return;
    restartFpsMeasurement();
    // Current settings, so Butterchurn keeps its preset (preset cycling updates settings.preset in place)
    sceneManager.setScene(createScene(), sceneManager.currentSettings);
}

window.addEventListener(messageAction.setSceneSettings, (event) => {
    const customEvent = event as CustomEvent<{ event: SetSceneSettingsEvent }>;
    const sceneSettingsEvent = customEvent.detail.event;
    sceneManager.updateSettings(sceneSettingsEvent.sceneSettings);
});
window.addEventListener(messageAction.showFpsOverlay, (event) => {
    const customEvent = event as CustomEvent<{ event: GenericEvent; value: boolean }>;
    showFpsOverlay = customEvent.detail.value;
});

// Forward preset cycle notifications to the settings window (for external UI)
window.addEventListener('butterchurn-preset-cycled', (event) => {
    const preset = (event as CustomEvent<string>).detail;
    if (window.sandboxEventMessageHolder?.source) {
        window.sandboxEventMessageHolder.source.postMessage(
            { target: messageTarget.settings, action: 'butterchurn-preset-cycled', preset },
            { targetOrigin: window.sandboxEventMessageHolder.origin },
        );
    }
});

// Scenes that failed in this session: the embedded settings UI reads sceneHealth directly; the
// pop-out settings window gets the list (animationWindow/main.js forwards target 'settings')
function postUnusableScenes(sceneNames: string[]) {
    window.sandboxEventMessageHolder?.source?.postMessage(
        { target: messageTarget.settings, action: UNUSABLE_SCENES_ACTION, sceneNames },
        { targetOrigin: window.sandboxEventMessageHolder.origin },
    );
}
onSceneMarkedUnusable(postUnusableScenes);

// FPS overlay state
let showFpsOverlay = false;
let currentFps = 0;
let cachedFpsOverlay: HTMLElement | null = null;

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

// rAF stops while the window is minimized, hidden or occluded: then ask offscreen for audio once a
// second instead of at the frame rate, and for the real rate again on the first rendered frame.
let lastRenderAt = performance.now();
let lowRateRequested = false;
let lowRateRequestedAt = 0;
let lastAudioAt = 0;
function postFps(fps: number) {
    window.sandboxEventMessageHolder?.source?.postMessage(
        new SetFpsEvent(messageTarget.offscreen, messageAction.setFps, fps).toMessage(),
        { targetOrigin: window.sandboxEventMessageHolder.origin },
    );
}
function requestLowRate() {
    lowRateRequested = true;
    lowRateRequestedAt = performance.now();
    postFps(1);
}
setInterval(() => {
    if (!lowRateRequested && performance.now() - lastRenderAt > 1000 && window.sandboxEventMessageHolder?.source) {
        requestLowRate();
    }
}, 500);
// Offscreen goes back to full rate on every stop-stream, so a capture restart (source switch) while
// nothing renders brings fast audio again: ask for 1 Hz once more (at most once a second). Only while
// no frame renders; the first frame asks for the real rate, as above.
function keepLowAudioRate() {
    const now = performance.now();
    const gap = now - lastAudioAt;
    lastAudioAt = now;
    if (lowRateRequested && gap < 500 && now - lowRateRequestedAt > 1000) requestLowRate();
}

function render() {
    // Re-arm first so nothing thrown below can stop the loop
    requestAnimationFrame(render);
    const currentFrameTime = performance.now();
    lastRenderAt = currentFrameTime;
    if (lowRateRequested) {
        lowRateRequested = false;
        postFps(Math.max(30, Math.min(120, currentFps || 60)));
    }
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

    // Track frame times. Slow frames count too, so a machine rendering under 10 fps still reports its
    // rate. Leave out gaps of 1 s or more (the window was hidden, or a stall).
    if (frameTime > 0 && frameTime < 1000) {
        frameTimes.push(frameTime);
        if (frameTimes.length > MAX_FRAME_SAMPLES) {
            frameTimes.shift();
        }
    }

    // Send FPS update every 2 seconds
    const now = Date.now();
    if (now - lastFpsUpdate >= FPS_UPDATE_INTERVAL && frameTimes.length >= 30) {
        try {
            // Average frame time from recent frames, leaving out the slowest and fastest 10%, so one
            // hitch (e.g. a shader compile on a Butterchurn preset change) does not lower the rate
            const sorted = [...frameTimes].sort((a, b) => a - b);
            const trim = Math.floor(sorted.length / 10);
            const kept = sorted.slice(trim, sorted.length - trim);
            const avgFrameTime = kept.reduce((a, b) => a + b, 0) / kept.length;
            const fps = Math.round(1000 / avgFrameTime);
            currentFps = fps;

            // Clamp FPS to reasonable range (30-120fps)
            const clampedFps = Math.max(30, Math.min(120, fps));

            // Send FPS to offscreen window via animation window (postMessage pattern)
            if (window.sandboxEventMessageHolder?.source) {
                const fpsUpdate = new SetFpsEvent(messageTarget.offscreen, messageAction.setFps, clampedFps);
                window.sandboxEventMessageHolder.source.postMessage(fpsUpdate.toMessage(), {
                    targetOrigin: window.sandboxEventMessageHolder.origin,
                });
            }

            lastFpsUpdate = now;
        } catch (_error) {
            // Don't break the render loop on error
        }
    }

    updateFpsOverlay();
}
render();
