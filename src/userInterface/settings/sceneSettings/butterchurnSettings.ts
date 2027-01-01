import butterchurnPresets from 'butterchurn-presets';
import type { GUIFolder } from 'dat.gui';
import {
    availableFavourites,
    type ButterchurnSetting,
    CYCLE_ONLY_FAVOURITES_KEY,
    cycleOnlyFavourites,
    FAVOURITES_KEY,
    loadFavourites,
} from '@/src/scene/scenes/butterchurn/setting';
import { saveSettings } from '@/src/utils/settings';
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
        .min(0)
        .onChange((value: number) => {
            butterchurnSettings.blendLength = value;
            setSceneSettings(butterchurnSettings, sceneName, isExternalUi);
        });
    settingsFolder
        .add(butterchurnSettings, 'cycleSeconds')
        .name('Seconds per Preset')
        .min(1)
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
    buildFavouritesSettings(butterchurnSettings, settingsFolder);
}

/** Favourites cycle list (issue #13). Saved under their own keys; the scene reads them on each cycle. */
function buildFavouritesSettings(butterchurnSettings: ButterchurnSetting, settingsFolder: GUIFolder): void {
    const state = { cycleOnlyFavourites: cycleOnlyFavourites(), count: '' };
    const updateCount = () => {
        const count = availableFavourites().length;
        state.count = state.cycleOnlyFavourites && count < 2 ? `${count} (need 2 to cycle them)` : `${count}`;
        countController.updateDisplay();
    };
    const saveFavourites = (favourites: string[]) => {
        saveSettings(FAVOURITES_KEY, favourites);
        updateCount();
    };
    settingsFolder
        .add(
            {
                addFavourite: () => {
                    const favourites = loadFavourites();
                    if (!favourites.includes(butterchurnSettings.preset)) {
                        saveFavourites([...favourites, butterchurnSettings.preset]);
                    }
                },
            },
            'addFavourite',
        )
        .name('Add Current Preset to Favourites');
    settingsFolder
        .add(
            {
                removeFavourite: () => {
                    saveFavourites(loadFavourites().filter((name) => name !== butterchurnSettings.preset));
                },
            },
            'removeFavourite',
        )
        .name('Remove Current Preset from Favourites');
    // Short label: dat.gui cuts labels off at ~12 characters; the tooltip has the full text
    const cycleOnlyController = settingsFolder
        .add(state, 'cycleOnlyFavourites')
        .name('Only Favourites')
        .onChange((value: unknown) => {
            saveSettings(CYCLE_ONLY_FAVOURITES_KEY, value === true);
            updateCount();
        });
    cycleOnlyController.domElement.parentElement?.setAttribute(
        'title',
        'Cycle only through your favourite presets (needs 2 or more)',
    );
    const countController = settingsFolder.add(state, 'count').name('Favourites');
    const countInput = countController.domElement.querySelector('input') as HTMLInputElement | null;
    if (countInput) countInput.readOnly = true;
    updateCount();
}
