import { loadSettings } from '@/src/utils/settings';

/** General Settings → "Auto-hide controls": stored setting and its default. */
export const AUTO_HIDE_CONTROLS_KEY = 'autoHideControls';
// Off: on by default it would change the window for every user on update, and touch-only users would lose
// the panel after every pause
export const AUTO_HIDE_CONTROLS_DEFAULT = false;

const IDLE_MS = 3000;
const IDLE_CLASS = 'controls-idle';

export function autoHideControlsEnabled(): boolean {
    return loadSettings<boolean>(AUTO_HIDE_CONTROLS_KEY) ?? AUTO_HIDE_CONTROLS_DEFAULT;
}

/** After IDLE_MS without mouse movement or keys, hide the cursor and fade out the dat.gui panel, so
 *  long (fullscreen) sessions show only the visuals. Any mouse movement or key brings both back.
 *  Notices and the FPS overlay stay visible. */
export function startIdleHide(): void {
    const style = document.createElement('style');
    style.textContent = `
.dg.ac { transition: opacity 0.2s; }
body.${IDLE_CLASS}, body.${IDLE_CLASS} * { cursor: none !important; }
body.${IDLE_CLASS} .dg.ac { opacity: 0; visibility: hidden; transition: opacity 0.6s, visibility 0s 0.6s; }`;
    document.head.appendChild(style);

    let lastActivity = performance.now();
    // A focused panel control (text box, dropdown) keeps the panel visible until the mouse moves over
    // the visuals. An open native <select> fires no mousemove, so an open dropdown stays visible too.
    let focusInPanel = false;

    const panel = () => document.querySelector('.dg.ac');
    const onActivity = () => {
        lastActivity = performance.now();
        document.body.classList.remove(IDLE_CLASS);
    };
    document.addEventListener(
        'mousemove',
        (event) => {
            if (!(event.target instanceof Element && event.target.closest('.dg.ac'))) focusInPanel = false;
            onActivity();
        },
        true,
    );
    document.addEventListener('mousedown', onActivity, true);
    document.addEventListener('keydown', onActivity, true);
    document.addEventListener('focusin', (event) => {
        focusInPanel = panel()?.contains(event.target as Node) ?? false;
    });

    setInterval(() => {
        if (document.body.classList.contains(IDLE_CLASS) || performance.now() - lastActivity < IDLE_MS) return;
        if (!autoHideControlsEnabled()) return;
        const p = panel();
        if (p?.matches(':hover')) return;
        if (focusInPanel && p?.contains(document.activeElement)) return;
        document.body.classList.add(IDLE_CLASS);
    }, 250);
}
