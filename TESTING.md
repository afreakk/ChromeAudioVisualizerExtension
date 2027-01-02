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

Job `throughput-guard`: `crossos/throughput.mjs` measures, `crossos/throughput-judge.mjs` holds the rules and limits, `crossos/throughput-compare.mjs` prints the verdict. It guards against the 12.3.0 class of bug: on PCs without a GPU, rendering starved the capture loop, so audio reached the scenes a third as often. Linux CI never saw it.

- **Builds**: the candidate (the commit under test, or `candidate_ref`), the baseline (`baseline_ref`; by default the newest `v*` tag whose release is published, looked up at run time: v12.2.2 on 2027-01-02) and the anchor (`v12.2.4`, fixed, so small drops cannot add up across releases; measured only when it differs from the baseline). A published release's zip is used as is (what users installed); otherwise the tag or branch is built from source. v12.2.4's release is still a draft, which the workflow's read-only token cannot see, so it is built from source.
- **A session** opens the visualizer as the toolbar button does and switches capture to Chromium's fake microphone. Then it picks every scene, waits 6 s for the frame-rate feedback to settle, and measures 5 s in the frame the scene renders in: **audio frames/s** (distinct audio frames arriving), **render fps** (distinct requestAnimationFrame timestamps) and **fresh-audio frames/s** (rendered frames before which newer audio had arrived than before the previous frame; it does not show that the scene used it, drawing is e2e's job). Butterchurn is held on one preset with cycling off. Each session is a fresh browser. A short warm-up session is discarded, then 3 sessions per build in a rotating order (A B C, B C A, C A B; with two builds A B, A B), so no build has two sessions in a row.
- **Screen**: the job sets the runner's screen to 1920x1080, so the window gets the 1600x900 it asks for (1584x861 inside), as on most users' screens; the default 1024x768 shrank it to 1008x681, and the render cost with it. A session fails if the window is smaller than 1500x800. Launched without `--enable-unsafe-swiftshader`; the job fails unless the backend is `d3d11-warp`. Playwright's `--disable-field-trial-config` must stay: without it the backend turned into plain d3d11 and the WebGL scenes built no canvas. Playwright's three switches that keep hidden or occluded windows at full speed are dropped, as a user's Chrome has none of them: without them v12.2.4 against itself gave 0.98-1.08 (2 jobs) and 12.3.0 still failed in 7 scenes.
- **Fails** when the candidate's fresh-audio frames/s are below 85% of the baseline's or the anchor's median in a light scene (reference at least 45 audio frames/s), or below 70% in a heavy one: in the candidate's median, or in 2 candidate sessions while no reference session is below that line. When 2 candidate sessions have duplicate audio frames and no baseline session has any (none of 4,837 12.2.x scene-sessions had one). When audio frames/s or fresh-audio frames/s rise above 125% of the baseline and duplicate audio frames rise too. A difference counts only from max(2, 10% of the reference) frames/s. Also when a build's median render rate is under 5 fps, a reference measures 0, the rendering frame has no canvas, a session fails, the Butterchurn preset is missing, the backend is not WARP, or the baseline stays under 20 audio frames/s everywhere; and when against the baseline a scene is missing or has a different number of canvases, unless the scene is listed in `crossos/scene-changes.txt` (a PR that removes, renames or restructures a scene lists it there on purpose; then it warns, and the entry goes once a release with the change is published). A baseline or anchor build that fails, and a canary build that fails, say so by name.
- **Warns**: heavy scenes between 70% and 85%; a single candidate session below the line, or with duplicates; a drop in audio frames/s while fresh-audio frames/s hold (the capture rate follows the render rate on purpose); a rise above 125% without more duplicates (an intended improvement); against the anchor, a missing scene or a different canvas count; a scene listed in `crossos/scene-changes.txt` that is missing or has a different canvas count against the baseline; a failure in the first 3 sessions that does not hold over all 5.
- **More sessions**: when a check fails in the first 3 sessions, or a single candidate session is below the line or has duplicates, every build gets 2 more full sessions, and the verdict uses all 5. A scene that failed in the first 3 fails only if all 5 fail the same check (reference, kind); a scene that passed in the first 3 fails on any check all 5 fail. 12.3.0's slowdown comes and goes per session, in exactly the sessions with duplicate audio frames: in one trial Butterchurn was clean in sessions 1-2 and starved in 3-5, CosmicAurora starved in 1, 3 and 5. A regression in 1 session of 3 never moves a median of 3; hence the trigger on single sessions and the 2-session rule.
- **Noise behind the limits** (windows-latest, 1920x1080, 2027-01-02, 21 scenes): per-scene medians, both metrics, v12.2.2 against itself in 3 jobs 0.95-1.03 and against the v12.2.4 anchor 0.96-1.05; v12.2.4 against itself in 3 earlier jobs 0.96-1.07; this branch against v12.2.2 0.97-1.02. Single sessions, in 1,077 candidate scene-sessions of A/A and head jobs: one below the line (AudioTerrain, light, 84%), never two in one scene and job, none in heavy scenes; 3 reference sessions below their own median's line. Earlier, on the 1024x768 screen, heavy scenes were noisier: 0.81-1.07 (light 0.97-1.03); the 0.81 was DancingHorizon, whose capture loop a heavy scene starves by different amounts from session to session. Hence 85% for light scenes, 70% for heavy ones, 2 sessions, and the extra sessions.
- **Caught in trials**: 12.3.0 (`release/12.3.0` at 1e14aeb) against v12.2.2 and v12.2.4 failed in 2 of 2 jobs with the current rules, 6-7 scenes each (fresh-audio frames/s: Butterchurn 47-56%, DancingHorizon 48-51%, CosmicAurora 55%); with the earlier rules against v12.2.4 in 4 of 4 jobs, and on the old 1024x768 screen in 4 scenes. A 35 ms busy-wait per frame in Butterchurn, DancingHorizon and CosmicAurora of v12.2.2 failed in all 3 scenes (fresh-audio 57-62% over 5 sessions); those runners were fast (v12.2.2 rendered them at 18-23 fps), so the busy-wait cut more than in an earlier trial, where render fell only to 68-70% and the old check passed it. A 70 ms busy-wait (render 11-16 fps to 6-8) failed in 2 of 2 jobs on fresh-audio frames/s (49-59%); the old audio-only check passed it, because audio frames/s rose to 115-265% (below ~10 fps the render loop stops reporting its frame rate, so capture keeps the faster rate it last got).
- **Catches**: audio reaching the scenes less often, and scenes rendering fewer frames with fresh audio, on a PC without a GPU, in any scene; the audio path changing shape (duplicate or extra messages); a scene losing its canvas or render loop.
- **Misses**: tab capture (the guard uses the microphone path; tab capture needs a user gesture, possible later with #75's `triggerAction` helpers); real GPUs, macOS and Linux; drops smaller than the limits; what the scenes draw; latency (recorded per scene, not judged); problems that need more than 5 s per scene or a long session (leaks, slow drift).
- **Canary**: every Monday 04:41 UTC the job measures 12.3.0 (`release/12.3.0` at 1e14aeb, fetched by SHA) instead, against the same baseline and anchor, and goes red if 12.3.0 passes or the measurement breaks. It reports "canary ref unavailable" if 1e14aeb cannot be fetched or built: do not delete `release/12.3.0`, or have the maintainer tag 1e14aeb first. Trials: canary mode on 12.3.0 passed (14 drops caught); an unknown SHA gave "canary ref unavailable".
- **Reading it**: the job summary has one table per reference: per scene both medians with the min-max of the sessions, the ratios, render fps and the verdict, then the problems and warnings. Per-session JSON is in the `throughput-*` artifact. Drops in several heavy scenes (Butterchurn, CosmicAurora, DancingHorizon) are the 12.3.0 pattern.
- **By hand**: Actions → Cross-OS → Run workflow. `candidate_ref` and `baseline_ref` must name a tag or branch of this repo; they are fetched as `refs/tags/<name>`, else `refs/heads/<name>`.

## Adding a scene

Register it (see CLAUDE.md). The sweep reads `sceneNames`, so a new scene is tested automatically: it must build one canvas, draw something within a second of audio, keep changing while audio plays, react to audio, and log no errors.
