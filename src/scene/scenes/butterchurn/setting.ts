import presets from 'butterchurn-presets';
import type { ISceneSetting } from '@/src/scene/sceneSetting';

export const getRandomPreset = () => {
    const keys = Object.keys(presets);
    return keys[Math.floor(Math.random() * keys.length)];
};

/** Stable stand-in for a preset name that is no longer bundled: same name → same preset on every load. */
export const getFallbackPreset = (missingName: string) => {
    const keys = Object.keys(presets).sort();
    let hash = 0;
    for (const ch of String(missingName)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return keys[hash % keys.length];
};

export class ButterchurnSetting implements ISceneSetting {
    public blendLength: number = 5;
    public cycleSeconds: number = 20;
    public cyclePresets: boolean = true;
    public preset: string = getRandomPreset();
}
