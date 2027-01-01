import { audioProblem, captureSource, type IAudioDataDto } from './eventMessage';
import { NOTICE_LOOK } from './webGlNotice';

const NOTICE_ID = 'no-audio-notice';

const RESTART_HINT = 'Click the extension icon on the tab that plays sound.';

const MESSAGES: Record<audioProblem, string> = {
    [audioProblem.tabCaptureFailed]: `Couldn't capture this tab's audio. Some pages can't be captured, like chrome:// pages, the Chrome Web Store and the new tab page. ${RESTART_HINT}`,
    [audioProblem.recoveryFailed]: `The audio stopped and couldn't be restarted. ${RESTART_HINT}`,
    [audioProblem.tabClosed]: `The captured tab was closed or stopped, so there's no audio. ${RESTART_HINT}`,
    [audioProblem.micEnded]:
        "Microphone / system audio stopped. Check that it's connected, then select it again under Capture source.",
    [audioProblem.noSoundYet]:
        'No sound yet. Play something in this tab, or click the extension icon on the tab that plays sound.',
};

// The "No sound yet" hint for the Microphone source: the tab text would point at the wrong thing.
const NO_SOUND_YET_MIC =
    'No sound yet from Microphone / system audio. Play something, or check which input is selected.';

/** Say why the visuals don't react: audio capture failed or stopped. Small, at the top, with a
 *  close button; removed again when audio capture starts. The first problem stays shown (it is
 *  the cause) until audio starts or the user closes it; only the "no sound yet" hint gives way. */
export function showAudioNotice(problem: unknown, source: captureSource = captureSource.tab): void {
    const text =
        problem === audioProblem.noSoundYet && source === captureSource.microphone
            ? NO_SOUND_YET_MIC
            : MESSAGES[problem as audioProblem];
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
    // Centred in the part of the window left of the settings panel (dat.gui: 300 px wide, 15 px from the
    // right edge), so it doesn't cover the panel. Keeps 232 px of room, so in small windows it overlaps the
    // panel; never reaches past the window's right edge (tiny window, high zoom), where × would be lost.
    notice.style.cssText = `position:fixed;top:16px;left:16px;right:clamp(16px, calc(100% - 248px), 331px);margin:0 auto;width:fit-content;${NOTICE_LOOK}padding-right:36px;`;
    // The visuals' iframe has keyboard focus for the shortcuts: a click on the notice must not take it
    notice.addEventListener('mousedown', (event) => event.preventDefault());
    const message = document.createElement('span');
    message.textContent = text;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Dismiss');
    close.style.cssText =
        'position:absolute;top:4px;right:6px;background:none;border:none;color:#fff;font-size:20px;line-height:1;cursor:pointer;padding:4px;';
    close.addEventListener('click', () => {
        // Dismissed from the keyboard: give focus back to the visuals, where the shortcuts are
        const refocus = document.activeElement === close;
        hideAudioNotice();
        if (refocus) (document.getElementById('theFrame') as HTMLIFrameElement | null)?.focus();
    });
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
