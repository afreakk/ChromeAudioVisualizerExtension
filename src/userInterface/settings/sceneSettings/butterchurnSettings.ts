import butterchurnPresets from 'butterchurn-presets';
import type { GUIFolder } from 'dat.gui';
import type { ButterchurnSetting } from '@/src/scene/scenes/butterchurn/setting';
import { setSceneSettings } from '../settingsManager';

export function buildButterchurnSetting(
    sceneName: string,
    butterchurnSettings: ButterchurnSetting,
    settingsFolder: GUIFolder,
    isExternalUi: boolean,
    onCleanup?: (cb: () => void) => void,
): void {
    const presetController = settingsFolder
        .add(butterchurnSettings, 'preset', Object.keys(butterchurnPresets.getPresets()))
        .onChange((value: string) => {
            butterchurnSettings.preset = value;
            setSceneSettings(butterchurnSettings, sceneName, isExternalUi);
        })
        .listen();

    // Update dropdown when preset cycles automatically
    const presetCycleListener = (event: Event) => {
        butterchurnSettings.preset = (event as CustomEvent<string>).detail;
    };
    window.addEventListener('butterchurn-preset-cycled', presetCycleListener);
    onCleanup?.(() => {
        window.removeEventListener('butterchurn-preset-cycled', presetCycleListener);
        // dat.gui never drops a listened controller (not even on removeFolder/destroy), so its
        // requestAnimationFrame loop would keep updating this detached dropdown forever.
        const listening = (settingsFolder as { __listening?: unknown[] }).__listening;
        const index = listening?.indexOf(presetController) ?? -1;
        if (index !== -1) listening?.splice(index, 1);
    });
    settingsFolder
        .add(butterchurnSettings, 'blendLength')
        .min(0)
        .onChange((value: number) => {
            butterchurnSettings.blendLength = value;
            setSceneSettings(butterchurnSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(butterchurnSettings, 'cycleSeconds')
        .min(1)
        .onChange((value: number) => {
            butterchurnSettings.cycleSeconds = value;
            setSceneSettings(butterchurnSettings, sceneName, isExternalUi);
        });
    settingsFolder.add(butterchurnSettings, 'cyclePresets').onChange((value: boolean) => {
        butterchurnSettings.cyclePresets = value;
        setSceneSettings(butterchurnSettings, sceneName, isExternalUi);
    });
}
