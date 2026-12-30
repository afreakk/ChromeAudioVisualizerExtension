import { showWebGlUnavailableNotice } from './webGlNotice';

export function createFullscreenCanvas(): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    canvas.style.position = 'fixed';
    canvas.style.left = '0';
    canvas.style.top = '0';
    canvas.style.zIndex = '-1';
    document.body.insertBefore(canvas, document.body.firstChild);
    return canvas;
}

export function createFullscreenWebGLCanvas(): { canvas: HTMLCanvasElement; gl: WebGLRenderingContext | null } {
    const canvas = createFullscreenCanvas();
    const gl = canvas.getContext('webgl');
    if (!gl) {
        // Scenes skip clean() without a context; don't leave an empty canvas behind on every switch
        canvas.remove();
        showWebGlUnavailableNotice();
    }
    return { canvas, gl };
}
