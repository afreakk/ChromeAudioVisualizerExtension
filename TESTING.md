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

## What cannot be tested this way

- **Real tab capture**: dispatching `chrome.action.onClicked` from the test does not grant the activeTab invocation `chrome.tabCapture.getMediaStreamId()` needs, so tab streams never start. Microphone capture works with Chromium's fake device.
- **Looks**: the suite checks that scenes draw and react, not that they look right.
- **Partial scene settings**: an app hazard, not covered. `SceneManager.setScene` skips `updateSettings()` for `{}` (WebGL scenes then draw black); `SceneManager.updateSettings` passes `{}` or a partial object on as the scene's whole settings, leaving fields undefined; a stored preset missing a field throws in dat.gui. Tests send full settings, as the settings UI does.

## Manual checks and their automation

Each release is also tested by hand in Chrome. This maps those checks to tests; the names below are fragments for `-g`.
**Yes**: a test asserts the outcome (a faked trigger is named under Gap). **Partly**: some of the check is not asserted.

Planned work that closes gaps (draft PRs):
- **Real capture**: real tab capture via CDP `Extensions.triggerAction` on a page playing a tone; asserts audio arrives and `getCapturedTabs` goes active, then stopped.
- **Windows/macOS job**: nightly, not required; no GPU (WARP on Windows); audio frames/s per scene against a baseline build.
- **Real worker idle**: a local script that starts Chrome without DevTools on the worker, so it really idles after 30 s.
- **Mic, upgrade, minimize**: mic from a WAV file; upgrade from the store version on the same profile; real minimize under a window manager (Linux).

| Check | Covered by | Gap |
|---|---|---|
| Icon on a music tab: visuals react; closing the window stops capture | Partly: `closing the window after a service-worker restart stops capture` (mic only) | Tab capture never starts in tests → Real capture |
| Butterchurn Cycle Presets off, then on: cycling resumes | Yes: `preset cycling resumes` | Toggled by a settings message, not the checkbox |
| Reset Settings and pop-out open/close, 10×: smooth, memory flat | Partly: `do not leak dat.gui listen loops` | Memory and smoothness: by hand |
| GPU crash during a WebGL scene: it comes back once | Yes: `recovers from a lost` (2), `repeated WebGL context loss` | One context lost via `WEBGL_lose_context`; a real GPU-process crash: by hand |
| No WebGL: a notice; 2D scenes still draw | Yes: `without WebGL` | WebGL removed by a stub; the real setting: by hand |
| Upgrade keeps the selected custom scene, no errors | Partly: `scene selection persists`, `custom preset round-trip`, `stale custom preset`, `malformed settings` | Only storage this build wrote → Mic, upgrade, minimize |
| Icon on a second music tab moves capture; still one window | Partly: `moves capture there`, `double action click` | Stub stream: old capture ending, no gap or double audio → Real capture |
| Captured tab closed: notice; icon on another tab moves capture, notice goes | Partly: `captured track ended`, `click-to-move capture re-enables` | Tab close faked; notice going not asserted → Real capture |
| After the worker idled, icon on a music tab still captures it | Partly, needs PR #69: `after a service-worker restart, a click on another tab captures it` (2) | Worker stopped by CDP, not idle → Real worker idle |
| Mic: visuals react; unplugged → notice, back to Tab; picking it again works | Yes: `Tab→Mic switch through`, `mic track ends`, `microphone permission failure` | Fake device, prompt auto-accepted, unplug faked; real unplug: by hand |
| Silent tab: "No sound yet" after ~5 s, goes on sound | Yes: `no sound yet` (4) | Frames sent by the test; PR #59 adds one through offscreen's analyser |
| Keys F, ←/→, N, double-click; ignored after a slider click; work on a focused dropdown and after closing a notice | Yes: `keys:` (3), `F and double-click`, `F and N on a focused dropdown`, `clicking the audio notice` | Esc leaving fullscreen (Chrome's own) |
| Favourites: Only Favourites cycles just them; N picks from them | Partly: `butterchurn favourites` (6) | N with favourites on |
| Pop-out: open/close keeps the preset; double click opens one; shows the playing preset; reload, then close, leaves one panel | Yes: `opening and closing the settings pop-out`, `opens one pop-out`, `while the pop-out loads`, `visualizer reload while the pop-out is open` | |
| Auto-hide: panel and cursor go after 3 s, come back on mouse move | Yes: `auto-hide controls` | Tested outside fullscreen; the feature doesn't depend on it |
| Cycle scenes: switches on a timer; none while minimized | Yes: `cycle scenes: moves to the next`, `a hidden page` | Minimize faked → Mic, upgrade, minimize |
| No GPU: all 21 scenes react, audio not lagging, FPS no lower than the last release | Partly: `every scene builds one canvas` (SwiftShader) | Audio rate and FPS not compared → Windows/macOS job |
| Count sliders apply at once | Yes: `embedded panel:` (5), `pop-out: a count slider` | |
| Narrow window: notice clear of the settings panel; × closes it | Yes: `does not cover the settings panel`, `in a tiny window` | |
| Hidden window: audio drops to 1 Hz, full rate within ~1 s of restore, CPU drops | Partly, needs PR #58: `audio send rate follows rendering` (3) | Minimize faked → Mic, upgrade, minimize; CPU, and covered windows on Windows: by hand |
| Worker keeps running through 5 min visible and 5 min minimized | Partly, needs PR #59: `keep-alive instead`, `keep-alive wakes it again` | DevTools keep the test worker alive → Real worker idle |
| Closing the window stops capture and the keep-alive | Partly, needs PR #59: `closing the window stops capture and the keep-alive` (mic only) | Tab capture → Real capture |
| CPU on ChromaWave vs the previous build | No | By hand |

Still by hand at release (~15 min): how it looks and sounds; a real GPU (own PC, Mac); a window covered by another on Windows; a real mic unplug; CPU and memory in Chrome's Task Manager; `chrome://gpucrash`; the hardware-acceleration-off setting; the store update in branded Chrome.

## Retries and failure artifacts

`retries: 1` with `failOnFlakyTests: true`: a test that passes only on retry still fails the run, and the report labels it flaky. A retry runs in a fresh browser, so a bug that only shows after many scene switches can pass there; read flaky reports, do not dismiss them.

Retries run on CI only, and only the retry is traced (`trace: 'on-first-retry'`): tracing doubled the sweep on CI. On failure, `test-results/` holds screenshots, the collected page errors, screenshots of the scenes that failed the sweep, and the retry's trace (`npx playwright show-trace <trace.zip>`). A failure that passes on retry has no trace. CI uploads it as an artifact. Locally there are no retries, so no trace; add `--trace on` to get one.

## Adding a scene

Register it (see CLAUDE.md). The sweep reads `sceneNames`, so a new scene is tested automatically: it must build one canvas, draw something within a second of audio, keep changing while audio plays, react to audio, and log no errors.
