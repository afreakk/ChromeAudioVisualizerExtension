import { audioProblem, type IAudioDataDto } from './eventMessage';
import { NOTICE_LOOK } from './webGlNotice';

const NOTICE_ID = 'no-audio-notice';

const RESTART_HINT = 'Close this window, then click the extension icon on the tab that plays sound.';

const MESSAGES: Record<audioProblem, string> = {
    [audioProblem.tabCaptureFailed]: `Couldn't capture this tab's audio. Some pages can't be captured, like chrome:// pages, the Chrome Web Store and the new tab page. ${RESTART_HINT}`,
    [audioProblem.recoveryFailed]: `The audio stopped and couldn't be restarted. ${RESTART_HINT}`,
    [audioProblem.tabClosed]: `The captured tab was closed or stopped, so there's no audio. ${RESTART_HINT}`,
    [audioProblem.micEnded]:
        "The microphone stopped sending audio. Check that it's connected, then close this window and start the visualizer again.",
    [audioProblem.noSoundYet]:
        "No sound yet. Play something in the tab you started the visualizer from. Chrome pages like the New Tab page can't be captured.",
};

/** Say why the visuals don't react: audio capture failed or stopped. Small, at the top, with a
 *  close button; removed again when audio capture starts. The first problem stays shown (it is
 *  the cause) until audio starts or the user closes it; only the "no sound yet" hint gives way. */
export function showAudioNotice(problem: unknown): void {
    const text = MESSAGES[problem as audioProblem];
    if (!text) return;
    const shown = document.getElementById(NOTICE_ID);
    if (shown) {
        if (shown.dataset.problem !== audioProblem.noSoundYet || problem === audioProblem.noSoundYet) return;
        shown.remove();
    }
    const notice = document.createElement('div');
    notice.id = NOTICE_ID;
    notice.setAttribute('role', 'status');
    notice.dataset.problem = String(problem);
    notice.style.cssText = `position:fixed;top:16px;left:50%;transform:translateX(-50%);${NOTICE_LOOK}padding-right:36px;`;
    const message = document.createElement('span');
    message.textContent = text;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Dismiss');
    close.style.cssText =
        'position:absolute;top:4px;right:6px;background:none;border:none;color:#fff;font-size:20px;line-height:1;cursor:pointer;padding:4px;';
    close.addEventListener('click', () => hideAudioNotice());
    notice.append(message, close);
    document.body.appendChild(notice);
}

/** Remove the notice; with `onlyProblem`, only if it is that one. */
export function hideAudioNotice(onlyProblem?: audioProblem): void {
    const shown = document.getElementById(NOTICE_ID);
    if (shown && (onlyProblem === undefined || shown.dataset.problem === onlyProblem)) shown.remove();
}

/** True if a frame from offscreen carries any sound: a frequency bin above 0 (normal stream) or a
 *  time-domain sample off the 128 midline (Butterchurn stream). Only digital silence is silent,
 *  so quiet music counts as sound. */
export function audioHasSound(audioData: IAudioDataDto | undefined): boolean {
    const bins = audioData?.timeByteArray;
    if (!Array.isArray(bins)) return false;
    const silentValue = 'timeByteArrayLeft' in (audioData as object) ? 128 : 0;
    for (const v of bins) if (v !== silentValue) return true;
    return false;
}
