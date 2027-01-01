import butterchurnPresets from 'butterchurn-presets';
import type { ISceneSetting } from '@/src/scene/sceneSetting';
import { loadSettings } from '@/src/utils/settings';

const presets = butterchurnPresets.getPresets();

// Stored under their own keys (not in ButterchurnSetting), so they persist across opens and stay
// out of custom scenes. The scene reads them on every cycle, so changes from either UI apply.
export const FAVOURITES_KEY = 'butterchurnFavourites';
export const CYCLE_ONLY_FAVOURITES_KEY = 'butterchurnCycleOnlyFavourites';

/** The stored favourites list; anything that isn't a list of strings reads as empty. */
export function loadFavourites(): string[] {
    const stored = loadSettings<unknown>(FAVOURITES_KEY);
    return Array.isArray(stored) ? stored.filter((name): name is string => typeof name === 'string') : [];
}

/** Favourites that still exist in the preset pack, without duplicates. */
export function availableFavourites(): string[] {
    return [...new Set(loadFavourites())].filter((name) => Object.hasOwn(presets, name));
}

export function cycleOnlyFavourites(): boolean {
    return loadSettings<unknown>(CYCLE_ONLY_FAVOURITES_KEY) === true;
}

/** A random preset: from the favourites when "Only Favourites" is on and at least 2 of them
 *  exist, otherwise from the whole pack. Never `current` when there is an alternative. */
export const getRandomPreset = (current?: string) => {
    let pool = Object.keys(presets);
    if (cycleOnlyFavourites()) {
        const favourites = availableFavourites();
        if (favourites.length >= 2) pool = favourites;
    }
    const candidates = pool.length > 1 ? pool.filter((name) => name !== current) : pool;
    return candidates[Math.floor(Math.random() * candidates.length)];
};

export class ButterchurnSetting implements ISceneSetting {
    public blendLength: number = 5;
    public cycleSeconds: number = 20;
    public cyclePresets: boolean = true;
    public preset: string = getRandomPreset();
}
