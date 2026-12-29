# Chrome Audio Visualizer Extension

Chrome extension that visualizes audio from browser tabs using 2D Canvas and WebGL scenes.

## Commands

```bash
pnpm run dev          # Development build with WXT hot-reload
pnpm run build        # Production build
pnpm run compile      # TypeScript type-check only (no emit)
pnpm run lint         # Lint and format check (Biome) - runs in CI
pnpm run lint:fix     # Auto-fix lint and formatting issues
pnpm run zip          # Package for Chrome Web Store
pnpm run check:scenes # Verify all scenes are registered
nix develop --command npx playwright test  # E2E tests (requires build first)
```

## Testing

See [TESTING.md](TESTING.md) for full details. Tests use Playwright to load the extension in Chromium, cycle through all 21 scenes with synthetic audio data, and verify canvas creation, WebGL context health, settings propagation, and console errors. Browsers come from Nix (`flake.nix`), not npm.

## Architecture Overview

| Entrypoint | File Path | Purpose |
|------------|-----------|---------|
| background | `entrypoints/background.ts` | Service worker - tab capture, messaging |
| animation | `entrypoints/animationWindow/main.ts` | Hosts the sandbox iframe; relays chrome.runtime ↔ iframe, settings (localStorage), fullscreen, mic prime |
| sandbox | `entrypoints/sandbox/main.ts` | Sandboxed iframe: SceneManager + **all** scenes + embedded dat.gui + render loop |
| offscreen | `entrypoints/offscreenWindow/main.ts` | Captures + analyses audio via Web Audio API |
| settings | `entrypoints/settingsWindow/main.ts` | External (pop-out) settings UI window using dat.gui |

> Scenes render in a sandboxed iframe because Chromium runs it in its own renderer process.
> Without a GPU, scene rendering blocks its main thread on GPU readbacks; rendered in the
> animation window, that starved the offscreen document's audio capture (same extension
> renderer process). Sandboxed pages have no `chrome.*` APIs and no `localStorage`, so the
> animation window relays for them (`src/utils/runtimeBridge.ts`, `src/utils/settings.ts`).
> The default sandbox CSP allows butterchurn 3's WASM compile.

### Message Flow

```
Tab Audio → background.ts → offscreenWindow (audio capture + analysis)
offscreenWindow → animationWindow (per-frame audio over chrome.runtime, target 'animation')
                → postMessage → sandbox iframe → SceneManager → scene.updateAudioData() → scene.render()
```

The animation window posts `chrome.runtime` messages with `target === 'animation'` (plus the
`restart-capture-ack` for the embedded UI) into the sandbox iframe; nothing else is relayed.
Messages the iframe posts back are sent on over `chrome.runtime` when they target background,
offscreen or settings. Each time the iframe loads it posts `sandbox-ready` and the animation
window answers with its stored settings (`animation-ready`; also sent on the window's load event,
the iframe builds once). The window also relays `storage` events into it, writes its
`saveSettings` calls to `localStorage`, and focuses it so dat.gui's "h" works without a click. The embedded dat.gui drives the
in-frame scene through a registered `EmbeddedUiHost` (direct calls via
`src/userInterface/settings/settingsManager.ts`), not `CustomEvent`s; only the external settings
popup goes over `chrome.runtime`. (A `butterchurn-preset-cycled` `CustomEvent` is still used as a
narrow preset-cycle sync notification.) Audio data is sent as `NormalAudioDataDto` or
`ButterChurnAudioDataDto` with `timeByteArray` (0-255 values).

### Capture source

`captureSource` is a **session-only** setting with background as the single source of truth — it
is NOT stored in `localStorage` or `chrome.storage`. The window always opens with Tab capture
because `chrome.action.onClicked` resets `activeCaptureSource = captureSource.tab`. The user can
opt into Microphone via the dropdown; that choice applies for the lifetime of the animation window
and round-trips through the service worker: each dropdown change sends a `restart-capture` message,
and the responding `restart-capture-ack` carries the authoritative `activeSource` for the UI to
mirror (success or failure — the mic-denial path auto-restores Tab in background, which the UI
picks up via the ack). Fresh UI instances receive their initial dropdown value threaded through
existing setup messages: the animation window's first build defaults to Tab; embedded-UI rebuilds
after external window close receive `source` on the `close-settings-window` message; the external popup reads
`?source=<value>` from its URL. Microphone source calls `navigator.mediaDevices.getUserMedia({ audio: true })`
in the offscreen document — no streamId, no picker. Routing app/system output into Chromium's mic
input is an OS-mixer concern (e.g., pavucontrol "Monitor of <output>" on Linux). Both sources
support silent hot-reload recovery (the offscreen document echoes the current source back via
`initiate-stream`).

## Scene System

**Location**: `src/scene/scene.ts`

```typescript
interface IScene {
    streamType: streamType;           // 'normal' or 'butterChurn'
    build(): void;                    // Create canvas/WebGL context
    updateSettings(settings): void;   // Apply settings changes
    updateAudioData(data): void;      // Receive audio data each frame
    render(): void;                   // Draw frame
    clean(): void;                    // Cleanup resources
}
```

### Scene Lifecycle

**Location**: `src/scene/sceneManager.ts`

1. `build()` - Create and append canvas to DOM
2. `updateSettings()` - Called when user changes settings
3. `updateAudioData()` + `render()` - Called each animation frame
4. `clean()` - Remove canvas, null references

### Adding a New Scene

1. **Create scene folder**: `src/scene/scenes/myScene/`

2. **Create `setting.ts`**:
```typescript
import { ISceneSetting } from '@/src/scene/sceneSetting';

export class MySceneSetting implements ISceneSetting {
    public someValue: number = 1.0;
    public someColor: string = '#ff0000';
}
```

3. **Create `myScene.ts`**:
```typescript
import { IScene } from '@/src/scene/scene';
import { NormalAudioDataDto, streamType } from '@/src/utils/eventMessage';
import { MySceneSetting } from './setting';

export class MyScene implements IScene {
    private canvas: HTMLCanvasElement | null = null;
    private ctx: CanvasRenderingContext2D | null = null;
    private audioData: NormalAudioDataDto;
    private settings: MySceneSetting = new MySceneSetting();

    constructor() {
        this.audioData = new NormalAudioDataDto([]);
    }

    streamType = streamType.normal;

    build(): void {
        this.canvas = document.createElement('canvas');
        this.canvas.width = window.innerWidth;
        this.canvas.height = window.innerHeight;
        this.canvas.style.position = 'fixed';
        this.canvas.style.left = '0';
        this.canvas.style.top = '0';
        this.canvas.style.zIndex = '-1';
        document.body.insertBefore(this.canvas, document.body.firstChild);
        this.ctx = this.canvas.getContext('2d');
    }

    updateSettings(settings: MySceneSetting): void {
        this.settings = settings;
    }

    updateAudioData(data: NormalAudioDataDto): void {
        this.audioData = data;
    }

    render(): void {
        if (!this.canvas || !this.ctx) return;
        if (this.canvas.width !== window.innerWidth ||
            this.canvas.height !== window.innerHeight) {
            this.canvas.width = window.innerWidth;
            this.canvas.height = window.innerHeight;
        }
        const audioArray = this.audioData.timeByteArray;
        // Draw using audioArray values (0-255)
    }

    clean(): void {
        if (this.canvas) {
            if (this.ctx) {
                this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
            }
            this.canvas.remove();
            this.canvas = null;
        }
        this.ctx = null;
    }
}
```

4. **Create settings UI** in `src/userInterface/settings/sceneSettings/mySceneSettings.ts`:
```typescript
import type { GUIFolder } from "dat.gui";
import { setSceneSettings } from "../settingsManager";
import { MySceneSetting } from "@/src/scene/scenes/myScene/setting";

export function mySceneSettings(
    sceneName: string,
    settings: MySceneSetting,
    settingsFolder: GUIFolder,
    isExternalUi: boolean
): void {
    settingsFolder.add(settings, 'someValue', 0, 2).name('Some Value')
        .onChange((value: number) => {
            settings.someValue = value;
            setSceneSettings(settings, sceneName, isExternalUi);
        });
    settingsFolder.addColor(settings, 'someColor').name('Color')
        .onChange((value: string) => {
            settings.someColor = value;
            setSceneSettings(settings, sceneName, isExternalUi);
        });
}
```

5. **Register in two files**:

   `src/scene/sceneNames.ts`:
   ```typescript
   export enum sceneNames {
       // ... existing
       MyScene = 'MyScene',
   }
   ```

   `src/scene/sceneRegistry.ts` — add a `registerScene({...})` entry (scene class, default
   settings, and the settings-UI builder are wired here; the animation window builds its
   `sceneFactoryMap` and the settings UI both from this registry):
   ```typescript
   import { MyScene } from '@/src/scene/scenes/myScene/myScene';
   import { MySceneSetting } from '@/src/scene/scenes/myScene/setting';
   import { mySceneSettings } from '@/src/userInterface/settings/sceneSettings/mySceneSettings';

   registerScene({
       sceneName: sceneNames.MyScene,
       createScene: () => new MyScene(),
       createDefaultSettings: () => new MySceneSetting(),
       buildSettingsUI: mySceneSettings,
   });
   ```

   Run `pnpm run check:scenes` to confirm the scene is registered.

## Audio Data

**Location**: `src/utils/eventMessage.ts`

- `NormalAudioDataDto`: `timeByteArray` (256 bins, 0-255), `timestamp`
- `ButterChurnAudioDataDto`: adds `timeByteArrayLeft`, `timeByteArrayRight` for stereo

```typescript
const value = audioArray[binIndex] || 0;        // 0-255
const normalized = value / 255;                  // 0-1
const scaled = normalized * this.settings.audioSensitivity;
```

## Scene Types

### 2D Canvas
Most scenes. Use `ctx.fillRect()`, `ctx.arc()`, gradients. Semi-transparent background for trails.

### WebGL/Shader
Use `src/utils/openGl/openGl.ts`. Pass audio as uniforms. Examples: `chromaWave`, `circleBurst`.

### Butterchurn
Special Milkdrop scene at `src/scene/scenes/butterchurn/`. Requires `streamType.butterChurn`.

## Dependencies

| Package | Purpose |
|---------|---------|
| `wxt` | Extension build framework |
| `dat.gui` | Settings UI controls |
| `butterchurn` | Milkdrop visualizer |
| `gl-matrix` | Matrix math for 3D scenes |

## Common Patterns

```typescript
// HSL colors
`hsl(${hue}, ${saturation}%, ${lightness}%)`
`hsla(${hue}, ${sat}%, ${light}%, ${alpha})`

// Hex to RGB
const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);

// Trail effect
ctx.fillStyle = `rgba(0, 0, 0, 0.1)`;
ctx.fillRect(0, 0, width, height);
```

## Key Files

| File | Purpose |
|------|---------|
| `src/scene/scene.ts` | IScene interface |
| `src/scene/sceneManager.ts` | Scene lifecycle, render loop |
| `src/scene/sceneNames.ts` | Scene name enum |
| `src/utils/eventMessage.ts` | Message types, audio DTOs |
| `src/utils/settings.ts` | localStorage-backed settings cache (cross-window sync via `storage` events) |
| `src/scene/sceneRegistry.ts` | Scene registry — register new scenes here |
| `src/userInterface/settings/settingsUserInterface.ts` | Settings UI (dat.gui), embedded + external |
| `entrypoints/animationWindow/main.ts` | Animation window: hosts + relays for the sandbox iframe |
| `entrypoints/sandbox/main.ts` | Sandbox iframe: SceneManager + scenes + embedded dat.gui |

## Debugging

- Scenes run in the sandbox iframe - pick `sandbox.html` in the devtools console's context menu
- butterchurn compile/CSP errors surface in the sandbox frame's console
- `pnpm run compile` for type checking
- Scene rendering: `src/scene/sceneManager.ts`
- Audio processing: `entrypoints/offscreenWindow/main.ts`
