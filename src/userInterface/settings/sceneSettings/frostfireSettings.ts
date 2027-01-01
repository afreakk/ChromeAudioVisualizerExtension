import type { GUIFolder } from 'dat.gui';
import type { FrostFireSetting } from '@/src/scene/scenes/frostfire/setting';
import { setSceneSettings } from '../settingsManager';

export function frostFireSettings(
    sceneName: string,
    frostFireSettings: FrostFireSetting,
    settingsFolder: GUIFolder,
    isExternalUi: boolean,
): void {
    settingsFolder
        .addColor(frostFireSettings, 'frostColor')
        .name('Frost Color')
        .onChange((value: string) => {
            frostFireSettings.frostColor = value;
            setSceneSettings(frostFireSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .addColor(frostFireSettings, 'fireColor')
        .name('Fire Color')
        .onChange((value: string) => {
            frostFireSettings.fireColor = value;
            setSceneSettings(frostFireSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .addColor(frostFireSettings, 'blendColor')
        .name('Blend Color')
        .onChange((value: string) => {
            frostFireSettings.blendColor = value;
            setSceneSettings(frostFireSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(frostFireSettings, 'numberOfHexagons', 10, 100.0)
        .name('Number of Hexagons')
        .onChange((value: number) => {
            frostFireSettings.numberOfHexagons = value;
            setSceneSettings(frostFireSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(frostFireSettings, 'height', 0.2, 1.0)
        .name('Height')
        .onChange((value: number) => {
            frostFireSettings.height = value;
            setSceneSettings(frostFireSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(frostFireSettings, 'colorBlend', 0.1, 1.0)
        .name('Color Blend')
        .onChange((value: number) => {
            frostFireSettings.colorBlend = value;
            setSceneSettings(frostFireSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(frostFireSettings, 'dynamicColor', 0.3, 1.0)
        .name('Dynamic Color')
        .onChange((value: number) => {
            frostFireSettings.dynamicColor = value;
            setSceneSettings(frostFireSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(frostFireSettings, 'breathing', 0.0, 0.45)
        .name('Breathing')
        .onChange((value: number) => {
            frostFireSettings.breathing = value;
            setSceneSettings(frostFireSettings, sceneName, isExternalUi);
        });
}
