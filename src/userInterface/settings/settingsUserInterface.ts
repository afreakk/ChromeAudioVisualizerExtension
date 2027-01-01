import * as dat from 'dat.gui';
import { SetSceneEvent } from '@/src/scene/events/setSceneEvent';
import { isSceneUnusable, unusableScenesList } from '@/src/scene/sceneHealth';
import { sceneNames } from '@/src/scene/sceneNames';
import { sceneRegistry } from '@/src/scene/sceneRegistry';
import type { ISceneSetting } from '@/src/scene/sceneSetting';
import { type ButterchurnSetting, getRandomPreset } from '@/src/scene/scenes/butterchurn/setting';
import { AUTO_HIDE_CONTROLS_KEY, autoHideControlsEnabled } from '@/src/userInterface/idleHide';
import {
    captureSource,
    GenericEvent,
    messageAction,
    messageTarget,
    RestartCaptureEvent,
} from '@/src/utils/eventMessage';
import {
    customPresetKey,
    customPresetName,
    deletePreset,
    isCustomPreset,
    loadAllPresets,
    savePreset,
} from '@/src/utils/presetManager';
import { loadSettings, saveSettings } from '@/src/utils/settings';
import { SettingsWindowEvent } from './events/SettingsWindowEvent';
import { setSceneSettings } from './settingsManager';

/** The scene running in the animation window, and the settings it runs with. */
export type RunningScene = { sceneName: string; sceneSettings: ISceneSetting };

// Scene cycling: the settings UI moves to the next built-in scene every N seconds. Custom (saved)
// scenes are not part of the cycle; from a custom scene it moves on from that scene's base scene.
// The timer lives here because only one SettingsUserInterface is active at a time: the embedded one
// is destroyed when the pop-out settings window opens, and rebuilt when it closes.
const DEFAULT_CYCLE_SECONDS = 60;
// UI minimum: on machines without a GPU a Butterchurn build alone can take seconds
const MIN_CYCLE_SECONDS = 15;
// Maximum: setTimeout overflows above 2^31-1 ms (~24.8 days) and fires at once, every time
const MAX_CYCLE_SECONDS = 3600;
// Floor for a stored value, which only tests (or devtools) can set below MIN_CYCLE_SECONDS:
// guards against 0, negative or non-numeric values switching scenes in a tight loop
const MIN_STORED_CYCLE_SECONDS = 1;

// One countdown per page, whichever settings UI last (re)started it: a second UI in the same page
// (a base bug, e.g. close-settings-window arriving twice) can't double the rate.
let cycleTimer: ReturnType<typeof setTimeout> | undefined;
let cycleTimerOwner: SettingsUserInterface | null = null;

function storedCycleSeconds(): number {
    const stored = loadSettings<number>('cycleScenesSeconds');
    if (typeof stored !== 'number' || !Number.isFinite(stored)) return DEFAULT_CYCLE_SECONDS;
    return Math.min(MAX_CYCLE_SECONDS, Math.max(MIN_STORED_CYCLE_SECONDS, stored));
}

export class SettingsUserInterface {
    private gui: dat.GUI | null = null;
    private sceneFolder: dat.GUIFolder | null = null;
    private sceneSettingsFolder: dat.GUIFolder | null = null;
    private generalSettingsFolder: dat.GUIFolder | null = null;
    private isExternalUI: boolean = false;
    private sceneNames: string[] = [];
    private sceneCleanups: (() => void)[] = [];
    private currentBaseScene: string | null = null;
    private sceneSelectorController: dat.GUIController | null = null;
    private captureSourceController: dat.GUIController | null = null;
    private currentSceneKey: string = '';
    private currentSettings: ISceneSetting = {};
    private pendingRestartNonce: string | null = null;
    private initialCaptureSource: captureSource = captureSource.tab;
    private runtimeAckListener: ((message: unknown) => void) | null = null;
    private windowAckListener: ((event: MessageEvent) => void) | null = null;
    private cycleState = { cycleScenes: false, cycleSeconds: DEFAULT_CYCLE_SECONDS };
    private sceneNameInput: HTMLInputElement | null = null;

    constructor(isExternalUI: boolean, initialCaptureSource: captureSource = captureSource.tab) {
        this.isExternalUI = isExternalUI;
        this.initialCaptureSource = initialCaptureSource;
        this.sceneNames = [];
        for (const scene in sceneNames) {
            this.sceneNames.push(scene);
        }
        this.registerRestartCaptureAckListener();
    }

    private setCaptureSourceDisabled(disabled: boolean): void {
        const select = this.captureSourceController?.domElement.querySelector('select');
        if (select instanceof HTMLSelectElement) {
            select.disabled = disabled;
        }
    }

    private sendRestartCapture(source: captureSource): void {
        const nonce = crypto.randomUUID();
        this.pendingRestartNonce = nonce;
        const event = new RestartCaptureEvent(nonce, source);
        if (this.isExternalUI) {
            chrome.runtime.sendMessage(event.toMessage());
        } else {
            window.sandboxEventMessageHolder?.source?.postMessage(event.toMessage(), {
                targetOrigin: window.sandboxEventMessageHolder.origin,
            });
        }
    }

    private handleRestartCaptureAck(nonce: unknown, success: unknown, activeSource: unknown): void {
        if (typeof nonce !== 'string' || nonce !== this.pendingRestartNonce) {
            return;
        }
        this.pendingRestartNonce = null;
        this.setCaptureSourceDisabled(false);
        this.mirrorCaptureSource(activeSource);

        if (success === false) {
            // biome-ignore lint/suspicious/noConsole: restart failures should be visible without opening background logs
            console.warn('Capture source restart failed; dropdown mirrors background state');
        }
    }

    /** Background changed the source on its own (the mic track ended). A pending restart's ack
     *  comes later and wins. */
    private handleCaptureSourceChanged(activeSource: unknown): void {
        if (this.pendingRestartNonce !== null) return;
        this.mirrorCaptureSource(activeSource);
    }

    private mirrorCaptureSource(activeSource: unknown): void {
        const next: captureSource =
            activeSource === captureSource.microphone ? captureSource.microphone : captureSource.tab;
        // Mirror background state without firing onChange (which would start a new restart).
        // Skip dat.gui's updateDisplay because OptionController bails when the <select> is the
        // active element (dat.gui issue #552); set DOM directly and keep state in sync.
        if (this.captureSourceController) {
            const stateObj = this.captureSourceController.object as { captureSource: captureSource };
            if (stateObj.captureSource !== next) {
                stateObj.captureSource = next;
                const select = this.captureSourceController.domElement.querySelector('select');
                if (select) (select as HTMLSelectElement).value = next;
            }
        }
    }

    private registerRestartCaptureAckListener(): void {
        if (this.isExternalUI) {
            this.runtimeAckListener = (message: unknown) => {
                const m = message as {
                    action?: string;
                    nonce?: unknown;
                    success?: unknown;
                    activeSource?: unknown;
                } | null;
                if (m?.action === messageAction.restartCaptureAck) {
                    this.handleRestartCaptureAck(m.nonce, m.success, m.activeSource);
                } else if (m?.action === messageAction.captureSourceChanged) {
                    this.handleCaptureSourceChanged(m.activeSource);
                }
            };
            chrome.runtime.onMessage.addListener(this.runtimeAckListener);
        } else {
            this.windowAckListener = (event: MessageEvent) => {
                const data = event.data as {
                    action?: string;
                    nonce?: unknown;
                    success?: unknown;
                    activeSource?: unknown;
                } | null;
                if (
                    data?.action !== messageAction.restartCaptureAck &&
                    data?.action !== messageAction.captureSourceChanged
                )
                    return;
                const trustedOrigin = window.sandboxEventMessageHolder?.origin;
                if (!trustedOrigin || event.origin !== trustedOrigin) return;
                if (data.action === messageAction.captureSourceChanged) {
                    this.handleCaptureSourceChanged(data.activeSource);
                } else {
                    this.handleRestartCaptureAck(data.nonce, data.success, data.activeSource);
                }
            };
            window.addEventListener('message', this.windowAckListener);
        }
    }
    /** `running`: the scene already running, when the UI is rebuilt for it (settings pop-out opened or
     *  closed). If it is the selected scene, the UI shows its settings and leaves it running. */
    public buildScene(running?: RunningScene) {
        // dat.gui defaults to 245 px, which cuts off many labels
        this.gui = new dat.GUI({ width: 300 });
        // Using the panel (dragging a slider, typing a name, scrolling) restarts the countdown, so a
        // scene switch never rebuilds the Scene Settings folder under the user's hands. Only while this
        // UI owns the countdown: a stale second panel (base bug) must not take it over
        for (const type of ['pointerdown', 'pointermove', 'keydown', 'input', 'change', 'wheel']) {
            this.gui.domElement.addEventListener(
                type,
                () => {
                    if (cycleTimerOwner === this) this.restartCycleTimer();
                },
                { passive: true },
            );
        }
        this.generalSettingsFolder = this.gui.addFolder('General Settings');
        if (!this.isExternalUI) {
            this.generalSettingsFolder
                .add(
                    {
                        openInWindow: () => {
                            const openSettingsWindowEvent = new SettingsWindowEvent(
                                messageTarget.background,
                                messageAction.openSettingsWindow,
                            );

                            // The pop-out shows the running scene's settings (background passes them on)
                            const running = this.currentBaseScene
                                ? { sceneName: this.currentBaseScene, sceneSettings: this.currentSettings }
                                : {};
                            // ...and the scenes cycling skips: it sends no set-scene on open to learn them
                            window.sandboxEventMessageHolder?.source?.postMessage(
                                {
                                    ...openSettingsWindowEvent.toMessage(),
                                    ...running,
                                    unusableScenes: unusableScenesList(),
                                },
                                { targetOrigin: window.sandboxEventMessageHolder.origin },
                            );
                        },
                    },
                    'openInWindow',
                )
                .name('Open settings in Window');
        }
        this.generalSettingsFolder
            .add(
                {
                    toggleFullScreen: () => {
                        this.toggleFullScreen();
                    },
                },
                'toggleFullScreen',
            )
            .name('Toggle Fullscreen');
        const fpsState = { showFps: loadSettings<boolean>('showFps') ?? false };
        this.generalSettingsFolder
            .add(fpsState, 'showFps')
            .name('Show FPS')
            .onChange((value: unknown) => {
                const enabled = value as boolean;
                saveSettings('showFps', enabled);
                const showFpsEventMessage = new GenericEvent(messageTarget.animation, messageAction.showFpsOverlay);
                if (!this.isExternalUI) {
                    const showFpsEvent = new CustomEvent(messageAction.showFpsOverlay, {
                        detail: { event: showFpsEventMessage.toMessage(), value: enabled },
                    });
                    window.dispatchEvent(showFpsEvent);
                } else {
                    chrome.runtime.sendMessage({ ...showFpsEventMessage.toMessage(), value: enabled });
                }
            });
        const autoHideState = { autoHide: autoHideControlsEnabled() };
        this.generalSettingsFolder
            .add(autoHideState, 'autoHide')
            .name('Auto-hide controls')
            .onChange((value: unknown) => saveSettings(AUTO_HIDE_CONTROLS_KEY, value === true));

        // captureSource is session-only. Initial value is threaded in from the caller — the
        // background is the single source of truth. Live changes round-trip through the ack,
        // which carries the authoritative activeSource for the dropdown to mirror.
        const captureSourceState = {
            captureSource: this.initialCaptureSource,
        };
        this.captureSourceController = this.generalSettingsFolder
            .add(captureSourceState, 'captureSource', {
                'Current tab (default)': captureSource.tab,
                'Microphone / system audio': captureSource.microphone,
            })
            .name('Capture source')
            .onChange((value: unknown) => {
                const source = value === captureSource.microphone ? captureSource.microphone : captureSource.tab;
                this.setCaptureSourceDisabled(true);
                this.sendRestartCapture(source);
            });

        this.clearCycleTimer();
        this.cycleState = {
            cycleScenes: loadSettings<boolean>('cycleScenes') === true,
            cycleSeconds: storedCycleSeconds(),
        };
        this.generalSettingsFolder
            .add(this.cycleState, 'cycleScenes')
            .name('Cycle scenes')
            .onChange((value: unknown) => {
                saveSettings('cycleScenes', value === true);
                this.restartCycleTimer();
            });
        this.generalSettingsFolder
            .add(this.cycleState, 'cycleSeconds')
            .min(MIN_CYCLE_SECONDS)
            .max(MAX_CYCLE_SECONDS)
            .step(1)
            .name('Seconds per scene')
            .onChange((value: unknown) => {
                saveSettings('cycleScenesSeconds', value as number);
                this.restartCycleTimer();
            });
        this.generalSettingsFolder.open();

        const defaultScene = this.sceneNames[0].toString();
        const storedSelectedScene = loadSettings<string>('selectedScene');
        const validSceneNames = new Set(sceneRegistry.map((entry) => entry.sceneName.toString()));
        let selectedScene = storedSelectedScene ?? defaultScene;
        if (storedSelectedScene && !isCustomPreset(storedSelectedScene) && !validSceneNames.has(storedSelectedScene)) {
            // biome-ignore lint/suspicious/noConsole: surface silently-discarded stale scene selections
            console.warn(`Stored scene "${storedSelectedScene}" no longer exists; falling back to default`);
            selectedScene = defaultScene;
            saveSettings('selectedScene', selectedScene);
        }
        if (isCustomPreset(selectedScene)) {
            const presets = loadAllPresets();
            if (!presets[customPresetName(selectedScene)]) {
                selectedScene = defaultScene;
                saveSettings('selectedScene', selectedScene);
            }
        }
        const selection = {
            selectedSceneName: selectedScene,
        };
        this.sceneFolder = this.gui.addFolder('Scenes');

        this.buildSceneSelector(selection);

        this.sceneFolder.open();

        this.setScene(selection.selectedSceneName, running);
    }
    public toggleFullScreen() {
        const fullScreenEventMessage = new GenericEvent(messageTarget.animation, messageAction.toggleFullScreen);
        if (!this.isExternalUI) {
            const fullScreenEvent = new CustomEvent(messageAction.toggleFullScreen, {
                detail: { event: fullScreenEventMessage.toMessage() },
            });
            window.dispatchEvent(fullScreenEvent);
        } else {
            chrome.runtime.sendMessage(fullScreenEventMessage.toMessage());
        }
    }
    /** ← / → keys: the previous / next entry of the scene dropdown, picked through the dropdown so
     *  selectedScene persists as with a user's pick. */
    public stepScene(delta: number): void {
        if (!this.gui || !this.sceneSelectorController) return;
        const keys = Object.values(this.buildSceneOptions());
        const index = keys.indexOf(this.currentSceneKey);
        this.sceneSelectorController.setValue(keys[(index + delta + keys.length) % keys.length]);
    }

    /** N key: another random preset, when Butterchurn runs. The preset dropdown follows (listen()). */
    public nextButterchurnPreset(): void {
        if (!this.gui || this.currentBaseScene !== sceneNames.Butterchurn) return;
        const settings = this.currentSettings as ButterchurnSetting;
        let preset = getRandomPreset();
        for (let i = 0; i < 5 && preset === settings.preset; i++) preset = getRandomPreset();
        settings.preset = preset;
        setSceneSettings(settings, sceneNames.Butterchurn, this.isExternalUI);
    }

    private buildSceneOptions(): Record<string, string> {
        const options: Record<string, string> = {};
        for (const scene in sceneNames) {
            options[scene] = scene;
        }
        const presets = loadAllPresets();
        for (const name of Object.keys(presets)) {
            options[`* ${name}`] = customPresetKey(name);
        }
        return options;
    }

    private buildSceneSelector(selection: { selectedSceneName: string }): void {
        if (!this.sceneFolder) return;
        if (this.sceneSelectorController) {
            this.sceneSelectorController.remove();
        }
        const options = this.buildSceneOptions();
        this.sceneSelectorController = this.sceneFolder
            .add(selection, 'selectedSceneName', options)
            .name('Select Scene');
        this.sceneSelectorController.onChange((selectedSceneName) => {
            saveSettings('selectedScene', selectedSceneName as string);
            this.setScene(selectedSceneName as string);
        });
    }

    private rebuildSceneSelector(selectedValue: string): void {
        const selection = { selectedSceneName: selectedValue };
        this.buildSceneSelector(selection);
        saveSettings('selectedScene', selectedValue);
        this.setScene(selectedValue);
    }

    private clearCycleTimer(): void {
        if (cycleTimerOwner !== this) return;
        clearTimeout(cycleTimer);
        cycleTimer = undefined;
        cycleTimerOwner = null;
    }

    /** (Re)start the countdown to the next scene. Called on every scene switch from this UI and on
     *  every change to the cycle settings, so a manual pick gets the full interval. */
    private restartCycleTimer(): void {
        if (!this.gui) return;
        cycleTimerOwner = this;
        this.clearCycleTimer();
        if (!this.cycleState.cycleScenes) return;
        cycleTimerOwner = this;
        cycleTimer = setTimeout(() => {
            cycleTimer = undefined;
            cycleTimerOwner = null;
            // Wait while the visualizer is hidden (no scene builds in a minimized window) or a custom
            // scene name is half-typed (a switch would rebuild the panel and wipe it). Only the embedded
            // panel shares the visualizer's document; the pop-out's own visibility says nothing about it
            if ((!this.isExternalUI && document.hidden) || this.isTypingSceneName()) {
                this.restartCycleTimer();
                return;
            }
            this.cycleToNextScene();
        }, this.cycleState.cycleSeconds * 1000);
    }

    /** Only "New Scene Name": number boxes and colour fields are text inputs too, and stay focused
     *  after one tweak. */
    private isTypingSceneName(): boolean {
        const input = this.sceneNameInput;
        return input !== null && document.activeElement === input && input.value !== '';
    }

    /** Pick the next built-in scene (sceneNames order) in the scene dropdown, as a user would: it
     *  persists selectedScene and switches scene through the dropdown's onChange. Skips scenes that
     *  failed in this session (sceneHealth); with none left, stays put. */
    private cycleToNextScene(): void {
        if (!this.sceneSelectorController) return;
        const from = this.sceneNames.includes(this.currentSceneKey)
            ? this.currentSceneKey
            : (this.currentBaseScene ?? this.sceneNames[0]);
        const fromIndex = this.sceneNames.indexOf(from);
        let next: string | undefined;
        for (let step = 1; step < this.sceneNames.length; step++) {
            const candidate = this.sceneNames[(fromIndex + step) % this.sceneNames.length];
            if (!isSceneUnusable(candidate)) {
                next = candidate;
                break;
            }
        }
        if (next === undefined) {
            this.restartCycleTimer();
            return;
        }
        this.sceneSelectorController.setValue(next);
        // dat.gui skips updating a focused <select> (issue #552), e.g. right after a manual pick:
        // set it directly, or it shows the old scene and picking that one does nothing
        const select = this.sceneSelectorController.domElement.querySelector('select');
        if (select instanceof HTMLSelectElement) select.value = next;
    }

    private setScene(sceneKey: string, running?: RunningScene) {
        const settings = this.buildSettings(sceneKey, running);
        // Already running with these settings: rebuilding it would lose them (and Butterchurn's preset).
        // The pop-out opened or closed: this UI is new, so start its scene-cycle countdown here too
        if (settings === running?.sceneSettings) {
            this.restartCycleTimer();
            return;
        }
        const baseScene = this.currentBaseScene ?? sceneKey;
        const sceneEventMessage = new SetSceneEvent(
            messageTarget.animation,
            messageAction.setScene,
            baseScene,
            settings,
        );
        if (!this.isExternalUI) {
            const changeSceneEvent = new CustomEvent(messageAction.setScene, {
                detail: { event: sceneEventMessage.toMessage() },
            });
            window.dispatchEvent(changeSceneEvent);
        } else {
            chrome.runtime.sendMessage(sceneEventMessage.toMessage());
        }
        // After the switch: in the embedded UI the scene builds synchronously above, so a slow
        // build (Butterchurn without a GPU) doesn't eat into the scene's time
        this.restartCycleTimer();
    }

    private buildSettings(sceneKey: string, running?: RunningScene): ISceneSetting {
        for (const cleanup of this.sceneCleanups) cleanup();
        this.sceneCleanups = [];

        if (this.sceneSettingsFolder && this.sceneFolder) {
            this.sceneFolder.removeFolder(this.sceneSettingsFolder);
        }

        if (!this.sceneFolder) return {};
        this.sceneSettingsFolder = this.sceneFolder.addFolder('Scene Settings');
        this.sceneSettingsFolder.open();

        this.currentSceneKey = sceneKey;

        let baseSceneName: string;
        let settings: ISceneSetting;

        if (isCustomPreset(sceneKey)) {
            const presetName = customPresetName(sceneKey);
            const presets = loadAllPresets();
            const preset = presets[presetName];
            if (!preset) {
                this.currentBaseScene = null;
                return {};
            }
            baseSceneName = preset.baseScene;
            settings = JSON.parse(JSON.stringify(preset.settings));
        } else {
            baseSceneName = sceneKey;
            const entry = sceneRegistry.find((e) => e.sceneName.toString() === baseSceneName);
            if (!entry) {
                this.currentBaseScene = null;
                return {};
            }
            settings = entry.createDefaultSettings();
        }
        if (running?.sceneName === baseSceneName && Object.keys(running.sceneSettings).length > 0) {
            settings = running.sceneSettings;
        }

        this.currentBaseScene = baseSceneName;
        this.currentSettings = settings;

        const entry = sceneRegistry.find((e) => e.sceneName.toString() === baseSceneName);
        if (!entry) {
            return {};
        }

        // Don't push `settings` to the scene here: when switching, the old scene is
        // still running and would receive the next scene's settings. setScene()
        // delivers them together with the new scene; Reset sends its own.

        this.sceneSettingsFolder
            .add(
                {
                    reset: () => {
                        // Rebuild first, then send the scene the settings the rebuilt panel shows
                        this.buildSettings(sceneKey);
                        setSceneSettings(this.currentSettings, baseSceneName, this.isExternalUI);
                    },
                },
                'reset',
            )
            .name('Reset Settings');

        entry.buildSettingsUI(baseSceneName, settings, this.sceneSettingsFolder, this.isExternalUI, (cb) =>
            this.sceneCleanups.push(cb),
        );

        // Custom Scenes sub-folder (collapsed by default)
        const customScenesFolder = this.sceneSettingsFolder.addFolder('Custom Scenes');

        const saveAsNewState = { presetName: '' };
        const sceneNameController = customScenesFolder.add(saveAsNewState, 'presetName').name('New Scene Name');
        this.sceneNameInput = sceneNameController.domElement.querySelector('input');
        customScenesFolder
            .add(
                {
                    saveAsNew: () => {
                        const trimmed = saveAsNewState.presetName.trim();
                        if (!trimmed) return;
                        savePreset(trimmed, baseSceneName, this.currentSettings);
                        saveAsNewState.presetName = '';
                        this.rebuildSceneSelector(customPresetKey(trimmed));
                    },
                },
                'saveAsNew',
            )
            .name('Save as New Scene');

        if (isCustomPreset(sceneKey)) {
            const presetName = customPresetName(sceneKey);
            customScenesFolder
                .add(
                    {
                        savePreset: () => {
                            savePreset(presetName, baseSceneName, this.currentSettings);
                        },
                    },
                    'savePreset',
                )
                .name('Save Scene');

            const deleteState = { armed: false };
            const deleteController = customScenesFolder
                .add(
                    {
                        deletePreset: () => {
                            if (!deleteState.armed) {
                                deleteState.armed = true;
                                deleteController.name('Click again to confirm');
                                return;
                            }
                            deletePreset(presetName);
                            this.rebuildSceneSelector(this.sceneNames[0]);
                        },
                    },
                    'deletePreset',
                )
                .name('Delete Scene');
        }

        return settings;
    }

    public onPresetsChanged(): void {
        if (!this.sceneSelectorController || !this.sceneFolder) return;
        const current = this.currentSceneKey;
        if (isCustomPreset(current)) {
            const presets = loadAllPresets();
            const name = customPresetName(current);
            if (!presets[name]) {
                this.rebuildSceneSelector(this.sceneNames[0]);
                return;
            }
        }
        const selection = { selectedSceneName: current };
        this.buildSceneSelector(selection);
    }

    public destroy(): void {
        this.clearCycleTimer();
        for (const cleanup of this.sceneCleanups) cleanup();
        this.sceneCleanups = [];

        // Proper cleanup of GUI components
        if (this.sceneSettingsFolder !== null && this.sceneFolder !== null) {
            this.sceneFolder.removeFolder(this.sceneSettingsFolder);
            this.sceneSettingsFolder = null;
        }
        if (this.sceneFolder !== null && this.gui !== null) {
            this.gui.removeFolder(this.sceneFolder);
            this.sceneFolder = null;
        }
        if (this.generalSettingsFolder !== null && this.gui !== null) {
            this.gui.removeFolder(this.generalSettingsFolder);
            this.generalSettingsFolder = null;
        }

        // Destroy the main GUI
        if (this.gui !== null) {
            this.gui.destroy();
            this.gui = null;
        }

        if (this.runtimeAckListener) {
            chrome.runtime.onMessage.removeListener(this.runtimeAckListener);
            this.runtimeAckListener = null;
        }
        if (this.windowAckListener) {
            window.removeEventListener('message', this.windowAckListener);
            this.windowAckListener = null;
        }

        this.captureSourceController = null;
        this.pendingRestartNonce = null;
    }
}
