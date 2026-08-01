// Solander Mobile runtime — injected into the Chatto SPA by prepare-dist.mjs.
//
// This script runs BEFORE the SPA's own scripts (a regular <script>, not an
// ES module, so it executes before SvelteKit's deferred module scripts).
//
// Build: esbuild bundles this TS source into solander-mobile-runtime.js
// (IIFE format) which prepare-dist.mjs inlines into the SPA's index.html.
//
// Unlike desktop (Tauri), Capacitor's CapacitorHttp plugin (enabled in
// capacitor.config.ts) ALREADY patches window.fetch / XMLHttpRequest to use
// native HTTP. This runtime therefore only layers URL rewriting on top:
//
//   1. Sets up the __SOLANDER_MOBILE__ global (serverUrl getter, mobile flag,
//      runtimeReady / runtimeError sentinels)
//   2. Stubs service worker registration (dead under capacitor:// / https://localhost)
//   3. Overrides fetch() to rewrite capacitor://localhost + https://localhost
//      API calls and relative paths to the configured server URL; external
//      https:// URLs pass through (CapacitorHttp bypasses CORS natively)
//   4. Overrides WebSocket to rewrite realtime URLs to wss://server
//   5. Bridges navigator.setAppBadge/clearAppBadge to the native badge plugin
//   6. Marks the runtime ready
//
// OAuth navigation interception is NOT here — it is added in U4 via
// Location.prototype/assign/replace/window.open overrides (same pattern as
// desktop), routing the SPA's external window.location.href redirect through
// @capawesome/capacitor-oauth.

interface SolanderMobileGlobal {
	readonly mobile: boolean;
	readonly serverUrl: string | null;
	runtimeReady: boolean;
	runtimeError: string | null;
}

declare global {
	var __SOLANDER_MOBILE__: SolanderMobileGlobal;
}

(() => {
	const TAG = "[solander-mobile]";

	// --- 0. Error guard ---
	// Expose a sentinel so the boot guard / SPA can detect a healthy runtime.
	const serverUrlKey = "solander-server-url";
	globalThis.__SOLANDER_MOBILE__ = {
		get serverUrl(): string | null {
			// Lazy synchronous read of the localStorage mirror populated by the
			// boot guard (U3). No async init — the runtime runs before any
			// plugin import can resolve.
			return localStorage.getItem(serverUrlKey);
		},
		mobile: true,
		runtimeReady: false,
		runtimeError: null,
	} as SolanderMobileGlobal;

	// --- Helpers ---

	function getServerUrl(): string {
		const url = localStorage.getItem(serverUrlKey) || "";
		return url.replace(/\/+$/, "");
	}

	// Capacitor webview origins: iOS = capacitor://localhost, Android = https://localhost
	function isCapacitorOrigin(url: string): boolean {
		if (!url) return false;
		return (
			url.indexOf("capacitor://localhost") === 0 ||
			url.indexOf("https://localhost") === 0
		);
	}

	function isSpaAsset(url: string): boolean {
		return (
			url.indexOf("capacitor://localhost/_app/") === 0 ||
			url.indexOf("https://localhost/_app/") === 0 ||
			isRelativeSpaAsset(url)
		);
	}

	// Relative SPA assets are served by Capacitor's asset protocol and must
	// NOT be rewritten to the server.
	function isRelativeSpaAsset(url: string): boolean {
		return (
			url.indexOf("/_app/") === 0 ||
			url.indexOf("/@vite/") === 0 ||
			url.indexOf("/node_modules/") === 0
		);
	}

	function isRelativePath(url: string): boolean {
		return (
			typeof url === "string" &&
			url.length > 0 &&
			url.charAt(0) === "/" &&
			url.charAt(1) !== "/" // exclude protocol-relative URLs (//host/...)
		);
	}

	function isExternalUrl(url: string): boolean {
		if (!url) return false;
		return url.indexOf("http://") === 0 || url.indexOf("https://") === 0;
	}

	function rewriteOriginUrl(url: string): string {
		const serverUrl = getServerUrl();
		if (!serverUrl) return url;
		let path = url;
		if (path.indexOf("capacitor://localhost") === 0) {
			path = path.substring("capacitor://localhost".length);
		} else if (path.indexOf("https://localhost") === 0) {
			path = path.substring("https://localhost".length);
		}
		return serverUrl + path;
	}

	function toWsUrl(httpUrl: string): string {
		if (httpUrl.indexOf("https://") === 0) {
			return "wss://" + httpUrl.substring(8);
		}
		if (httpUrl.indexOf("http://") === 0) {
			return "ws://" + httpUrl.substring(7);
		}
		return httpUrl;
	}

	function urlFromInput(input: RequestInfo | URL): string {
		if (typeof input === "string") return input;
		if (typeof URL !== "undefined" && input instanceof URL) return input.href;
		if (input && typeof (input as Request).url === "string") {
			return (input as Request).url;
		}
		return String(input);
	}

	// --- 1. Service worker stub ---
	// Service workers cannot run under capacitor:// (iOS) or https://localhost
	// (Android); the browser throws on register(). Replace register() so the
	// SPA's PWA bootstrap fails silently. Ensure navigator.serviceWorker
	// exists even in minimal webviews so the SPA's isSupported() checks pass.
	try {
		if (!navigator.serviceWorker) {
			(navigator as unknown as Record<string, unknown>).serviceWorker = {};
		}
		navigator.serviceWorker.register = (() =>
			Promise.resolve({
				scope: "/",
				update: () => Promise.resolve(),
				unregister: () => Promise.resolve(true),
			})) as unknown as typeof navigator.serviceWorker.register;
	} catch (e) {
		console.warn(TAG, "failed to stub service worker:", e);
	}

	// --- 2. Fetch URL-rewrite layer ---
	// window.fetch is ALREADY the CapacitorHttp-patched fetch (native HTTP,
	// CORS bypassed). We capture it and layer URL rewriting on top:
	//   capacitor://localhost/... + https://localhost/... → server (API calls)
	//   relative paths (/auth/login, /api/connect/...) → server
	//   external https:// → passthrough (CapacitorHttp handles CORS natively)
	//   SPA assets (/_app/, /@vite/, /node_modules/) → local passthrough
	const origFetch = window.fetch.bind(window);
	window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
		const url = urlFromInput(input);

		if (isCapacitorOrigin(url) && !isSpaAsset(url)) {
			return origFetch(rewriteOriginUrl(url), init);
		}
		if (isRelativePath(url) && !isRelativeSpaAsset(url)) {
			return origFetch(getServerUrl() + url, init);
		}
		if (isExternalUrl(url)) {
			// Passthrough — CapacitorHttp bypasses CORS natively.
			return origFetch(input, init);
		}
		// Local passthrough: capacitor://localhost/_app/... assets, blob:,
		// protocol-relative URLs — served by the webview / asset protocol.
		return origFetch(input, init);
	};

	// --- 3. WebSocket override ---
	const OrigWebSocket = window.WebSocket;
	function SolanderWebSocket(url: string | URL, protocols?: string | string[]) {
		const urlStr = typeof url === "string" ? url : url.toString();
		if (isCapacitorOrigin(urlStr)) {
			const wsServerUrl = toWsUrl(getServerUrl());
			let path = urlStr;
			if (path.indexOf("capacitor://localhost") === 0) {
				path = path.substring("capacitor://localhost".length);
			} else if (path.indexOf("https://localhost") === 0) {
				path = path.substring("https://localhost".length);
			}
			return new OrigWebSocket(wsServerUrl + path, protocols);
		}
		return new OrigWebSocket(url, protocols);
	}
	SolanderWebSocket.prototype = OrigWebSocket.prototype;
	// Ready-state constants are fixed by the WHATWG spec; fall back to the
	// original constructor's values when present (e.g. real browsers),
	// otherwise use the spec values (some minimal webviews/mocks omit them).
	SolanderWebSocket.CONNECTING = OrigWebSocket.CONNECTING ?? 0;
	SolanderWebSocket.OPEN = OrigWebSocket.OPEN ?? 1;
	SolanderWebSocket.CLOSING = OrigWebSocket.CLOSING ?? 2;
	SolanderWebSocket.CLOSED = OrigWebSocket.CLOSED ?? 3;
	window.WebSocket = SolanderWebSocket as unknown as typeof WebSocket;

	// --- 4. Badge bridge → native badge plugin ---
	// Chatto's NotificationSync component calls navigator.setAppBadge(count)
	// and navigator.clearAppBadge(). Under the Capacitor origin the Badging
	// API is unavailable, so we bridge it to the native badge plugin
	// (@capacitor/badge — official — or @capawesome/capacitor-badge; both
	// register under Capacitor.Plugins.Badge). Chatto's own isSupported()
	// check ('setAppBadge' in navigator) then passes and its badge logic
	// drives the native badge directly.
	function getBadgePlugin(): { setBadge: (o: { count?: number }) => Promise<void>; clearBadge: () => Promise<void> } | null {
		const c = (globalThis as Record<string, unknown>).Capacitor as
			| { Plugins?: Record<string, unknown> }
			| undefined;
		return (c?.Plugins?.Badge as {
			setBadge: (o: { count?: number }) => Promise<void>;
			clearBadge: () => Promise<void>;
		}) ?? null;
	}

	function setupBadgeBridge() {
		try {
			Object.defineProperty(navigator, "setAppBadge", {
				value: (count?: number) => {
					const badge = getBadgePlugin();
					if (!badge || typeof badge.setBadge !== "function") {
						console.warn(TAG, "setAppBadge: badge plugin unavailable");
						return Promise.resolve();
					}
					return badge.setBadge({ count });
				},
				writable: false,
				configurable: true,
			});
			Object.defineProperty(navigator, "clearAppBadge", {
				value: () => {
					const badge = getBadgePlugin();
					if (!badge || typeof badge.clearBadge !== "function") {
						console.warn(TAG, "clearAppBadge: badge plugin unavailable");
						return Promise.resolve();
					}
					return badge.clearBadge();
				},
				writable: false,
				configurable: true,
			});
		} catch (e) {
			console.warn(TAG, "failed to install badge bridge:", e);
		}
	}

	// --- 5. Mark runtime ready ---
	setupBadgeBridge();
	globalThis.__SOLANDER_MOBILE__.runtimeReady = true;
})();

export {};