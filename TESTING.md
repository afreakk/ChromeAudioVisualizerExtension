# Testing

## Setup

Browsers and the Playwright driver come from Nix via `flake.nix`. The npm package `@playwright/test` (pinned to match the Nix `playwright-driver` version) provides the test runner.

```bash
nix develop   # enters shell with PLAYWRIGHT_BROWSERS_PATH set
```

The flake exports three environment variables automatically:

| Variable | Purpose |
|----------|---------|
| `PLAYWRIGHT_BROWSERS_PATH` | Points to Nix-provided Chromium/Firefox/WebKit |
| `PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS` | Bypasses host library checks on NixOS |
| `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD` | Prevents npm postinstall from downloading browsers |

**Version matching**: The `@playwright/test` npm package version must match the `playwright-driver` version in the locked nixpkgs. Check with `nix eval --inputs-from . nixpkgs#playwright-driver.version` (plain `nix eval nixpkgs#...` reads your registry, not `flake.lock`). Bump both in one PR: `nix flake lock --override-input nixpkgs github:NixOS/nixpkgs/<rev>`, since `flake.nix` names `nixpkgs` without a URL and a plain `nix flake update` would lock whatever your local registry points at.

## Running Tests

```bash
pnpm run build                                            # tests load .output/chrome-mv3/
nix develop --command npx playwright test                 # all tests (~2 min locally)
nix develop --command npx playwright test -g "FPS"        # by name
```

Chromium runs headed (extensions need it); windows open on your desktop. CI runs it under `xvfb-run` with no GPU (SwiftShader), where WebGL is slow and one page read can take over a second. Current Chrome gives no WebGL at all without a GPU unless `--enable-unsafe-swiftshader` is passed; Playwright passes it by default, so don't add it to `ignoreDefaultArgs`.

## How the suite works

All tests live in `tests/extension.spec.ts` and share one persistent Chromium context with the built extension loaded (`--load-extension`). The capture-source tests use a second context with a fake microphone.

- **Pages**: `openAnimationPage()` opens `animationWindow.html` and waits for the sandbox's dat.gui and first scene canvas. It starts on a light 2D scene (RoundSpectrum) unless the test stores a selection or asks for the app's default (Butterchurn).
- **Scenes**: `switchScene()` picks a scene in the settings UI's "Select Scene" dropdown, as a user does, so the scene gets its full default settings. A bare `set-scene` message with `{}` settings leaves WebGL scenes black.
- **Audio**: synthetic DTOs in the shapes the offscreen document sends: mono 512 bins for normal scenes, stereo 1024 bins for Butterchurn. They are posted to the sandbox iframe from inside the page at ~60 fps, or through `chrome.runtime` from the service worker in the relay test.
- **Drawing**: `readCanvas()` reads the scene canvas back on a ~200x200 grid: non-black samples, brightness, and the samples themselves, so two reads can be compared. 2D uses `getImageData`; WebGL uses `readPixels`, which works because an init script forces `preserveDrawingBuffer: true` on every WebGL context (it reaches the sandboxed iframe). The same script records each canvas's context type, so a canvas without a context reads as "no rendering context" instead of getting one created by the test. Old pixels persist (2D always, WebGL because of `preserveDrawingBuffer`), so a scene must also change between two reads while audio plays.
- **Errors**: every page records `pageerror` and `console.error` from creation, including errors inside the sandbox iframe. A test fails on any error not in `KNOWN_APP_ERRORS` (empty today). On failure the errors are printed and attached.
- **Background errors**: a browser-level CDP session attaches to the service worker and the offscreen document (neither is a Playwright page) and records `console.error` and uncaught exceptions, including unhandled promise rejections. `afterEach` fails the test on any of them, after closing its windows, so errors caused by the close count too. The only allowed one is in `CAPTURE_CONTEXT_BACKGROUND_ERRORS`: the action-opened window's tab capture always fails in tests (see Real tab capture below). The offscreen document only exists in the capture-source context, so only those tests cover it.
- **Isolation**: `afterEach` closes the test's pages and clears the extension's localStorage, pass or fail. It does not reset the service worker or offscreen document: the capture tests share background state (`streaming`, `activeCaptureSource`, `restartInFlight`), which only resets when an action-opened animation window closes, so a failing capture test can make the next one fail too.

## Tests

| Test | Fails when |
|------|-----------|
| every scene builds one canvas, draws, and logs no errors | any of the 21 scenes: no or extra canvas, blank output, frozen output while audio plays, lost WebGL context, GL error, page/console error, or a hang (named per scene); also a leak from the last scene. Every scene except Butterchurn (random preset) must change at least twice as much from silence to loud as over a silent stretch, or change brightness 20%; 14 must get brighter. DancingHorizon's clock is held still for this check, because its day/night cycle changes the picture as much as audio does. Logs each scene step's time against its timeout |
| animation window opens with sandbox iframe and dat.gui | the window, sandbox, settings UI or default scene fails to come up |
| a slider in the embedded settings UI changes the running scene | clicking ChromaWave's Intensity slider (in-window dat.gui, CustomEvent path) does not change the picture |
| embedded panel count sliders (5), pop-out count slider | a count slider (FloatingCubes cubes, PaintSplash splashes, HexagonPulse tile size/layers/stars, CosmicAurora stars/waves) in the embedded panel, the pop-out, or the embedded panel rebuilt after the pop-out closes does not change how many objects the scene draws per frame (counted from its 2D-context calls), or another slider re-creates its random stars or cubes |
| scene settings from the external settings window reach the running scene | full settings sent over `chrome.runtime` from the service worker (the pop-out window's message route, not its UI code) do not reach the scene (`intensity: 0` must go black) |
| pop-out settings round trip | clicking Open settings in Window does not open the pop-out or remove the embedded UI, a scene picked in the pop-out does not reach the animation window, or closing the pop-out does not bring back exactly one embedded UI showing that scene and the Tab source |
| the Show FPS checkbox | the checkbox does not show or hide the FPS overlay, or the choice is not restored when the window reopens |
| audio data flows through chrome.runtime relay to sandbox | the animationWindow relay drops audio, or the reverse relay drops `start-stream` |
| butterchurn stereo audio path / survives mono audio | Butterchurn does not draw, logs errors, or dies on normal-format DTOs (issue #15) |
| a scene that throws in render() does not kill the render loop | the loop stops, or the error is logged more than once per 5 s |
| FPS tests (4) | reported FPS differs from the measured rAF rate (also under load), reports stop after scene switches, or do not resume when a message re-sets the reply source |
| leak, rapid switching, WebGL context limit | canvases leak, rapid switches crash, or a WebGL scene cannot get a live context after 42 builds |
| malformed audio, non-existent scene, non-animation targets | bad input breaks the scene for good, or replaces the current scene |
| persistence, custom presets, stale/malformed settings, settings proxy, preset cycle | stored selection or presets are not applied, bad stored values break startup, or sandbox settings writes do not reach localStorage |
| capture source (3) | Tab→Mic does not ack or deliver mic frames, a concurrent restart is not rejected, or mic denial does not fall back to Tab |
| Toggle Fullscreen | clicking the button does not put the action-opened window in fullscreen and take it out again (the click goes through the offscreen document, so it also fails when that document drops the message) |
| second action click (8) | a click while the window is open opens another window instead of focusing it, a double click opens two windows, a click on another tab (silent or not) does not move a Tab capture there, a click on the captured tab asks for a new stream, a tab that cannot be captured (chrome://) stops the running capture or leaves the click/restart guard stuck, a click switches capture in Microphone mode or while a restart is in flight, or after a service-worker restart a click (the first or a later one) opens a second window or starts a capture while the source is unknown, or closing the visualizer leaves the pop-out open or the capture running |

## Real-Chrome tests (`tests/real/`)

A second config, `playwright.real.config.ts`, runs tests that start capture the way a user does. CI runs them in the non-required **Real Chrome** workflow; on pull requests each test runs 5 times (flake burn-in).

The tests play sound. This runs them on a private Xvfb display with Chrome cut off from PulseAudio/PipeWire (an empty `XDG_RUNTIME_DIR`), so no window opens on your desktop and nothing plays. Needs `xvfb-run` (Ubuntu: `xvfb`; Nix: `nix shell nixpkgs#xvfb-run`):

```bash
pnpm run build
env -u WAYLAND_DISPLAY -u PULSE_SERVER XDG_RUNTIME_DIR="$(mktemp -d)" nix develop --command \
  xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24" \
  npx playwright test -c playwright.real.config.ts
```

- **Icon click**: CDP `Extensions.triggerAction` on the page's tab target (needs `--enable-unsafe-extension-debugging`). Chrome grants activeTab and fires `action.onClicked`, as for a real click.
- **Ctrl+Q**: a raw CDP `Input.dispatchKeyEvent` with `nativeVirtualKeyCode` set. Playwright's `keyboard.press` does not trigger extension shortcuts.
- **Audio**: the test serves pages that play a sine (440 Hz, 1000 Hz). A test passes only if the scene receives that tone: its loudest frequency bin is within 2 bins of the tone's.
- **Capture state**: `chrome.tabCapture.getCapturedTabs()` from the service worker.
- Each test launches its own browser. Service-worker and offscreen errors fail the test; none are allowed.
- **Decoy tab**: the icon and Ctrl+Q tests first open another tab playing 1000 Hz. Offscreen's stream recovery captures the first audible tab it finds, so without the decoy a build that never captured the clicked tab would still pass.
- **Microphone**: Chrome's fake capture device plays a WAV the test writes (1000 Hz) as the microphone (`--use-fake-device-for-media-stream --use-file-for-fake-audio-capture=<wav>`). The mic permission is granted, then revoked, with CDP `Browser.setPermission` (held by one CDP session: CDP drops the override when the session detaches). Don't add `--use-fake-ui-for-media-stream`: with it, tab capture silently captures nothing.
- **Minimize** (Linux only): the test launches Chrome itself and attaches with `connectOverCDP({ noDefaults: true })`, and starts openbox on its display. Under `launchPersistentContext`, Playwright's flags and focus emulation keep a minimized window rendering. Opt-in with `REAL_CHROME_OPENBOX=1`, only on a private Xvfb: on a desktop display openbox would take over window management. Without it the test skips locally and fails on CI. Locally: add `REAL_CHROME_OPENBOX=1` to the `env` in the command above, with openbox on PATH (`nix shell --inputs-from . nixpkgs#openbox`).

| Test | Fails when |
|------|-----------|
| icon click captures the clicked tab | the clicked tab's 440 Hz does not reach the scene (the decoy's 1000 Hz does not count), anything but the clicked tab is captured, a notice shows, or closing the visualizer leaves it captured |
| icon click on another tab moves the capture | the second tab's tone does not reach the scene, the first tab stays captured, or a second visualizer window opens |
| closing the captured tab, then an icon click on another tab | the "captured tab was closed" notice does not show, a capture stays live, or audio keeps arriving; then the click does not capture the other tab, its tone does not reach the scene, the notice stays, or a second window opens |
| Ctrl+Q shortcut | the shortcut does not open the visualizer, or it captures anything but the tab it was pressed in (decoy as above) |
| picking Microphone | the WAV's tone does not reach the scene, or the tab stays captured |
| revoking the mic permission | no "Microphone / system audio stopped" notice, the dropdown stays on Microphone, or audio keeps arriving. Stands in for an unplug; a real unplug was not tried (it can end the track another way, or not at all when the OS switches inputs) |
| minimized visualizer | it keeps rendering (rAF or 2D draw calls) or stays visible while minimized, the capture stops, or an icon click does not bring it back rendering. A spy on `chrome.windows.update` in the service worker checks that background restores it (`state: 'normal'`): openbox alone would restore it on focus |
| cycle scenes while minimized | cycle scenes (every 2 s) does not switch while the visualizer shows, switches while it is minimized, or does not switch again after an icon click restores it |

## What cannot be tested this way

- **Real tab capture** (in `tests/extension.spec.ts`): dispatching `chrome.action.onClicked` from the test does not grant the activeTab invocation `chrome.tabCapture.getMediaStreamId()` needs, so tab streams never start. The real-Chrome tests above cover it. Microphone capture works with Chromium's fake device.
- **Looks**: the suite checks that scenes draw and react, not that they look right.
- **Partial scene settings**: an app hazard, not covered. `SceneManager.setScene` skips `updateSettings()` for `{}` (WebGL scenes then draw black); `SceneManager.updateSettings` passes `{}` or a partial object on as the scene's whole settings, leaving fields undefined; a stored preset missing a field throws in dat.gui. Tests send full settings, as the settings UI does.

## Retries and failure artifacts

`retries: 1` with `failOnFlakyTests: true`: a test that passes only on retry still fails the run, and the report labels it flaky. A retry runs in a fresh browser, so a bug that only shows after many scene switches can pass there; read flaky reports, do not dismiss them.

Retries run on CI only, and only the retry is traced (`trace: 'on-first-retry'`): tracing doubled the sweep on CI. On failure, `test-results/` holds screenshots, the collected page errors, screenshots of the scenes that failed the sweep, and the retry's trace (`npx playwright show-trace <trace.zip>`). A failure that passes on retry has no trace. CI uploads it as an artifact. Locally there are no retries, so no trace; add `--trace on` to get one.

## Adding a scene

Register it (see CLAUDE.md). The sweep reads `sceneNames`, so a new scene is tested automatically: it must build one canvas, draw something within a second of audio, keep changing while audio plays, react to audio, and log no errors.
