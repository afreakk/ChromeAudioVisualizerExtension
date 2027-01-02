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

## Retries and failure artifacts

`retries: 1` with `failOnFlakyTests: true`: a test that passes only on retry still fails the run, and the report labels it flaky. A retry runs in a fresh browser, so a bug that only shows after many scene switches can pass there; read flaky reports, do not dismiss them.

Retries run on CI only, and only the retry is traced (`trace: 'on-first-retry'`): tracing doubled the sweep on CI. On failure, `test-results/` holds screenshots, the collected page errors, screenshots of the scenes that failed the sweep, and the retry's trace (`npx playwright show-trace <trace.zip>`). A failure that passes on retry has no trace. CI uploads it as an artifact. Locally there are no retries, so no trace; add `--trace on` to get one.

## Cross-OS workflow (Windows, macOS)

`.github/workflows/cross-os.yml`, not a required check. Runs nightly, on `v*` tags and `release/**` pushes, by hand (Actions → Cross-OS → Run workflow), and on PRs that change `entrypoints/`, `src/`, `package.json`, `pnpm-lock.yaml`, `wxt.config.*`, the workflow, `playwright.crossos.config.ts` or `crossos/`.

- **Browser**: Playwright's bundled Chromium (`pnpm exec playwright install chromium`, the build the pinned `@playwright/test` expects), because branded Chrome 137+ ignores `--load-extension`. No Nix on these runners.
- **GPU**: the runners have none. Launched as users run (without `--enable-unsafe-swiftshader`), Windows renders WebGL with WARP (software Direct3D 11, `angle=d3d11-warp`) and macOS with the VM's Metal device (`Apple Paravirtual device`). With Playwright's default flags Windows uses SwiftShader instead. The job summary shows the backend for both launch modes; the artifact has the full chrome://gpu page with the browser's command line (`gpu/gpu-*.txt`) and a screenshot.
- **smoke**: `playwright.crossos.config.ts` runs three tests of `tests/extension.spec.ts` (extension loads, window opens, the sweep through every scene with synthetic audio) with `E2E_DROP_UNSAFE_SWIFTSHADER=1`, so Windows renders with WARP, and `E2E_SCENE_TIMEOUT_SCALE=2`, because WARP reads WebGL back slower (DancingHorizon's step took 30-31 s of its 30 s). Red means a real failure on that OS; the artifact has the failing scenes' screenshots.
- **full suite** (informational; nightly and manual only): the unchanged Linux suite with Playwright's default flags. It can fail without failing the workflow; its job summary lists the counts and the first error line of each failed test. First runs (2027-01-02): Windows 104/104 in two runs, one flaky test in a third (Butterchurn favourites in the pop-out: the preset dropdown did not follow a cycle within 10 s). macOS, two runs, the same two each time, both likely test-side: the pop-out preset test fails because ArrowDown on a focused `<select>` did not change its value (macOS opens the menu instead; inferred, not reproduced), and the service-worker-restart capture test is flaky, counting 9 audio frames in a second where it wants more than 10.
- **audio throughput guard** (Windows only): see below.

### Audio throughput guard (Windows, WARP)

Job `throughput-guard`: `crossos/throughput.mjs` measures, `crossos/throughput-compare.mjs` judges. It guards against the 12.3.0 class of bug: on PCs without a GPU, rendering starved the offscreen document's capture loop, so audio reached the scenes a third as often. Linux CI never saw it.

- Builds the candidate (the commit under test, or `candidate_ref` when run by hand) and the baseline (the `v12.2.4` tag, or `baseline_ref`) from source in the same job, and measures 3 sessions of each, alternating.
- A session opens the visualizer as the toolbar button does and switches capture to Chromium's fake microphone, so audio takes the real path (offscreen document → `chrome.runtime` → animation window → sandbox). Then it picks every scene in the settings UI, waits 6 s for the frame-rate feedback to settle, and counts the distinct audio frames that reach the frame the scene renders in over 5 s. Butterchurn is held on one preset with cycling off.
- Launched without `--enable-unsafe-swiftshader`; the job fails if the GPU backend is not `d3d11-warp`.
- **Fails** when a scene's median is below 70% of the baseline's and at least 4 frames/s lower, when a session or scene fails, or when the baseline stays under 20 frames/s in every scene (the measurement itself is broken).
- Noise behind the 70%: v12.2.4 against itself, 4 jobs × 21 scenes, gave 0.97-1.07; this branch against v12.2.4, 4 jobs, 0.97-1.03 except one DancingHorizon at 0.81 (it renders at ~25-30 fps there, where the capture rate switches between two steps). 12.3.0 against v12.2.4, 2 jobs: Butterchurn 0.54 and 0.58, CosmicAurora 0.49 and 0.44, so the job fails on it.
- **Reading it**: the job summary has one row per scene: both medians with the min-max of the 3 sessions, the ratio, and rAF callbacks/s (a hint only: it counts UI loops too). Per-session JSON is in the `throughput-*` artifact. One scene failing just under the line is worth a re-run first; drops in several heavy scenes (Butterchurn, ChromaWave, CosmicAurora) are the 12.3.0 pattern.
- By hand: Actions → Cross-OS → Run workflow. `candidate_ref` and `baseline_ref` must name a tag or branch of this repo.

## Adding a scene

Register it (see CLAUDE.md). The sweep reads `sceneNames`, so a new scene is tested automatically: it must build one canvas, draw something within a second of audio, keep changing while audio plays, react to audio, and log no errors.
