// Scenes that didn't work in this session (build threw, no WebGL, or lost their WebGL context), so
// scene cycling can skip them. Session-only: module state of the page, never stored.
// The sandbox records them; the embedded settings UI shares this module with it, and the pop-out
// settings window gets the list over chrome.runtime (see sandbox/main.ts).

/** Message action of the list sent to the pop-out settings window. */
export const UNUSABLE_SCENES_ACTION = 'unusable-scenes';

const unusableScenes = new Set<string>();
let currentScene: string | null = null;
let onUnusable: ((sceneNames: string[]) => void) | null = null;

/** The sandbox calls this right before it builds `sceneName`. */
export function setCurrentScene(sceneName: string): void {
    currentScene = sceneName;
}

export function markCurrentSceneUnusable(): void {
    if (currentScene !== null) markScenesUnusable([currentScene]);
}

export function markScenesUnusable(sceneNames: string[]): void {
    const before = unusableScenes.size;
    for (const name of sceneNames) unusableScenes.add(name);
    if (unusableScenes.size !== before) onUnusable?.(unusableScenesList());
}

export function isSceneUnusable(sceneName: string): boolean {
    return unusableScenes.has(sceneName);
}

export function unusableScenesList(): string[] {
    return Array.from(unusableScenes);
}

/** Called with the full list whenever a scene is newly marked. */
export function onSceneMarkedUnusable(listener: (sceneNames: string[]) => void): void {
    onUnusable = listener;
}
