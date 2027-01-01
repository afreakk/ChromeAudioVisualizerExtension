import type { IScene } from '@/src/scene/scene';
import type { ISceneSetting } from '@/src/scene/sceneSetting';
import {
    type IAudioDataDto,
    messageAction,
    messageTarget,
    StartStreamEvent,
    streamType,
} from '@/src/utils/eventMessage';
import { hideWebGlUnavailableNotice } from '@/src/utils/webGlNotice';
import { markCurrentSceneUnusable } from './sceneHealth';

export class SceneManager {
    private scene: IScene | null = null;
    private buildingScene = false;
    private bufferedAudioData: IAudioDataDto | null = null;
    private sceneSettings: ISceneSetting = {};

    /** Settings the current scene was built with or last updated with. */
    get currentSettings(): ISceneSetting {
        return this.sceneSettings;
    }

    updateAudioData(data: IAudioDataDto) {
        // Return if there is no scene
        if (!this.scene) {
            return;
        }
        // Buffer audio data during scene transitions so the first render uses fresh data
        if (this.buildingScene) {
            this.bufferedAudioData = data;
            return;
        }
        this.scene.updateAudioData(data);
    }
    updateSettings(settings: ISceneSetting) {
        // Return if there is no scene
        if (!this.scene) {
            return;
        }
        // Return if the scene is still being built
        if (this.buildingScene) {
            return;
        }
        this.sceneSettings = settings;
        // Log a scene's exception here instead of leaving it uncaught in the
        // CustomEvent/postMessage handler that delivered the settings.
        try {
            this.scene.updateSettings(settings);
        } catch (error) {
            // biome-ignore lint/suspicious/noConsole: scene settings failures should be visible in the sandbox console
            console.error('Failed to apply scene settings:', error);
        }
    }

    setScene(scene: IScene, settings: ISceneSetting) {
        const newScene = scene;
        this.sceneSettings = settings;
        this.buildingScene = true;
        // The new scene shows the notice again if it needs WebGL and can't get it
        hideWebGlUnavailableNotice();
        try {
            // Clean up the current scene first to free WebGL context
            // before building the new one (avoids hitting browser context limit)
            if (this.scene) {
                this.scene.clean();
                this.scene = null;
            }
            try {
                newScene.build();
            } catch (error) {
                // Only the new scene's own build: scene cycling skips it from now on
                markCurrentSceneUnusable();
                throw error;
            }
            // Set the new scene
            this.scene = newScene;
            // Apply settings only if non-empty (avoid overwriting defaults with {})
            if (settings && Object.keys(settings).length > 0) {
                this.scene.updateSettings(settings);
            }
        } catch (_error) {
            // biome-ignore lint/suspicious/noConsole: scene build failures should be visible in the sandbox console
            console.error('Failed to build scene:', _error);
        } finally {
            const animationWindowCreated = new StartStreamEvent(
                messageTarget.offscreen,
                messageAction.startStream,
                this.scene ? this.scene.streamType : streamType.normal,
            );
            if (window.sandboxEventMessageHolder?.source) {
                window.sandboxEventMessageHolder.source.postMessage(animationWindowCreated.toMessage(), {
                    targetOrigin: window.sandboxEventMessageHolder.origin,
                });
            }
            this.buildingScene = false;
            // Apply buffered audio data so the first render uses fresh data
            if (this.bufferedAudioData && this.scene) {
                this.scene.updateAudioData(this.bufferedAudioData);
                this.bufferedAudioData = null;
            }
        }
    }

    renderScene() {
        if (!this.scene) {
            // Return if there is no scene
            return;
        }
        // Return if the scene is still being built
        if (this.buildingScene) {
            return;
        }
        this.scene.render();
    }
}
