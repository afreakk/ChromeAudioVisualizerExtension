import { defineConfig } from 'wxt';

export default defineConfig({
    webExt: {
        startUrls: ['https://hearthis.at/popular/'],
        chromiumArgs: ['--remote-debugging-port=9333'],
    },
    manifest: {
        permissions: ['tabCapture', 'offscreen'],
        // Chrome's MV3 default for extension pages, pinned. Scenes (incl. butterchurn 3.x,
        // which compiles Milkdrop equations to WASM) render in entrypoints/sandbox, which
        // WXT lists under `sandbox.pages`; Chrome's default sandbox CSP ('unsafe-eval')
        // allows the WASM compile, so no sandbox CSP is set here.
        content_security_policy: {
            extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
        },
        action: {
            default_icon: 'icon/icon256.png',
        },
        // Shortcut for the toolbar action (fires action.onClicked). Users can rebind it at
        // chrome://extensions/shortcuts. On macOS plain Ctrl becomes ⌘, and ⌘Q quits the browser.
        commands: {
            _execute_action: {
                suggested_key: { default: 'Ctrl+Q', mac: 'MacCtrl+Q' },
            },
        },
    },
    vite: () => ({
        server: {
            cors: true,
        },
    }),
});
