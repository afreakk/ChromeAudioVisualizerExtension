import { markScenesUnusable, UNUSABLE_SCENES_ACTION } from '@/src/scene/sceneHealth';
import { type RunningScene, SettingsUserInterface } from '@/src/userInterface/settings/settingsUserInterface';
import { captureSource, GenericEvent, messageAction, messageTarget } from '@/src/utils/eventMessage';

document.body.style.backgroundColor = 'black';
const params = new URLSearchParams(location.search);
const sourceParam = params.get('source');
const initialSource = sourceParam === captureSource.microphone ? captureSource.microphone : captureSource.tab;
// The scene running in the animation window (see background.ts), so opening the pop-out doesn't rebuild it
let running: RunningScene | undefined;
const sceneName = params.get('scene');
try {
    const sceneSettings = JSON.parse(params.get('settings') ?? 'null');
    if (sceneName && sceneSettings && typeof sceneSettings === 'object') running = { sceneName, sceneSettings };
} catch {
    // Bad JSON: build from defaults, as without it
}
try {
    const unusable = JSON.parse(params.get('unusable') ?? '[]');
    if (Array.isArray(unusable))
        markScenesUnusable(unusable.filter((n: unknown): n is string => typeof n === 'string'));
} catch {
    // Bad JSON: the sandbox sends the list again on the next set-scene
}
// A reload must not show these values again once they are stale
history.replaceState(null, '', `?source=${encodeURIComponent(initialSource)}`);
const settingsUserInterface = new SettingsUserInterface(true, initialSource);
settingsUserInterface.buildScene(running);

// Set once the user uses this window (see butterchurnPresetPlaying below)
let touched = false;
for (const type of ['pointerdown', 'keydown']) {
    window.addEventListener(
        type,
        () => {
            touched = true;
        },
        { capture: true, once: true },
    );
}

// Forward messages targeted at settings as local CustomEvents (e.g. preset cycle notifications)
chrome.runtime.onMessage.addListener((message) => {
    if (message.action === UNUSABLE_SCENES_ACTION && Array.isArray(message.sceneNames)) {
        markScenesUnusable(message.sceneNames.filter((n: unknown): n is string => typeof n === 'string'));
    }
    if (message.action === 'butterchurn-preset-cycled') {
        window.dispatchEvent(new CustomEvent('butterchurn-preset-cycled', { detail: message.preset }));
    }
    // The answer to the ask below. It can arrive late (a busy visualizer): once the user has touched this
    // window it would undo their own pick, so it is dropped then.
    if (message.action === messageAction.butterchurnPresetPlaying && !touched) {
        window.dispatchEvent(new CustomEvent('butterchurn-preset-cycled', { detail: message.preset }));
    }
});
// The preset in the URL is the one playing at the click; one Butterchurn cycled to before this listener
// existed was lost. Ask for the playing one.
chrome.runtime
    .sendMessage(new GenericEvent(messageTarget.animation, messageAction.getButterchurnPreset).toMessage())
    .catch(() => {
        // Visualizer already closed
    });
