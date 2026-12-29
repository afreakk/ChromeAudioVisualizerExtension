/**
 * Scenes render in a sandboxed iframe (sandbox.html) so that, in Chromium, they run in
 * their own renderer process. Without a GPU, a scene's GPU readbacks block its main
 * thread; in a separate process that no longer starves the offscreen document's audio
 * capture, which shares the extension renderer with the animation window.
 *
 * Sandboxed pages have an opaque origin: no chrome.* APIs and no localStorage. The
 * animation window (the iframe's parent) relays for them, as in 12.2.3:
 * - chrome.runtime messages it receives are posted into the iframe;
 * - messages the iframe posts to it are sent on over chrome.runtime when they target
 *   background, offscreen or settings.
 *
 * Code shared between the sandbox and top-level extension pages (the embedded and the
 * external settings UI, SceneManager) talks to chrome.runtime through these helpers.
 */
export const isSandboxed = window.origin === 'null';

export function sendRuntimeMessage(message: object): void {
    if (isSandboxed) {
        window.parent.postMessage(message, '*');
        return;
    }
    chrome.runtime.sendMessage(message);
}

/** Listen for chrome.runtime messages (relayed by the parent when sandboxed). Returns an unsubscribe. */
export function addRuntimeMessageListener(listener: (message: unknown) => void): () => void {
    if (isSandboxed) {
        const onWindowMessage = (event: MessageEvent) => {
            if (event.source !== window.parent) return;
            listener(event.data);
        };
        window.addEventListener('message', onWindowMessage);
        return () => window.removeEventListener('message', onWindowMessage);
    }
    const onRuntimeMessage = (message: unknown) => {
        listener(message);
    };
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    return () => chrome.runtime.onMessage.removeListener(onRuntimeMessage);
}
