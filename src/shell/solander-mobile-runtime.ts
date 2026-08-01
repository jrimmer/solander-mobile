/**
 * Solander Mobile runtime — placeholder IIFE (U1 scaffold).
 *
 * The full runtime lands in U2: fetch URL-rewrite layer, WebSocket override,
 * service-worker stub, badge bridge, runtime-ready sentinel.
 * Keep this file as a buildable placeholder until U2 replaces it.
 */
(() => {
	// Minimal shape the boot guard and SPA can probe in early dev builds.
	(globalThis as unknown as Record<string, unknown>).__SOLANDER_MOBILE__ = {
		mobile: true,
		serverUrl: null,
		runtimeReady: true,
		runtimeError: null,
	};
})();