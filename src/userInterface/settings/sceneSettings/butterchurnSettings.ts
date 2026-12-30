import butterchurnPresets from 'butterchurn-presets';
import type { ButterchurnSetting } from '@/src/scene/scenes/butterchurn/setting';
import { setSceneSettings } from '../settingsManager';

export function buildButterchurnSetting(
    sceneName: string,
    butterchurnSettings: ButterchurnSetting,
    settingsFolder: any,
    isExternalUi: boolean,
    onCleanup?: (cb: () => void) => void,
): void {
    const presetController = settingsFolder
        .add(butterchurnSettings, 'preset', Object.keys(butterchurnPresets.getPresets()))
        .name('Preset')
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
        .name('Blend Seconds')
        .onChange((value: number) => {
            butterchurnSettings.blendLength = value;
            setSceneSettings(butterchurnSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(butterchurnSettings, 'cycleSeconds')
        .name('Seconds per Preset')
        .onChange((value: number) => {
            butterchurnSettings.cycleSeconds = value;
            setSceneSettings(butterchurnSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(butterchurnSettings, 'cyclePresets')
        .name('Cycle Presets')
        .onChange((value: boolean) => {
            butterchurnSettings.cyclePresets = value;
            setSceneSettings(butterchurnSettings, sceneName, isExternalUi);
        });
}
