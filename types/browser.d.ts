// What the browser scripts use that the standard DOM types do not know. Only for the type checker
// (npm run typecheck); nothing here is loaded by the page.

/** The vendored hls.js, present once scripts/vendor/hls.min.js has been loaded. */
declare var Hls: any;

interface Window {
    JSOS_CONFIG: { os: string; chat: string; ai: string; tube: string; call: string };
    webkitAudioContext: typeof AudioContext;
}

interface Navigator {
    /** Network Information API, Chromium only. */
    connection?: { downlink: number };
    /** iOS Safari: running from the home screen. */
    standalone?: boolean;
}

/** Chromium only: the offer to install the page as an app. */
interface BeforeInstallPromptEvent extends Event {
    prompt(): void;
    userChoice: Promise<{ outcome: string }>;
}

interface WindowEventMap {
    beforeinstallprompt: BeforeInstallPromptEvent;
}
