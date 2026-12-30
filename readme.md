# Audio visualizer

A Chrome extension that visualizes the audio playing in your current browser tab, or from your
microphone, in a separate window. It ships 21 scenes, from 2D canvas and WebGL visuals to Milkdrop
presets rendered by [Butterchurn](https://github.com/jberg/butterchurn).

**Install**: [Chrome Web Store](https://chromewebstore.google.com/detail/bojhikphaecldnbdekplmadjkflgbkfh)
(extension id `bojhikphaecldnbdekplmadjkflgbkfh`).

**Use**:

1. Open a tab that is playing audio.
2. Click the extension's toolbar icon, or press `Ctrl+Q` (Control+Q on macOS, not ⌘Q, which quits
   Chrome; rebind it at `chrome://extensions/shortcuts`). A visualizer window opens and starts
   capturing that tab. To capture a different tab, close the window first.
3. Use the settings panel in that window to pick a scene and tweak it, save your tweaks as a custom
   scene, switch the capture source to the microphone, toggle fullscreen, or pop the settings out
   into their own window.
4. Keys in the visualizer window: `H` hide the settings panel, `F` (or double-click) fullscreen,
   `←`/`→` previous/next scene, `N` next Butterchurn preset.

## Dev environment

### How to run the project

Install node modules

```bash
pnpm install
```

Run extension

```bash
pnpm dev
```

## Releasing

The store zip comes from CI, never from a laptop build.

1. Bump `version` in `package.json` in a PR. If CI's manifest check fails, review the manifest change
   (new permissions can disable the extension for existing users until they accept them), then run
   `pnpm run build && pnpm run check:manifest --update` and commit the snapshot.
2. Merge, then tag the resulting commit on `wxt-and-manifest-v3`:
   `git tag vX.Y.Z <sha> && git push origin vX.Y.Z`.
3. Wait for the **Release** workflow (lint, type check, build, E2E, zip). It creates a **draft**
   GitHub Release with the zip. It fails if the tag doesn't match the version, isn't on
   `wxt-and-manifest-v3`, or the version isn't above the highest GitHub Release (a leftover draft for
   a higher version counts, so delete it). Re-running it only adds assets a draft is missing and never
   touches a published release; for a code fix, bump the version and tag again.
   Don't re-run the workflow after you've downloaded the zip.
4. Download `audiovisualizer-X.Y.Z-chrome.zip` from the draft. `sha256sum -c` against the attached
   `.sha256` only catches a corrupt download.
5. Smoke test that zip in real Chrome (~5 min): unzip, load it unpacked at `chrome://extensions`
   (disable the store copy first), play music, open the visualizer. Music is still audible, scenes
   move, Butterchurn works.
6. Upload that same zip to the Chrome Web Store.
7. Publish the draft release once the store accepts the update.

To dry-run without publishing: Actions → Release → Run workflow (works once `release.yml` is on
`wxt-and-manifest-v3`). PRs that touch the release tooling run it as a dry run too.

## Capture source

By default the extension captures audio from the active browser tab. In the settings UI, the
**Capture source** dropdown lets you switch to **Microphone / system audio** — the animation
window swaps streams in place; on the first switch Chrome asks for microphone permission, then
visualizes whatever audio input device Chromium is using. The choice is **session-only**: closing
and reopening the animation window starts fresh on Tab. Flip the dropdown back to **Current tab**
to restore tab capture without reopening the window.

"Microphone" literally means Chromium's audio-input device. Routing app or system output into
that input is handled by the OS mixer — see below.

### System audio via microphone on Linux

Use `pavucontrol` (PulseAudio/PipeWire) to redirect Chromium's input from the real microphone to
a monitor of the output. This is the same pattern Discord and OBS users already rely on.

1. In the settings UI, flip `Capture source` to `Microphone / system audio`. Accept Chrome's
   one-time mic prompt. The visualizer swaps streams in place — initially reacting to whatever
   the default mic hears.
2. Open `pavucontrol` → **Recording** tab. Find the Chromium entry and change its input from the
   default mic to `Monitor of <your output device>`. Every app's playback will now flow into the
   visualizer in real time.

Advanced — per-app capture:

```bash
pactl load-module module-null-sink sink_name=viz
```

In `pavucontrol` → **Playback**, move the app you want to visualize (e.g. Spotify) to the `viz`
sink. Then in the **Recording** tab, set Chromium's input to `Monitor of viz`. Only that app's
audio is captured; your speakers stay clean of its output (route to a combined sink if you still
want to hear it).

### System audio on Windows / macOS

- **Windows**: enable "Stereo Mix" in the Sound control panel (Recording devices → right-click →
  Show Disabled Devices → Enable Stereo Mix), then set Chromium's input to Stereo Mix.
- **macOS**: install a virtual audio driver such as
  [BlackHole](https://github.com/ExistentialAudio/BlackHole) or
  [Loopback](https://rogueamoeba.com/loopback/) and route app output into it, then set
  Chromium's input to the virtual device.
