// Local structural stand-in for the CapacitorConfig type — @capacitor/cli is
// not installed offline. Swap back to `import type { CapacitorConfig } from
// "@capacitor/cli"` once the CLI is installed (see src/types/capacitor-config.ts).
import type { CapacitorConfig } from "./src/types/capacitor-config";

const config: CapacitorConfig = {
	appId: "app.solander.mobile",
	appName: "Solander",
	webDir: "dist",
	plugins: {
		// Globally patch window.fetch / XMLHttpRequest to use native HTTP,
		// bypassing CORS on iOS/Android. The mobile runtime layers a
		// URL-rewriting override on top (see src/shell/solander-mobile-runtime.ts).
		CapacitorHttp: {
			enabled: true,
		},
		// Resize the WebView when the keyboard shows so inputs (login,
		// server URL, settings) stay visible instead of being covered.
		// The plugin's 'native'/'body' resize modes fight this SPA's
		// position:fixed + 100vh layout and re-run on every keystroke
		// (keyboard flicker). We use 'none' and handle the inset in the
		// injected runtime (setupKeyboardInset) — set once on show, reset
		// once on hide, plus scroll the focused input into view.
		Keyboard: {
			resize: "none",
		},
		// Future WebRTC: CSP `media-src 'self' blob: mediastream:` allowance is
		// intentionally NOT injected into the SPA's index.html in v1 — merging
		// into SvelteKit's existing CSP meta is deferred to the LiveKit follow-up
		// (a botched merge would break the app). Same for iOS usage descriptions
		// and Android CAMERA/RECORD_AUDIO permissions: no v1 code path exercises
		// them, and unused permission declarations invite store-review friction.
		CapacitorWebView: {
			scrollEnabled: true,
		},
	},
};

export default config;
