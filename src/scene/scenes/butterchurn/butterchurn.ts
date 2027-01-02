import butterchurn, { type ButterchurnVisualizer } from 'butterchurn';
import butterchurnPresets from 'butterchurn-presets';
import type { IScene } from '@/src/scene/scene';
import { ButterChurnAudioDataDto, streamType } from '@/src/utils/eventMessage';
import { showWebGlUnavailableNotice } from '@/src/utils/webGlNotice';
import { type ButterchurnSetting, getRandomPreset } from './setting';

const presets = butterchurnPresets.getPresets();

export class Butterchurn implements IScene {
    private canvas: HTMLCanvasElement | null = null;
    private audioData: ButterChurnAudioDataDto;
    private visualizer: ButterchurnVisualizer | null = null;
    private lastTime: number = 0;
    private lastCycleSeconds: number = 0;
    private cyclePresetInterval: ReturnType<typeof setInterval> | null = null;
    private settings: ButterchurnSetting | null = null;
    private audioBuffer: Uint8Array = new Uint8Array(1024);
    private audioBufferL: Uint8Array = new Uint8Array(1024);
    private audioBufferR: Uint8Array = new Uint8Array(1024);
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
        try {
            // No meshWidth/meshHeight: butterchurn's default 48x36 mesh. A finer one raises the per-vertex
            // JS cost of every frame.
            this.visualizer = butterchurn.createVisualizer(null, this.canvas, {
                width: this.canvas.width,
                height: this.canvas.height,
                pixelRatio: window.devicePixelRatio || 1,
                textureRatio: 1,
            });
        } catch (error) {
            // butterchurn throws when the canvas gets no WebGL2 context: say so instead of a blank window
            if (this.canvas.getContext('webgl2') === null) {
                this.canvas.remove();
                showWebGlUnavailableNotice();
                return;
            }
            throw error;
        }
    }
    updateSettings(settings: ButterchurnSetting): void {
        if (!this.visualizer) return;
        const preset = presets[settings.preset];
        if (!preset) return;
        // Saved custom scenes and the external settings window can still send 0 or negatives: an
        // interval of 0 loads a new preset on every timer tick (rapid full-screen flashing).
        const blendLength = Math.max(0, Number(settings.blendLength) || 0);
        const cycleSeconds = Math.max(1, Number(settings.cycleSeconds) || 0);
        this.settings = settings;
        this.visualizer.loadPreset(preset, blendLength);
        if (!settings.cyclePresets) {
            if (this.cyclePresetInterval !== null) {
                clearInterval(this.cyclePresetInterval);
                // Forget it, so turning cycling back on re-arms it even with the same cycleSeconds
                this.cyclePresetInterval = null;
            }
        } else if (cycleSeconds !== this.lastCycleSeconds || this.cyclePresetInterval === null) {
            if (this.cyclePresetInterval !== null) {
                clearInterval(this.cyclePresetInterval);
            }
            this.lastCycleSeconds = cycleSeconds;
            this.cyclePresetInterval = setInterval(() => {
                // The latest settings object, not the one that armed the interval: the settings pop-out sends
                // a new object on every change, and the sandbox seeds a rebuilt settings UI from the latest
                const current = this.settings ?? settings;
                current.preset = getRandomPreset(current.preset);
                window.dispatchEvent(new CustomEvent('butterchurn-preset-cycled', { detail: current.preset }));
                this.updateSettings(current);
            }, cycleSeconds * 1000);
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
        this.visualizer.render({
            elapsedTime: elapsedTime,
            audioLevels: {
                timeByteArray: data,
                timeByteArrayL: dataL,
                timeByteArrayR: dataR,
            },
            width: this.canvas.width,
        });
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
