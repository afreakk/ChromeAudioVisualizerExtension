import { messageAction } from './eventMessage';
import { isSandboxed } from './runtimeBridge';

const STORAGE_PREFIX = 'audio-visualizer-settings-';

function keyGenerator(name: string): string {
    return `${STORAGE_PREFIX}${name}`;
}

export { STORAGE_PREFIX };

// In-memory mirror of persisted settings. Top-level extension pages read and write
// localStorage directly; cross-window freshness is kept by `storage`-event listeners
// that call updateCacheEntry(). The sandboxed scene iframe has no localStorage: the
// animation window seeds its cache on load (animation-ready), relays `storage`
// changes into it, and writes its saves to localStorage for it.
const settingsCache: Record<string, string> = {};

/** Bulk-populate the in-memory cache (used by the sandbox on init). */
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
        // In the sandbox: relay the save to the animation window (parent), which has localStorage
        window.parent.postMessage({ action: messageAction.saveSettings, key: settingsName, value: json }, '*');
    }
}
