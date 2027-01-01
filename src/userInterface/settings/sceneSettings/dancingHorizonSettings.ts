import type { GUIFolder } from 'dat.gui';
import type { DancingHorizonSetting } from '@/src/scene/scenes/dancingHorizon/setting';
import { setSceneSettings } from '../settingsManager';

export function dancingHorizonSettings(
    sceneName: string,
    dancingHorizonSettings: DancingHorizonSetting,
    settingsFolder: GUIFolder,
    isExternalUi: boolean,
): void {
    settingsFolder
        .addColor(dancingHorizonSettings, 'horizonColorNight')
        .name('Horizon Color (Night)')
        .onChange((value: string) => {
            dancingHorizonSettings.horizonColorNight = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .addColor(dancingHorizonSettings, 'horizonColorDay')
        .name('Horizon Color (Day)')
        .onChange((value: string) => {
            dancingHorizonSettings.horizonColorDay = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .addColor(dancingHorizonSettings, 'skyColorNight')
        .name('Sky Color (Night)')
        .onChange((value: string) => {
            dancingHorizonSettings.skyColorNight = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .addColor(dancingHorizonSettings, 'skyColorDay')
        .name('Sky Color (Day)')
        .onChange((value: string) => {
            dancingHorizonSettings.skyColorDay = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .addColor(dancingHorizonSettings, 'oceanColorNight')
        .name('Ocean Color (Night)')
        .onChange((value: string) => {
            dancingHorizonSettings.oceanColorNight = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .addColor(dancingHorizonSettings, 'oceanColorDay')
        .name('Ocean Color (Day)')
        .onChange((value: string) => {
            dancingHorizonSettings.oceanColorDay = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .addColor(dancingHorizonSettings, 'moonColor')
        .name('Moon Color')
        .onChange((value: string) => {
            dancingHorizonSettings.moonColor = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .addColor(dancingHorizonSettings, 'sunColor')
        .name('Sun Color')
        .onChange((value: string) => {
            dancingHorizonSettings.sunColor = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(dancingHorizonSettings, 'timeGain', 0.1, 1.0)
        .name('Time Gain')
        .onChange((value: number) => {
            dancingHorizonSettings.timeGain = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(dancingHorizonSettings, 'noiseGain', 0.0, 1.0)
        .name('Noise Gain')
        .onChange((value: number) => {
            dancingHorizonSettings.noiseGain = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(dancingHorizonSettings, 'cloudDensity', 0.0, 10.0)
        .name('Cloud Density')
        .onChange((value: number) => {
            dancingHorizonSettings.cloudDensity = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(dancingHorizonSettings, 'cloudGain', 0.0, 1.0)
        .name('Cloud Gain')
        .onChange((value: number) => {
            dancingHorizonSettings.cloudGain = value;
            setSceneSettings(dancingHorizonSettings, sceneName, isExternalUi);
        });
}
