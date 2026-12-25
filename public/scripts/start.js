// ─── Loaded first: a way out when another part of the page does not arrive ───
// It happens on a weak connection, and for a moment while a new version goes online. The desktop cannot start
// without all of its scripts, and a click on the splash screen would do nothing.

'use strict';

(() => {
    const missing = (event) => {
        if (!(event.target instanceof HTMLScriptElement)) return;
        const splash = document.getElementById('splash');
        const again = (e) => { if (e.type === 'click' || e.key === 'Enter' || e.key === ' ') location.reload(); };
        const problem = 'Something did not load. Click to try again';
        splash.querySelector('.splash-subtitle').textContent = problem;
        splash.setAttribute('aria-label', problem);
        splash.addEventListener('click', again);
        splash.addEventListener('keydown', again);
    };
    window.addEventListener('error', missing, true);   // these events do not bubble
    window.addEventListener('load', () => window.removeEventListener('error', missing, true));
})();
