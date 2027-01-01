import { markCurrentSceneUnusable } from '@/src/scene/sceneHealth';

const NOTICE_ID = 'webgl-unavailable-notice';

/** Look shared by the in-window notices (this one and audioNotice.ts). */
export const NOTICE_LOOK =
    'z-index:999998;max-width:480px;color:#fff;font-family:sans-serif;font-size:16px;line-height:1.4;text-align:center;background:rgba(0,0,0,0.7);padding:12px 16px;border-radius:6px;';

/** Explain a blank window: the current scene needs WebGL and the browser gives none (GPU
 *  acceleration off, Chrome on macOS/Linux has no software WebGL fallback any more, only WebGL2
 *  missing, or Chrome blocked WebGL after GPU errors). */
export function showWebGlUnavailableNotice(): void {
    markCurrentSceneUnusable();
    if (document.getElementById(NOTICE_ID)) return;
    const notice = document.createElement('div');
    notice.id = NOTICE_ID;
    notice.textContent =
        "WebGL isn't available in this browser right now. Hardware acceleration may be off, or the browser blocked WebGL after a graphics error. Try another scene, or check chrome://gpu.";
    notice.style.cssText = `position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);${NOTICE_LOOK}pointer-events:none;`;
    document.body.appendChild(notice);
}

export function hideWebGlUnavailableNotice(): void {
    document.getElementById(NOTICE_ID)?.remove();
}
