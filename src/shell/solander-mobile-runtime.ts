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
//   6. Installs the U11 push bridge (registerForPush on sign-in / token refresh)
//   7. Marks the runtime ready
//
// OAuth navigation interception is NOT here — it is added in U4 via
// Location.prototype/assign/replace/window.open overrides (same pattern as
// desktop), routing the SPA's external window.location.href redirect through
// @capawesome/capacitor-oauth.
import { registerPushBridge } from "../lib/push";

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
	// SvelteKit's client also calls addEventListener/removeEventListener and
	// getRegistration on navigator.serviceWorker — without those no-ops the
	// SPA boot throws "addEventListener is not a function" (black screen).
	try {
		if (!navigator.serviceWorker) {
			(navigator as unknown as Record<string, unknown>).serviceWorker = {};
		}
		const swStub = navigator.serviceWorker as unknown as Record<
			string,
			unknown
		>;
		swStub.register = (() =>
			Promise.resolve({
				scope: "/",
				update: () => Promise.resolve(),
				unregister: () => Promise.resolve(true),
			})) as unknown as typeof navigator.serviceWorker.register;
		swStub.addEventListener =
			(() => {}) as unknown as typeof EventTarget.prototype.addEventListener;
		swStub.removeEventListener =
			(() => {}) as unknown as typeof EventTarget.prototype.removeEventListener;
		swStub.getRegistration = (() =>
			Promise.resolve(
				undefined,
			)) as unknown as typeof navigator.serviceWorker.getRegistration;
		swStub.getRegistrations = (() =>
			Promise.resolve(
				[],
			)) as unknown as typeof navigator.serviceWorker.getRegistrations;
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

		let target: RequestInfo | URL;
		if (isCapacitorOrigin(url) && !isSpaAsset(url)) {
			target = rewriteOriginUrl(url);
		} else if (isRelativePath(url) && !isRelativeSpaAsset(url)) {
			target = getServerUrl() + url;
		} else {
			// External https passthrough (CapacitorHttp bypasses CORS natively)
			// and local passthrough (SPA assets, blob:, protocol-relative URLs).
			target = input;
		}

		// OAuth token exchange (U4): rewrite the redirect_uri in the request
		// body to match the authorize request, so the server's validation (if
		// any) sees the same callback the native session used.
		const method = (init?.method ?? "GET").toUpperCase();
		if (
			/\/oauth\/token/.test(String(target)) &&
			(method === "POST" || method === "PUT") &&
			typeof init?.body === "string"
		) {
			const rewritten = rewriteRedirectUriInBody(init.body);
			if (rewritten !== init.body) {
				init = { ...init, body: rewritten };
			}
		}

		const result = isConnectRpc(String(target))
			? nativeConnectFetch(String(target), init)
			: origFetch(target, init);

		// Token-capture seam (U4): persist the bearer token from a successful
		// /oauth/token exchange OR a direct /auth/login (the working login
		// path on chat.chatto.run — no OAuth redirect) into SecureStorage for
		// U11's push registration.
		if (
			(/\/oauth\/token/.test(String(target)) ||
				/\/auth\/login/.test(String(target))) &&
			method === "POST"
		) {
			captureBearerToken(result);
		}

		return result;
	};

	// --- 2b. Binary-safe Connect RPC transport ---
	// Capacitor's CapacitorHttp patched fetch calls the native plugin WITHOUT
	// a responseType, so the native layer defaults to 'text' and does
	// String(data:encoding:.utf8) on the body — which returns NIL for binary
	// protobuf payloads, silently dropping the response (GetViewer,
	// GetRuntimeConfig, ListRooms...). The SPA's gRPC-connect client then gets
	// an empty body and loadCurrentUser fails, bouncing the app back to
	// /login even after a successful login POST.
	//
	// Fix: for /api/connect/ RPCs, call the native plugin directly with
	// responseType:'arraybuffer' (the native side base64-encodes the body,
	// which survives the bridge) and rebuild a real Response from the bytes.
	function isConnectRpc(url: string): boolean {
		return /\/api\/connect\//.test(url);
	}

	function bytesToBase64(bytes: Uint8Array): string {
		let bin = "";
		for (let i = 0; i < bytes.length; i++)
			bin += String.fromCharCode(bytes[i] ?? 0);
		return btoa(bin);
	}

	function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
		const bin = atob(b64);
		const bytes = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
		return bytes;
	}

	function nativeConnectFetch(
		target: string,
		init: RequestInit | undefined,
	): Promise<Response> {
		const capacitor = (globalThis as Record<string, unknown>).Capacitor as
			| {
					nativePromise?: (
						plugin: string,
						method: string,
						opts: Record<string, unknown>,
					) => Promise<
						| {
								status: number;
								headers: Record<string, string>;
								url?: string;
								data?: unknown;
						  }
						| undefined
					>;
			  }
			| undefined;
		if (!capacitor?.nativePromise) {
			// Web/test fallback: the patched fetch is fine there.
			return origFetch(target, init) as Promise<Response>;
		}

		// Mirror the native-bridge request-body conversion, but keep binary
		// bodies binary (base64 + dataType 'file' → native base64-decodes).
		const headersObj: Record<string, string> = {};
		try {
			const h = new Headers(init?.headers);
			h.forEach((v, k) => {
				headersObj[k] = v;
			});
		} catch {
			/* ignore */
		}
		const contentType =
			headersObj["content-type"] ?? headersObj["Content-Type"] ?? "";

		let data: unknown;
		let dataType = "text";
		const body = init?.body;
		if (typeof body === "string") {
			data = body;
			dataType = contentType.includes("application/json") ? "json" : "text";
		} else if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
			const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
			if (contentType.includes("application/json")) {
				// JSON-encoded Connect bodies are UTF-8 text. On Android,
				// CapacitorHttp.setRequestBody checks the Content-Type BEFORE
				// the dataType and writes the body verbatim for
				// application/json (its 'file' branch only runs for non-JSON
				// content types), so a base64 payload would be sent literally
				// and rejected ("invalid value e30="). Decode to a plain
				// string and let the native layer write the raw JSON.
				data = new TextDecoder().decode(bytes);
				dataType = "json";
			} else {
				data = bytesToBase64(bytes);
				dataType = "file";
			}
		} else if (body != null && typeof body === "object") {
			data = JSON.stringify(body);
			dataType = contentType.includes("application/json") ? "json" : "text";
		} else {
			data = undefined;
		}

		const method = (init?.method ?? "GET").toUpperCase();
		return (async () => {
			const native = await capacitor.nativePromise!(
				"CapacitorHttp",
				"request",
				{
					url: target,
					method,
					data,
					dataType,
					headers: headersObj,
					responseType: "arraybuffer",
				},
			);
			const status = native?.status ?? 0;
			const headers = native?.headers ?? {};
			let bodyBytes: BodyInit | null = null;
			if (status !== 204 && native?.data != null) {
				if (typeof native.data === "string" && native.data.length > 0) {
					// arraybuffer responses: native side base64-encodes the body
					bodyBytes = base64ToBytes(native.data) as unknown as BodyInit;
				} else if (typeof native.data === "object") {
					// Android's HttpRequestHandler.readData parses
					// application/json responses into a JS object BEFORE the
					// responseType switch (backward-compat branch), so the
					// bytes arrive as parsed JSON rather than base64. The
					// JSON-encoded Connect client expects the JSON text back,
					// so re-serialize.
					bodyBytes = JSON.stringify(native.data) as unknown as BodyInit;
				}
			}
			const response = new Response(bodyBytes, {
				status: status || 200,
				headers,
			});
			Object.defineProperty(response, "url", {
				value: native?.url ?? target,
			});
			return response;
		})();
	}

	// --- 3. OAuth navigation interception (U4) ---
	// Chatto's startServerOAuthFlow sets window.location.href to the server's
	// external /oauth/authorize URL. We intercept the navigation, rewrite the
	// redirect_uri to the native callback scheme, and hand the flow to the
	// OAuth bridge (src/lib/oauth.ts, registered as __SOLANDER_OAUTH_BRIDGE__)
	// which opens the native session (ASWebAuthenticationSession / Custom
	// Tabs) or the system browser + deep-link fallback.
	const MOBILE_REDIRECT_URI = "solander://callback";

	function getOAuthBridge(): {
		startOAuthFlow?: (url: string) => Promise<unknown>;
	} | null {
		const bridge = (globalThis as Record<string, unknown>)
			.__SOLANDER_OAUTH_BRIDGE__;
		return (
			(bridge as { startOAuthFlow?: (url: string) => Promise<unknown> }) ?? null
		);
	}

	// Rewrite the redirect_uri parameter in an OAuth authorize URL so the
	// native session can redirect back to the app.
	function rewriteAuthorizeUrl(url: string): string {
		try {
			const parsed = new URL(url);
			if (parsed.searchParams.has("redirect_uri")) {
				parsed.searchParams.set("redirect_uri", MOBILE_REDIRECT_URI);
				return parsed.toString();
			}
		} catch {
			// Not parseable — return as-is.
		}
		return url;
	}

	// Rewrite redirect_uri values inside form-urlencoded or JSON request
	// bodies (the /oauth/token exchange) so they match the authorize request.
	function rewriteRedirectUriInBody(body: string): string {
		let out = body;
		// form-urlencoded: redirect_uri=https%3A%2F%2Flocalhost%2Fservers%2Fcallback
		out = out.replace(
			/(redirect_uri=)([^&]*)/g,
			(_m, prefix: string, value: string) => {
				const decoded = decodeURIComponent(value);
				if (isWebviewCallback(decoded)) {
					return prefix + encodeURIComponent(MOBILE_REDIRECT_URI);
				}
				return _m;
			},
		);
		// JSON: "redirect_uri":"https://localhost/servers/callback"
		out = out.replace(
			/"redirect_uri"\s*:\s*"([^"]*)"/g,
			(_m, value: string) => {
				if (isWebviewCallback(value)) {
					return '"redirect_uri":"' + MOBILE_REDIRECT_URI + '"';
				}
				return _m;
			},
		);
		return out;
	}

	function isWebviewCallback(url: string): boolean {
		return (
			url.indexOf("capacitor://localhost") === 0 ||
			url.indexOf("https://localhost") === 0 ||
			url.indexOf("/servers/callback") !== -1
		);
	}

	// Token-capture seam (U4): persist the bearer token from a successful
	// /oauth/token exchange OR a direct /auth/login POST (the working login
	// path on chat.chatto.run — no OAuth redirect) into SecureStorage for
	// U11's push registration.
	// The SPA's callback route runs the token exchange unchanged; we observe
	// the response and store the credential the SPA never exposes to us.
	function captureBearerToken(result: Promise<Response>) {
		result
			.then((response) => {
				const clone = response.clone();
				return clone
					.json()
					.then(
						(json: {
							access_token?: unknown;
							token?: unknown;
						}) => {
							// /oauth/token responses carry access_token; /auth/login
							// responses carry token. Accept either.
							const token =
								(typeof json?.access_token === "string" &&
									json.access_token) ||
								(typeof json?.token === "string" && json.token);
							if (typeof token === "string" && token) {
								const capacitor = (globalThis as Record<string, unknown>)
									.Capacitor as {
									Plugins?: Record<string, unknown>;
								} | undefined;
								type StorageLike = {
									set(key: string, value: string): Promise<unknown>;
								};
								const storage = capacitor?.Plugins?.SecureStorage as
									| StorageLike
									| undefined;
								if (storage && typeof storage.set === "function") {
									storage
										.set("solander-bearer-token", token)
										.then(() => {
											// Sign-in signal / token-refresh signal (U11):
											// re-register the proxy credential.
											const bridge = (globalThis as Record<string, unknown>)
												.__SOLANDER_PUSH_BRIDGE__ as
												| { onBearerToken?: (t: string) => void }
												| undefined;
											bridge?.onBearerToken?.(token);
										})
										.catch((e) =>
											console.warn(TAG, "token store failed:", e),
										);
								} else {
									console.warn(
										TAG,
										"SecureStorage unavailable — bearer token not persisted",
									);
								}
							}
						},
					)
					.catch(() => {
						// Non-JSON response — nothing to capture.
					});
			})
			.catch(() => {
				// Exchange failed — nothing to capture.
			});
	}

	function openOAuthFlow(url: string) {
		// Webview-origin navigations (capacitor://localhost / https://localhost)
		// are internal SPA routing, not external OAuth redirects.
		if (isCapacitorOrigin(url)) return;
		// Only intercept the Chatto authorize endpoint — other external
		// navigations (help links, external content) must pass through
		// unchanged (review fix: blanket interception broke those flows).
		if (!/\/oauth\/authorize(\?|$)/.test(url)) {
			return false;
		}
		const bridge = getOAuthBridge();
		if (bridge && typeof bridge.startOAuthFlow === "function") {
			bridge.startOAuthFlow(rewriteAuthorizeUrl(url)).catch((e) => {
				console.warn(TAG, "oauth flow error:", e);
			});
			return true;
		}
		console.warn(
			TAG,
			"no OAuth bridge registered — external navigation blocked",
			url,
		);
		return true;
	}

	// Intercept window.location.href assignments to external URLs.
	const locDescriptor = Object.getOwnPropertyDescriptor(
		window.Location?.prototype ?? {},
		"href",
	);
	if (locDescriptor?.set) {
		const origGet = locDescriptor.get?.bind(window.Location.prototype);
		const origSet = locDescriptor.set.bind(window.Location.prototype);
		Object.defineProperty(window.Location.prototype, "href", {
			get: function () {
				return origGet?.call(this);
			},
			set: function (value: string) {
				if (openOAuthFlow(value)) return;
				origSet.call(this, value);
			},
		});
	}

	// Also intercept location.assign() and location.replace().
	const origAssign = window.Location?.prototype.assign;
	if (typeof origAssign === "function") {
		window.Location.prototype.assign = function (url: string | URL) {
			const urlStr = typeof url === "string" ? url : url.toString();
			if (openOAuthFlow(urlStr)) return;
			return origAssign.call(this, url);
		};
	}
	const origReplace = window.Location?.prototype.replace;
	if (typeof origReplace === "function") {
		window.Location.prototype.replace = function (url: string | URL) {
			const urlStr = typeof url === "string" ? url : url.toString();
			if (openOAuthFlow(urlStr)) return;
			return origReplace.call(this, url);
		};
	}

	// Also intercept window.open() (used by some OAuth flows).
	const origWindowOpen = window.open;
	if (typeof origWindowOpen === "function") {
		window.open = function (url?: string | URL) {
			const urlStr = typeof url === "string" ? url : (url?.toString() ?? "");
			if (openOAuthFlow(urlStr)) return null;
			return origWindowOpen.apply(this, arguments as unknown as [string]);
		};
	}

	// --- 4. WebSocket override ---
	const OrigWebSocket = window.WebSocket;

	// Foreground-notification bridge (U6): route decoded realtime frames from
	// constructed WS instances to the notification bridge. The frame decoder
	// is the U6/U10 spike seam (__SOLANDER_FRAME_DECODER__); until it lands
	// the bridge is inert. Uses addEventListener so the SPA's own onmessage
	// handling is unaffected.
	function installNotificationBridge(ws: WebSocket) {
		try {
			const bridge = (globalThis as Record<string, unknown>)
				.__SOLANDER_NOTIFICATION_BRIDGE__ as
				| { handleRealtimeFrame?: (f: unknown) => void }
				| undefined;
			const decoder = (globalThis as Record<string, unknown>)
				.__SOLANDER_FRAME_DECODER__ as ((data: unknown) => unknown) | undefined;
			if (!bridge?.handleRealtimeFrame || typeof decoder !== "function") {
				return;
			}
			if (typeof ws.addEventListener !== "function") return;
			ws.addEventListener("message", (event: MessageEvent) => {
				try {
					const frame = decoder(event.data);
					if (frame) bridge.handleRealtimeFrame!(frame);
				} catch {
					// Non-decodable frame — ignore.
				}
			});
		} catch {
			// Bridge wiring must never break the socket.
		}
	}

	function SolanderWebSocket(url: string | URL, protocols?: string | string[]) {
		const urlStr = typeof url === "string" ? url : url.toString();
		let targetUrl: string | URL = url;
		if (isCapacitorOrigin(urlStr)) {
			const wsServerUrl = toWsUrl(getServerUrl());
			let path = urlStr;
			if (path.indexOf("capacitor://localhost") === 0) {
				path = path.substring("capacitor://localhost".length);
			} else if (path.indexOf("https://localhost") === 0) {
				path = path.substring("https://localhost".length);
			}
			targetUrl = wsServerUrl + path;
		} else if (isRelativePath(urlStr) && !isRelativeSpaAsset(urlStr)) {
			// Relative realtime URLs (e.g. "/api/realtime") must resolve against
			// the server, not the webview origin (review fix — symmetric with
			// the fetch layer).
			targetUrl = toWsUrl(getServerUrl()) + urlStr;
		}
		const ws = new OrigWebSocket(targetUrl, protocols);
		installNotificationBridge(ws);
		return ws;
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
	// (@capawesome/capacitor-badge — the `@capacitor/badge` package referenced in
	// earlier drafts does not exist on npm; both capawesome-style plugins register
	// under Capacitor.Plugins.Badge)
	// register under Capacitor.Plugins.Badge). Chatto's own isSupported()
	// check ('setAppBadge' in navigator) then passes and its badge logic
	// drives the native badge directly.
	function getBadgePlugin(): {
		setBadge: (o: { count?: number }) => Promise<void>;
		clearBadge: () => Promise<void>;
	} | null {
		const c = (globalThis as Record<string, unknown>).Capacitor as
			| { Plugins?: Record<string, unknown> }
			| undefined;
		return (
			(c?.Plugins?.Badge as {
				setBadge: (o: { count?: number }) => Promise<void>;
				clearBadge: () => Promise<void>;
			}) ?? null
		);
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

	// --- 5b. Keyboard input normalization ---
	// The Chatto SPA's login/register fields (type="email", type="text") set no
	// autocapitalize attribute, so iOS applies its default sentence
	// capitalization — the first character of an email address gets uppercased
	// ("John@…"), which breaks logins on servers that compare identifiers
	// case-sensitively. We don't own the SPA, so normalize at the DOM layer:
	// force autocapitalize=off (plus autocorrect/spellcheck off) on text-like
	// inputs, both for ones already in the DOM and any rendered later by
	// SvelteKit (focusin delegation covers dynamically created inputs).
	function normalizeInputCase() {
		try {
			const doc = (globalThis as Record<string, unknown>).document as
				| Document
				| undefined;
			if (!doc) return;
			const TEXT_LIKE = new Set([
				"text",
				"email",
				"tel",
				"url",
				"search",
				"" /* untyped inputs default to text */,
			]);
			const normalize = (input: HTMLInputElement) => {
				const type = (input.getAttribute("type") ?? "text").toLowerCase();
				if (TEXT_LIKE.has(type)) {
					input.setAttribute("autocapitalize", "none");
					input.setAttribute("autocorrect", "off");
					input.setAttribute("spellcheck", "false");
				}
			};
			doc
				.querySelectorAll("input")
				.forEach((input) => normalize(input as HTMLInputElement));
			doc.addEventListener(
				"focusin",
				(e) => {
					const target = (e as FocusEvent).target;
					if (target instanceof HTMLInputElement) {
						normalize(target);
					}
				},
				true,
			);
		} catch (e) {
			console.warn(TAG, "failed to install input normalization:", e);
		}
	}

	// --- 5b. Scroll-fade suppression ---
	// The Chatto SPA decorates scrollable message lists with "more content"
	// fade bars (Tailwind bg-gradient-to-b/t / bg-linear-to-b/t …
	// to-transparent overlays pinned to the container edges — Tailwind v4
	// renamed the utility family from bg-gradient-to-* to bg-linear-to-*,
	// and both spellings appear in the SPA bundle). On desktop they render
	// as a smooth fade; in WKWebView (iOS 26/27) Tailwind v4's oklab
	// gradient interpolation renders them as solid translucent grey bars
	// that hang at the top/bottom of the screen. We don't own the SPA, so
	// hide them with a scoped CSS rule — they are pointer-events-none
	// aria-hidden decorations, so hiding is purely cosmetic and cannot
	// break interaction.
	function suppressScrollFades() {
		try {
			const doc = (globalThis as Record<string, unknown>).document as
				| Document
				| undefined;
			if (!doc) return;
			const style = doc.createElement("style");
			style.setAttribute("data-solander", "scroll-fade-suppression");
			// Target only the SPA's scroll-fade hints: pointer-events-none,
			// absolutely positioned, inset-x/inset-y edge pins with a
			// to-transparent gradient. The message-list top/bottom bars are
			// h-5/h-8 bg-gradient-to-b/t / bg-linear-to-b/t
			// from-surface-100/from-background; the sidebar's left/right
			// bars are w-8 bg-gradient-to-r/l. We deliberately exclude
			// bg-gradient-to-br (avatar chips, buttons) and any non-edge
			// usage by requiring the edge pin classes.
			style.textContent =
				".pointer-events-none.absolute.inset-x-0[" +
				"class*='bg-gradient-to-b']" +
				"[class*='to-transparent']," +
				".pointer-events-none.absolute.inset-x-0[" +
				"class*='bg-gradient-to-t']" +
				"[class*='to-transparent']," +
				".pointer-events-none.absolute.inset-x-0[" +
				"class*='bg-linear-to-b']" +
				"[class*='to-transparent']," +
				".pointer-events-none.absolute.inset-x-0[" +
				"class*='bg-linear-to-t']" +
				"[class*='to-transparent']," +
				".pointer-events-none.absolute.inset-y-0[" +
				"class*='bg-gradient-to-r']" +
				"[class*='to-transparent']," +
				".pointer-events-none.absolute.inset-y-0[" +
				"class*='bg-gradient-to-l']" +
				"[class*='to-transparent']," +
				".pointer-events-none.absolute.inset-y-0[" +
				"class*='bg-linear-to-r']" +
				"[class*='to-transparent']," +
				".pointer-events-none.absolute.inset-y-0[" +
				"class*='bg-linear-to-l']" +
				"[class*='to-transparent']" +
				"{display:none !important}";
			(doc.head || doc.documentElement).appendChild(style);
		} catch (e) {
			console.warn(TAG, "failed to install scroll-fade suppression:", e);
		}
	}

	// --- 5b. Keyboard inset handling ---
	// The SPA is a fixed-viewport app (position:fixed body, 100vh layouts),
	// so native/body keyboard resizing both misbehave. Instead we listen for
	// the Keyboard plugin's show/hide events (they fire once per keyboard
	// session — NOT per keystroke, unlike the plugin's resize JS which
	// causes flicker) and:
	//   1. set --keyboard-height so any app CSS can react
	//   2. pad the body so fixed-position content lifts above the keyboard
	//   3. scroll the focused input into view
	function setupKeyboardInset() {
		try {
			const capacitor = (globalThis as Record<string, unknown>).Capacitor as
				| { Plugins?: Record<string, unknown> }
				| undefined;
			const kb = capacitor?.Plugins?.Keyboard as
				| {
						addListener?: (
							event: string,
							cb: (info: { keyboardHeight?: number }) => void,
						) => Promise<unknown>;
				  }
				| undefined;
			if (!kb || typeof kb.addListener !== "function") {
				console.warn(TAG, "keyboard plugin unavailable — inset handling off");
				return;
			}
			const doc = (globalThis as Record<string, unknown>).document as
				| Document
				| undefined;
			if (!doc) return;
			const apply = (height: number) => {
				const root = doc.documentElement;
				root.style.setProperty("--keyboard-height", `${height}px`);
				doc.body.style.paddingBottom = height > 0 ? `${height}px` : "";
				const active = doc.activeElement;
				if (height > 0 && active && "scrollIntoView" in active) {
					// Delay until the keyboard frame settles; center keeps the
					// field clear of both the keyboard and the top chrome.
					setTimeout(() => {
						try {
							(active as HTMLElement).scrollIntoView({
								block: "center",
								behavior: "auto",
							});
						} catch {
							/* ignore scroll quirks */
						}
					}, 100);
				}
			};
			kb.addListener("keyboardWillShow", (info) =>
				apply(info?.keyboardHeight ?? 0),
			);
			kb.addListener("keyboardWillHide", () => apply(0));
		} catch (e) {
			console.warn(TAG, "failed to install keyboard inset handler:", e);
		}
	}

	// --- 5. Push bridge (U11) ---
	// The SPA persists its server registry (token + userId) in localStorage
	// under "chatto:instances" (origin-keyed). Resolve the signed-in user
	// from it so registerForPush can POST { userID, serverURL,
	// chattoBearerToken, deviceToken } to the proxy. Returns null when not
	// signed in — registerForPush no-ops until onBearerToken fires.
	function getPushUser(): Promise<{ userID: string; serverURL: string } | null> {
		try {
			// The Chatto server URL comes from the boot-guard's mirror (the
			// real server, not the SPA origin). The user id comes from the
			// SPA's own server registry.
			const serverURL = getServerUrl();
			if (!serverURL) return Promise.resolve(null);
			const raw = localStorage.getItem("chatto:instances");
			if (!raw) return Promise.resolve(null);
			const instances: Array<{
				url?: string;
				token?: string | null;
				userId?: string | number | null;
			}> = JSON.parse(raw);
			if (!Array.isArray(instances)) return Promise.resolve(null);
			// The origin entry (capacitor://localhost / https://localhost)
			// holds the current session; match it by URL first.
			const origin =
				(globalThis as Record<string, unknown>).location as
					| { origin?: string }
					| undefined;
			const originUrl = origin?.origin;
			const session =
				instances.find((s) => s.url === originUrl && s.userId != null) ??
				instances.find((s) => s.userId != null);
			const userID = session?.userId;
			if (userID == null) return Promise.resolve(null);
			return Promise.resolve({ userID: String(userID), serverURL });
		} catch {
			return Promise.resolve(null);
		}
	}

	// --- 5. Mark runtime ready ---
	setupBadgeBridge();
	normalizeInputCase();
	suppressScrollFades();
	setupKeyboardInset();
	// Install the push bridge: registerForPush fires on sign-in / token
	// refresh (the capture seam calls onBearerToken). getUser resolves the
	// signed-in identity from the SPA's own registry.
	registerPushBridge(getPushUser);
	globalThis.__SOLANDER_MOBILE__.runtimeReady = true;
})();
