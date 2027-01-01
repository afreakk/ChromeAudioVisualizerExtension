import type { GUIFolder } from 'dat.gui';
import type { SynthBarsSetting } from '@/src/scene/scenes/synthBars/setting';
import { setSceneSettings } from '../settingsManager';

export function synthBarSettings(
    sceneName: string,
    synthbarSettings: SynthBarsSetting,
    settingsFolder: GUIFolder,
    isExternalUi: boolean,
): void {
    settingsFolder
        .addColor(synthbarSettings, 'bottomColor')
        .name('Bottom Color')
        .onChange((value: string) => {
            synthbarSettings.bottomColor = value;
            setSceneSettings(synthbarSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .addColor(synthbarSettings, 'topColor')
        .name('Top Color')
        .onChange((value: string) => {
            synthbarSettings.topColor = value;
            setSceneSettings(synthbarSettings, sceneName, isExternalUi);
        });

    settingsFolder
        .add(synthbarSettings, 'noiseGain', 0.0, 1.0)
        .name('Noise Gain')
        .onChange((value: number) => {
            synthbarSettings.noiseGain = value;
            setSceneSettings(synthbarSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(synthbarSettings, 'numberOfbars', 5.0, 80.0)
        .name('Number of Bars')
        .onChange((value: number) => {
            synthbarSettings.numberOfbars = value;
            setSceneSettings(synthbarSettings, sceneName, isExternalUi);
        });
}
