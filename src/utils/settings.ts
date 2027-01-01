import { messageAction } from './eventMessage';

const STORAGE_PREFIX = 'audio-visualizer-settings-';

function keyGenerator(name: string): string {
    return `${STORAGE_PREFIX}${name}`;
}

export { STORAGE_PREFIX };

const settingsCache: Record<string, string> = {};

const isSandboxed = window.parent !== window;

/** Bulk-populate the in-memory cache (used by sandbox on init). */
export function populateSettingsCache(entries: Record<string, string>): void {
    for (const [key, value] of Object.entries(entries)) {
        settingsCache[key] = value;
    }
}

function parseSettingValue<T>(settingsName: string, raw: string): T | null {
    try {
        return JSON.parse(raw) as T;
    } catch (error) {
        delete settingsCache[settingsName];
        if (!isSandboxed) {
            localStorage.removeItem(keyGenerator(settingsName));
        }
        // biome-ignore lint/suspicious/noConsole: corrupt stored settings are cleared silently otherwise — leave a trace
        console.warn(`Failed to parse stored setting "${settingsName}"; falling back to default`, error);
        return null;
    }
}

export function loadSettings<T>(settingsName: string): T | null {
    const cached = settingsCache[settingsName];
    if (cached !== undefined) {
        return parseSettingValue<T>(settingsName, cached);
    }
    if (isSandboxed) {
        return null;
    }
    const stored = localStorage.getItem(keyGenerator(settingsName));
    if (stored !== null) {
        settingsCache[settingsName] = stored;
        return parseSettingValue<T>(settingsName, stored);
    }
    return null;
}
export function updateCacheEntry(key: string, value: string | null): void {
    if (value === null) {
        delete settingsCache[key];
    } else {
        settingsCache[key] = value;
    }
}

export function saveSettings<T>(settingsName: string, settings: T): void {
    const json = JSON.stringify(settings);
    settingsCache[settingsName] = json;
    if (!isSandboxed) {
        localStorage.setItem(keyGenerator(settingsName), json);
    } else {
        // In sandbox: relay save to animation window (parent) which has localStorage
        window.parent.postMessage({ action: messageAction.saveSettings, key: settingsName, value: json }, '*');
    }
}
