// Local structural stand-in for the CapacitorConfig type — @capacitor/cli is
// not installed offline. Swap back to `import type { CapacitorConfig } from
// "@capacitor/cli"` once the CLI is installed (see src/types/capacitor-config.ts).
import type { CapacitorConfig } from "./src/types/capacitor-config";

const config: CapacitorConfig = {
	appId: "com.solander.mobile",
	appName: "Solander",
	webDir: "dist",
	plugins: {
		// Globally patch window.fetch / XMLHttpRequest to use native HTTP,
		// bypassing CORS on iOS/Android. The mobile runtime layers a
		// URL-rewriting override on top (see src/shell/solander-mobile-runtime.ts).
		CapacitorHttp: {
			enabled: true,
		},
		// Allow future WebRTC media streams (blob: / mediastream:) without a
		// reconfig; voice/video itself is deferred to the LiveKit follow-up.
		// iOS usage descriptions + Android CAMERA/RECORD_AUDIO permissions are
		// intentionally NOT declared in v1 — no code path exercises them.
		CapacitorWebView: {
			scrollEnabled: true,
		},
	},
};

export default config;