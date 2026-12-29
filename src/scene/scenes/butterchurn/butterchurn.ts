import butterchurn, { type ButterchurnVisualizer } from 'butterchurn';
import presets from 'butterchurn-presets';
import type { IScene } from '@/src/scene/scene';
import { ButterChurnAudioDataDto, streamType } from '@/src/utils/eventMessage';
import { type ButterchurnSetting, getFallbackPreset, getRandomPreset } from './setting';

// Some presets trap in WASM on every frame (see render()); after this many failed frames in a
// row, load another preset. Give up after this many swaps without a good frame.
const MAX_FAILED_FRAMES = 10;
const MAX_PRESET_SWAPS = 5;

export class Butterchurn implements IScene {
    private canvas: HTMLCanvasElement | null = null;
    private audioData: ButterChurnAudioDataDto;
    private visualizer: ButterchurnVisualizer | null = null;
    private lastTime: number = 0;
    private lastCycleSeconds: number = 0;
    private cyclePresetInterval: ReturnType<typeof setInterval> | null = null;
    private audioBuffer: Uint8Array = new Uint8Array(1024);
    private audioBufferL: Uint8Array = new Uint8Array(1024);
    private audioBufferR: Uint8Array = new Uint8Array(1024);
    private settings: ButterchurnSetting | null = null;
    private pendingLoads = 0;
    private failedFrames = 0;
    private presetSwaps = 0;
    private retriedPreset: string | undefined;
    constructor() {
        this.audioData = new ButterChurnAudioDataDto([], [], []);
    }
    streamType = streamType.butterChurn;
    build(): void {
        this.canvas = document.createElement('canvas');
        this.canvas.width = window.innerWidth;
        this.canvas.height = window.innerHeight;
        this.canvas.style.position = 'fixed';
        this.canvas.style.left = '0';
        this.canvas.style.top = '0';
        this.canvas.style.zIndex = '-1';
        document.body.insertBefore(this.canvas, document.body.firstChild);
        this.lastTime = +Date.now();
        this.visualizer = butterchurn.createVisualizer(null, this.canvas, {
            width: this.canvas.width,
            height: this.canvas.height,
            mesh_width: 64,
            mesh_height: 48,
            pixelRatio: window.devicePixelRatio || 1,
            textureRatio: 1,
            // Compile Milkdrop equations to WASM only — the `new Function` JS
            // fallback would need 'unsafe-eval', which MV3 extension pages ban.
            onlyUseWASM: true,
            // Draw WebGL2 straight into this canvas (patches/butterchurn@3.0.0-beta.5.patch).
            // Stock 3.x renders into an OffscreenCanvas and drawImage()s it into a 2D canvas each
            // frame; without a GPU that is a ~90 ms synchronous readback that blocks this thread.
            renderDirectToCanvas: true,
        });
    }
    updateSettings(settings: ButterchurnSetting): void {
        if (!this.visualizer) return;
        this.settings = settings;
        if (!presets[settings.preset]) {
            // A persisted preset name may no longer exist in the bundled pack
            // (9 presets were dropped between butterchurn-presets 2.x and 3.x).
            // Fall back to a stable stand-in instead of silently rendering nothing
            // (random would give a saved custom scene a different look on every load).
            settings.preset = getFallbackPreset(settings.preset);
            window.dispatchEvent(new CustomEvent('butterchurn-preset-cycled', { detail: settings.preset }));
        }
        const preset = presets[settings.preset];
        // loadPreset is async in butterchurn 3.x (compiles eel → WASM). Swallow
        // rejections so a bad preset can't surface as an unhandled rejection.
        this.pendingLoads++;
        this.visualizer
            .loadPreset(preset, settings.blendLength)
            .catch((error: unknown) => {
                // biome-ignore lint/suspicious/noConsole: surface preset compile failures (e.g. CSP/WASM) in the visualizer console
                console.error(`Failed to load butterchurn preset "${settings.preset}":`, error);
            })
            .finally(() => this.pendingLoads--);
        if (!settings.cyclePresets) {
            if (this.cyclePresetInterval !== null) {
                clearInterval(this.cyclePresetInterval);
            }
        } else if (settings.cycleSeconds !== this.lastCycleSeconds || this.cyclePresetInterval === null) {
            if (this.cyclePresetInterval !== null) {
                clearInterval(this.cyclePresetInterval);
            }
            this.lastCycleSeconds = settings.cycleSeconds;
            this.cyclePresetInterval = setInterval(() => {
                settings.preset = getRandomPreset();
                window.dispatchEvent(new CustomEvent('butterchurn-preset-cycled', { detail: settings.preset }));
                this.updateSettings(settings);
            }, settings.cycleSeconds * 1000);
        }
    }
    updateAudioData(data: ButterChurnAudioDataDto): void {
        // Normal-format DTOs still in flight after a scene switch have no stereo arrays;
        // keep the previous data instead of letting render() throw on them.
        if (data.timeByteArrayLeft && data.timeByteArrayRight) {
            this.audioData = data;
        }
    }
    render(): void {
        if (this.canvas === null || this.visualizer === null) {
            return;
        }

        this.audioBuffer.set(this.audioData.timeByteArray);
        this.audioBufferL.set(this.audioData.timeByteArrayLeft);
        this.audioBufferR.set(this.audioData.timeByteArrayRight);
        const data = this.audioBuffer;
        const dataL = this.audioBufferL;
        const dataR = this.audioBufferR;
        const currentTime = +Date.now();
        const elapsedTime = (currentTime - this.lastTime) / 1000;
        if (this.canvas.width !== window.innerWidth || this.canvas.height !== window.innerHeight) {
            this.canvas.width = window.innerWidth;
            this.canvas.height = window.innerHeight;
            this.visualizer.setRendererSize(this.canvas.width, this.canvas.height);
        }
        this.lastTime = currentTime;
        try {
            this.visualizer.render({
                elapsedTime: elapsedTime,
                audioLevels: {
                    timeByteArray: data,
                    timeByteArrayL: dataL,
                    timeByteArrayR: dataR,
                },
                width: this.canvas.width,
            });
        } catch (error) {
            // butterchurn 3 runs preset equations as WASM, and a few presets trap (e.g. "float
            // unrepresentable in integer range") on every frame, so nothing is ever drawn.
            // Anything else, or a trap we've given up on, goes to the render loop's reporting.
            const isWasmTrap = typeof WebAssembly !== 'undefined' && error instanceof WebAssembly.RuntimeError;
            if (!isWasmTrap || this.presetSwaps >= MAX_PRESET_SWAPS) throw error;
            this.failedFrames++;
            if (this.failedFrames >= MAX_FAILED_FRAMES && this.pendingLoads === 0) {
                this.swapTrappingPreset(this.visualizer);
            }
            return;
        }
        this.failedFrames = 0;
        this.presetSwaps = 0;
    }
    private swapTrappingPreset(visualizer: ButterchurnVisualizer): void {
        const badPreset = this.settings?.preset;
        this.failedFrames = 0;
        this.presetSwaps++;
        this.pendingLoads++;
        // First reload the current preset once with blend 0: the failing one may be the previous
        // preset still running in a blend (e.g. the user just picked another), or a preset whose
        // state went bad. Only if it fails on its own is it replaced.
        if (badPreset !== undefined && badPreset !== this.retriedPreset && presets[badPreset]) {
            this.retriedPreset = badPreset;
            visualizer
                .loadPreset(presets[badPreset], 0)
                .catch((error: unknown) => {
                    // biome-ignore lint/suspicious/noConsole: surface preset compile failures in the visualizer console
                    console.error(`Failed to load butterchurn preset "${badPreset}":`, error);
                })
                .finally(() => this.pendingLoads--);
            return;
        }
        let nextPreset = getRandomPreset();
        while (nextPreset === badPreset) nextPreset = getRandomPreset();
        // biome-ignore lint/suspicious/noConsole: name the preset that keeps failing
        console.warn(`Butterchurn preset "${badPreset}" fails on every frame; switching to "${nextPreset}"`);
        // Blend 0: while blending, butterchurn keeps running (and failing on) the old preset.
        visualizer
            .loadPreset(presets[nextPreset], 0)
            .catch((error: unknown) => {
                // biome-ignore lint/suspicious/noConsole: surface preset compile failures in the visualizer console
                console.error(`Failed to load butterchurn preset "${nextPreset}":`, error);
            })
            .finally(() => this.pendingLoads--);
        // Like automatic cycling: update the in-memory setting so the dropdowns follow (not saved)
        if (this.settings) {
            this.settings.preset = nextPreset;
            window.dispatchEvent(new CustomEvent('butterchurn-preset-cycled', { detail: nextPreset }));
        }
    }
    clean(): void {
        if (this.cyclePresetInterval) {
            clearInterval(this.cyclePresetInterval);
            this.cyclePresetInterval = null;
        }
        if (this.canvas === null) {
            return;
        }
        this.canvas.remove();
        this.canvas = null;
        this.visualizer = null;
    }
}
