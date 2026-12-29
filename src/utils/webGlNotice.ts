const NOTICE_ID = 'webgl-unavailable-notice';

/** Explain a blank window: the current scene needs WebGL and the browser gives none (no GPU
 *  acceleration; Chrome on macOS/Linux no longer falls back to software WebGL). */
export function showWebGlUnavailableNotice(): void {
    if (document.getElementById(NOTICE_ID)) return;
    const notice = document.createElement('div');
    notice.id = NOTICE_ID;
    notice.textContent =
        "WebGL is not available, so this scene can't be shown. Turn on hardware acceleration in your browser settings, or pick another scene.";
    notice.style.cssText =
        'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:999998;max-width:480px;color:#fff;font-family:sans-serif;font-size:16px;line-height:1.4;text-align:center;background:rgba(0,0,0,0.7);padding:12px 16px;border-radius:6px;pointer-events:none;';
    document.body.appendChild(notice);
}

export function hideWebGlUnavailableNotice(): void {
    document.getElementById(NOTICE_ID)?.remove();
}
