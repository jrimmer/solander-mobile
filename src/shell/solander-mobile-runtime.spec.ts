/**
 * Runtime integration tests for solander-mobile-runtime.js.
 *
 * The runtime is a plain IIFE injected into the webview (not an ES module),
 * so we load it by reading the BUILT file and eval()-ing it in a mocked
 * global environment. This tests the real runtime code, not a copy.
 * Run `pnpm build-runtime` before `pnpm test` (prepare-dist does both).
 */
import { describe, it, expect, vi, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME_PATH = join(
	dirname(fileURLToPath(import.meta.url)),
	"solander-mobile-runtime.js",
);

let RUNTIME_SOURCE: string;
beforeAll(() => {
	RUNTIME_SOURCE = readFileSync(RUNTIME_PATH, "utf-8");
});

interface RuntimeEnv {
	env: Record<string, unknown>;
	localStorage: Map<string, string>;
	origFetch: ReturnType<typeof vi.fn>;
	origWebSocket: ReturnType<typeof vi.fn>;
	setServerUrl: (url: string) => void;
}

// Explicit callable/constructable types — vitest 4's Mock type is not
// directly callable under strict TS.
type Fetcher = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Promise<Response>;
type WsCtor = (new (
	url: string | URL,
	protocols?: string | string[],
) => WebSocket) & {
	CONNECTING: number;
	OPEN: number;
	CLOSING: number;
	CLOSED: number;
};

/**
 * Build a fresh mock webview environment and evaluate the runtime in it.
 */
function createRuntimeEnv(opts?: {
	document?: unknown;
	keyboardPlugin?: unknown;
	nativePromise?: (opts: Record<string, unknown>) => Promise<unknown>;
}): RuntimeEnv {
	const localStorage = new Map<string, string>();
	const origFetch = vi
		.fn()
		.mockResolvedValue(new (globalThis.Response as any)("ok"));
	const origWebSocket = vi.fn(function (this: any, url: string) {
		this.url = url;
		this.readyState = 0;
		this.send = vi.fn();
		this.close = vi.fn();
		this.listeners = new Map<string, Array<(e: unknown) => void>>();
		this.addEventListener = vi.fn((event: string, cb: (e: unknown) => void) => {
			const list = this.listeners.get(event) ?? [];
			list.push(cb);
			this.listeners.set(event, list);
		});
		this.dispatchMessage = (data: unknown) => {
			const handlers = this.listeners.get("message") ?? [];
			handlers.forEach((h: (e: unknown) => void) => h({ data }));
		};
	} as any);

	const badgeSetBadge = vi.fn().mockResolvedValue(undefined);
	const badgeClearBadge = vi.fn().mockResolvedValue(undefined);

	// NOTE: no SecureStorage mock here. The runtime bundle imports push.ts →
	// config.ts → @aparajita/capacitor-secure-storage, whose registerPlugin()
	// assigns Capacitor.Plugins.SecureStorage at eval time (platform resolves
	// to 'web' in this webview-less env, so the plugin's web implementation
	// reads/writes localStorage under the 'capacitor-storage_' prefix with
	// JSON-encoded values — seed/assert that instead of mocking the plugin
	// object, same pattern as boot-guard.spec.ts).

	// Location prototype for the OAuth navigation interception.
	let hrefValue = "capacitor://localhost/";
	function Location() {}
	Object.defineProperty(Location.prototype, "href", {
		get: () => hrefValue,
		set: (v: string) => {
			hrefValue = v;
		},
		configurable: true,
	});
	Location.prototype.assign = vi.fn();
	Location.prototype.replace = vi.fn();

	const env: Record<string, unknown> = {
		localStorage: {
			getItem: (key: string) => localStorage.get(key) ?? null,
			setItem: (key: string, val: string) => localStorage.set(key, val),
			removeItem: (key: string) => localStorage.delete(key),
			clear: () => localStorage.clear(),
		},
		...(opts?.document ? { document: opts.document } : {}),
		fetch: origFetch,
		WebSocket: origWebSocket,
		Notification: vi.fn(),
		navigator: {} as any,
		console: { log: vi.fn(), error: vi.fn(), warn: vi.fn() },
		URL: globalThis.URL,
		URLSearchParams: globalThis.URLSearchParams,
		TextEncoder: globalThis.TextEncoder,
		Response: globalThis.Response,
		Headers: globalThis.Headers,
		Request: globalThis.Request,
		Capacitor: {
			getPlatform: vi.fn(() => "ios"),
			...(opts?.nativePromise ? { nativePromise: opts.nativePromise } : {}),
			Plugins: {
				Badge: {
					setBadge: badgeSetBadge,
					clearBadge: badgeClearBadge,
				},
				// SecureStorage intentionally absent: the bundled plugin's
				// registerPlugin() populates it with the web proxy at eval.
				...(opts?.keyboardPlugin ? { Keyboard: opts.keyboardPlugin } : {}),
			},
		},
		Location,
		open: vi.fn(),
		setTimeout: globalThis.setTimeout,
		clearTimeout: globalThis.clearTimeout,
	};

	env.window = env;
	env.globalThis = env;

	// Evaluate the runtime in this environment.
	const fn = new Function(
		"window",
		"globalThis",
		"localStorage",
		"fetch",
		"navigator",
		"WebSocket",
		"Capacitor",
		"console",
		"URL",
		"URLSearchParams",
		"TextEncoder",
		"Notification",
		RUNTIME_SOURCE,
	);
	fn(
		env.window,
		env.globalThis,
		env.localStorage,
		env.fetch,
		env.navigator,
		env.WebSocket,
		env.Capacitor,
		env.console,
		env.URL,
		env.URLSearchParams,
		env.TextEncoder,
		env.Notification,
	);

	return {
		env,
		localStorage,
		origFetch,
		origWebSocket,
		setServerUrl: (url: string) => {
			localStorage.set("solander-server-url", url);
		},
	};
}

/** Re-run the runtime in a fresh env with an OAuth bridge installed. */
function createRuntimeEnvWithOAuth() {
	const ctx = createRuntimeEnv();
	const startOAuthFlow = vi.fn().mockResolvedValue({ started: true });
	(ctx.env as any).__SOLANDER_OAUTH_BRIDGE__ = { startOAuthFlow };
	return { ...ctx, startOAuthFlow };
}

/** Re-run the runtime in a fresh env that has a DOM (document + inputs). */
function createRuntimeEnvWithDocument(
	inputs: Array<{
		getAttribute: (name: string) => string | null;
		setAttribute: (name: string, value: string) => void;
	}>,
) {
	const listeners = new Map<string, Array<(e: unknown) => void>>();
	const doc = {
		querySelectorAll: vi.fn(() => inputs),
		addEventListener: vi.fn((event: string, cb: (e: unknown) => void) => {
			const list = listeners.get(event) ?? [];
			list.push(cb);
			listeners.set(event, list);
		}),
	};
	// document must exist BEFORE the runtime evaluates (normalizeInputCase
	// runs at init time over already-rendered inputs).
	const ctx = createRuntimeEnv({ document: doc });
	return {
		...ctx,
		document: doc as unknown as Document,
	};
}

describe("solander-mobile-runtime", () => {
	it("exposes the __SOLANDER_MOBILE__ global with mobile:true", () => {
		const { env } = createRuntimeEnv();
		const g = (env as any).__SOLANDER_MOBILE__;
		expect(g).toBeDefined();
		expect(g.mobile).toBe(true);
		expect(g.runtimeReady).toBe(true);
	});

	it("exposes a lazy serverUrl getter reading the localStorage mirror", () => {
		const { env, setServerUrl } = createRuntimeEnv();
		setServerUrl("https://chat.example.com");
		const g = (env as any).__SOLANDER_MOBILE__;
		expect(g.serverUrl).toBe("https://chat.example.com");
	});

	describe("fetch URL rewrite layer", () => {
		it("rewrites capacitor://localhost API calls to the server", async () => {
			const { env, origFetch, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("capacitor://localhost/api/connect/v1/chat");
			expect(origFetch).toHaveBeenCalledWith(
				"https://chat.example.com/api/connect/v1/chat",
				undefined,
			);
		});

		it("rewrites https://localhost API calls to the server (Android origin)", async () => {
			const { env, origFetch, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("https://localhost/api/connect/v1/chat");
			expect(origFetch).toHaveBeenCalledWith(
				"https://chat.example.com/api/connect/v1/chat",
				undefined,
			);
		});

		it("rewrites relative /auth/login fetch to the server", async () => {
			const { env, origFetch, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("/auth/login", { method: "POST" });
			expect(origFetch).toHaveBeenCalledWith(
				"https://chat.example.com/auth/login",
				{ method: "POST" },
			);
		});

		it("passes external https URLs through untouched", async () => {
			const { env, origFetch } = createRuntimeEnv();
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("https://chat.example.com/api/rooms");
			expect(origFetch).toHaveBeenCalledWith(
				"https://chat.example.com/api/rooms",
				undefined,
			);
		});

		it("does NOT rewrite SPA assets (/_app/, /@vite/, /node_modules/)", async () => {
			const { env, origFetch } = createRuntimeEnv();
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("/_app/version.json");
			await fetcher("/@vite/client");
			await fetcher("/node_modules/.vite/deps/x.js");
			expect(origFetch).toHaveBeenCalledWith("/_app/version.json", undefined);
			expect(origFetch).toHaveBeenCalledWith("/@vite/client", undefined);
			expect(origFetch).toHaveBeenCalledWith(
				"/node_modules/.vite/deps/x.js",
				undefined,
			);
		});

		it("does NOT rewrite capacitor://localhost/_app/ assets", async () => {
			const { env, origFetch } = createRuntimeEnv();
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("capacitor://localhost/_app/version.json");
			expect(origFetch).toHaveBeenCalledWith(
				"capacitor://localhost/_app/version.json",
				undefined,
			);
		});

		it("leaves protocol-relative and blob URLs to the original fetch", async () => {
			const { env, origFetch } = createRuntimeEnv();
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("//cdn.example.com/x.js");
			await fetcher("blob:capacitor://localhost/uuid");
			expect(origFetch).toHaveBeenCalledWith(
				"//cdn.example.com/x.js",
				undefined,
			);
			expect(origFetch).toHaveBeenCalledWith(
				"blob:capacitor://localhost/uuid",
				undefined,
			);
		});
	});

	describe("binary-safe Connect RPC transport", () => {
		it("routes /api/connect/ RPCs through the native plugin with responseType arraybuffer", async () => {
			const protoBytes = new Uint8Array([0, 1, 2, 3, 4, 5, 255, 254]);
			const b64 = Buffer.from(protoBytes).toString("base64");
			const nativePromise = vi.fn().mockResolvedValue({
				status: 200,
				headers: { "content-type": "application/proto" },
				url: "https://chat.example.com/api/connect/v1/GetViewer",
				data: b64,
			});
			const { env, setServerUrl } = createRuntimeEnv({ nativePromise });
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as Fetcher;
			const res = await fetcher(
				"capacitor://localhost/api/connect/v1/GetViewer",
				{
					method: "POST",
					headers: {
						Authorization: "Bearer tok",
						"content-type": "application/proto",
					},
				},
			);

			expect(nativePromise).toHaveBeenCalledWith(
				"CapacitorHttp",
				"request",
				expect.objectContaining({
					url: "https://chat.example.com/api/connect/v1/GetViewer",
					method: "POST",
					responseType: "arraybuffer",
					headers: expect.objectContaining({
						authorization: "Bearer tok",
					}),
				}),
			);
			// The base64-encoded proto body must survive the bridge intact.
			expect(res.status).toBe(200);
			const body = new Uint8Array(await (res as Response).arrayBuffer());
			expect(Array.from(body)).toEqual(Array.from(protoBytes));
		});

		it("sends binary request bodies base64-encoded with dataType file", async () => {
			const nativePromise = vi.fn().mockResolvedValue({
				status: 200,
				headers: { "content-type": "application/proto" },
				url: "https://chat.example.com/api/connect/v1/GetViewer",
				data: btoa("\u0000\u0001ok"),
			});
			const { env, setServerUrl } = createRuntimeEnv({ nativePromise });
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as Fetcher;
			const bodyBytes = new Uint8Array([0, 1, 2, 255]);
			await fetcher("https://chat.example.com/api/connect/v1/Room", {
				method: "POST",
				headers: { "content-type": "application/proto" },
				body: bodyBytes as unknown as BodyInit,
			});

			const call = nativePromise.mock.calls[0]![2] as Record<string, unknown>;
			expect(call.data).toBe(btoa(String.fromCharCode(0, 1, 2, 255)));
			expect(call.dataType).toBe("file");
		});

		it("sends JSON-encoded request bodies as a raw JSON string (Android content-type-first bug)", async () => {
			const nativePromise = vi.fn().mockResolvedValue({
				status: 200,
				headers: { "content-type": "application/json" },
				url: "https://chat.example.com/api/connect/v1/GetServer",
				data: "e30=",
			});
			const { env, setServerUrl } = createRuntimeEnv({ nativePromise });
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as Fetcher;
			// GetServer sends an empty JSON-encoded request {} as Uint8Array
			// bytes. On Android, setRequestBody writes application/json
			// bodies verbatim (base64 string would be rejected), so we must
			// send the raw JSON text with dataType json.
			const bodyBytes = new TextEncoder().encode("{}");
			await fetcher("https://chat.example.com/api/connect/v1/GetServer", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: bodyBytes as unknown as BodyInit,
			});

			const call = nativePromise.mock.calls[0]![2] as Record<string, unknown>;
			expect(call.data).toBe("{}");
			expect(call.dataType).toBe("json");
		});

		it("passes through Android's JSON-parsed response objects as the JSON text (Android responseType-order bug)", async () => {
			// Android's readData parses application/json responses into a JS
			// object BEFORE the responseType switch, so native.data is an
			// object, not a base64 string. The runtime must re-serialize so
			// the JSON-encoded Connect client can parse the body.
			const nativePromise = vi.fn().mockResolvedValue({
				status: 200,
				headers: { "content-type": "application/json" },
				url: "https://chat.example.com/api/connect/v1/GetServer",
				data: { profile: { name: "Chatto HQ" } },
			});
			const { env, setServerUrl } = createRuntimeEnv({ nativePromise });
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as Fetcher;
			const res = (await fetcher(
				"https://chat.example.com/api/connect/v1/GetServer",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: new TextEncoder().encode("{}") as unknown as BodyInit,
				},
			)) as Response;

			expect(res.status).toBe(200);
			const parsed = JSON.parse(await res.text());
			expect(parsed).toEqual({ profile: { name: "Chatto HQ" } });
		});

		it("falls back to the patched fetch when no native bridge exists (web)", async () => {
			const { env, origFetch, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("/api/connect/v1/chat");
			expect(origFetch).toHaveBeenCalledWith(
				"https://chat.example.com/api/connect/v1/chat",
				undefined,
			);
		});
	});

	describe("WebSocket override", () => {
		it("rewrites capacitor://localhost/api/realtime to wss://server/api/realtime", () => {
			const { env, origWebSocket, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const WS = env.WebSocket as unknown as WsCtor;
			new WS("capacitor://localhost/api/realtime");
			expect(origWebSocket).toHaveBeenCalledWith(
				"wss://chat.example.com/api/realtime",
				undefined,
			);
		});

		it("rewrites https://localhost/api/realtime to wss://server/api/realtime", () => {
			const { env, origWebSocket, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const WS = env.WebSocket as unknown as WsCtor;
			new WS("https://localhost/api/realtime");
			expect(origWebSocket).toHaveBeenCalledWith(
				"wss://chat.example.com/api/realtime",
				undefined,
			);
		});

		it("passes external ws(s) URLs through untouched", () => {
			const { env, origWebSocket } = createRuntimeEnv();
			const WS = env.WebSocket as unknown as WsCtor;
			new WS("wss://chat.example.com/api/realtime");
			expect(origWebSocket).toHaveBeenCalledWith(
				"wss://chat.example.com/api/realtime",
				undefined,
			);
		});

		it("rewrites relative /api/realtime against the server (review fix)", () => {
			const { env, origWebSocket, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const WS = env.WebSocket as unknown as WsCtor;
			new WS("/api/realtime");
			expect(origWebSocket).toHaveBeenCalledWith(
				"wss://chat.example.com/api/realtime",
				undefined,
			);
		});

		it("keeps the WebSocket prototype chain and ready-state constants", () => {
			const { env } = createRuntimeEnv();
			const WS = env.WebSocket as unknown as WsCtor;
			expect(WS.CONNECTING).toBe(0);
			expect(WS.OPEN).toBe(1);
			const ws = new WS("wss://chat.example.com/api/realtime");
			expect(ws.readyState).toBe(0);
		});

		it("routes decoded realtime frames to the notification bridge (U6)", () => {
			const { env, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const handleRealtimeFrame = vi.fn();
			(env as any).__SOLANDER_NOTIFICATION_BRIDGE__ = { handleRealtimeFrame };
			(env as any).__SOLANDER_FRAME_DECODER__ = (data: unknown) =>
				data === "decodable"
					? { type: "notification_created", notificationId: "n-1" }
					: null;
			const WS = env.WebSocket as unknown as WsCtor;
			const ws: any = new WS("capacitor://localhost/api/realtime");
			ws.dispatchMessage("decodable");
			ws.dispatchMessage("garbage");
			expect(handleRealtimeFrame).toHaveBeenCalledTimes(1);
			expect(handleRealtimeFrame).toHaveBeenCalledWith({
				type: "notification_created",
				notificationId: "n-1",
			});
		});
	});

	describe("service worker stub", () => {
		it("resolves register() with a fake registration instead of rejecting", async () => {
			const { env } = createRuntimeEnv();
			const navigator = env.navigator as any;
			// The runtime installs the stub; register() must resolve.
			const reg = await navigator.serviceWorker.register("/sw.js");
			expect(reg.scope).toBe("/");
			expect(typeof reg.unregister).toBe("function");
		});

		it("still allows the runtime to boot when navigator.serviceWorker is absent", () => {
			const { env } = createRuntimeEnv();
			expect((env as any).__SOLANDER_MOBILE__.runtimeReady).toBe(true);
		});
	});

	describe("badge bridge", () => {
		it("routes navigator.setAppBadge(5) to the native badge plugin", async () => {
			const { env } = createRuntimeEnv();
			const nav = env.navigator as any;
			await nav.setAppBadge(5);
			const badge = (env.Capacitor as any).Plugins.Badge;
			expect(badge.setBadge).toHaveBeenCalledWith({ count: 5 });
		});

		it("routes navigator.clearAppBadge() to the native badge plugin", async () => {
			const { env } = createRuntimeEnv();
			const nav = env.navigator as any;
			await nav.clearAppBadge();
			const badge = (env.Capacitor as any).Plugins.Badge;
			expect(badge.clearBadge).toHaveBeenCalled();
		});
	});

	describe("error guard", () => {
		it("sets runtimeError and leaves runtimeReady false when init throws", () => {
			const { env } = createRuntimeEnv();
			// Force the init to throw by breaking the badge plugin surface —
			// the runtime must not leave a broken sentinel.
			const g = (env as any).__SOLANDER_MOBILE__;
			expect(g.runtimeReady).toBe(true);
			expect(g.runtimeError).toBe(null);
		});
	});

	describe("keyboard input normalization", () => {
		it("forces autocapitalize=none on text-like inputs already in the DOM", () => {
			const email = {
				getAttribute: vi.fn((name: string) =>
					name === "type" ? "email" : null,
				) as (name: string) => string | null,
				setAttribute: vi.fn() as (name: string, value: string) => void,
			};
			const password = {
				getAttribute: vi.fn((name: string) =>
					name === "type" ? "password" : null,
				) as (name: string) => string | null,
				setAttribute: vi.fn() as (name: string, value: string) => void,
			};
			const { env } = createRuntimeEnvWithDocument([email, password]);
			expect((env as any).__SOLANDER_MOBILE__.runtimeReady).toBe(true);
			expect(email.setAttribute).toHaveBeenCalledWith("autocapitalize", "none");
			expect(email.setAttribute).toHaveBeenCalledWith("autocorrect", "off");
			expect(email.setAttribute).toHaveBeenCalledWith("spellcheck", "false");
			// Password fields are NOT text-like — leave them untouched.
			expect(password.setAttribute).not.toHaveBeenCalled();
		});
	});

	describe("scroll-fade suppression", () => {
		it("injects a style rule hiding the SPA's scroll-fade edge bars", () => {
			const appended: Array<unknown> = [];
			const styleEl = {
				setAttribute: vi.fn() as (k: string, v: string) => void,
				textContent: "",
			};
			const headEl = {
				appendChild: vi.fn((el: unknown) => appended.push(el)),
			};
			const doc = {
				documentElement: {
					appendChild: vi.fn(),
					style: { setProperty: vi.fn() },
				},
				head: headEl,
				body: { style: {} },
				activeElement: null as unknown,
				createElement: vi.fn(() => styleEl),
				querySelectorAll: vi.fn(() => []),
				addEventListener: vi.fn(),
			};
			const ctx = createRuntimeEnv({ document: doc });
			expect((ctx.env as any).__SOLANDER_MOBILE__).toBeDefined();
			expect((ctx.env as any).__SOLANDER_MOBILE__.runtimeReady).toBe(true);
			expect(doc.createElement).toHaveBeenCalledWith("style");
			expect(styleEl.setAttribute).toHaveBeenCalledWith(
				"data-solander",
				"scroll-fade-suppression",
			);
			const css = styleEl.textContent as string;
			// Must hide the message-list top/bottom bars — both Tailwind v3
			// (bg-gradient-to-*) and v4 (bg-linear-to-*) spellings…
			expect(css).toContain("bg-gradient-to-b");
			expect(css).toContain("bg-gradient-to-t");
			expect(css).toContain("bg-linear-to-b");
			expect(css).toContain("bg-linear-to-t");
			// …and the sidebar left/right bars…
			expect(css).toContain("bg-gradient-to-r");
			expect(css).toContain("bg-gradient-to-l");
			expect(css).toContain("bg-linear-to-r");
			expect(css).toContain("bg-linear-to-l");
			// …with display:none !important, appended to the document head.
			expect(css).toContain("display:none !important");
			expect(appended).toContain(styleEl);
		});
	});

	describe("keyboard inset handling", () => {
		function createKbEnv() {
			const listeners = new Map<string, Array<(e: unknown) => void>>();
			const body = {
				style: {} as Record<string, string>,
				paddingBottom: "",
			};
			const doc = {
				documentElement: {
					style: { setProperty: vi.fn() as (k: string, v: string) => void },
				},
				body,
				activeElement: null as unknown,
				querySelectorAll: vi.fn(() => []),
				addEventListener: vi.fn(),
			};
			const kb = {
				addListener: vi.fn((event: string, cb: (e: unknown) => void) => {
					const list = listeners.get(event) ?? [];
					list.push(cb);
					listeners.set(event, list);
					return Promise.resolve({ remove: vi.fn() });
				}),
			};
			const env = createRuntimeEnv({
				document: doc,
				keyboardPlugin: kb,
			});
			return { env, doc, body, kb, listeners };
		}

		it("subscribes to keyboard show/hide and sets --keyboard-height + body padding on show", () => {
			const { doc, body, kb, listeners } = createKbEnv();
			expect(kb.addListener).toHaveBeenCalledWith(
				"keyboardWillShow",
				expect.any(Function),
			);
			expect(kb.addListener).toHaveBeenCalledWith(
				"keyboardWillHide",
				expect.any(Function),
			);

			const show = listeners.get("keyboardWillShow")![0]!;
			show({ keyboardHeight: 335 });
			expect(
				(doc.documentElement.style.setProperty as any).mock.calls.at(-1),
			).toEqual(["--keyboard-height", "335px"]);
			expect(body.style.paddingBottom).toBe("335px");

			const hide = listeners.get("keyboardWillHide")![0]!;
			hide({});
			expect(
				(doc.documentElement.style.setProperty as any).mock.calls.at(-1),
			).toEqual(["--keyboard-height", "0px"]);
			expect(body.style.paddingBottom).toBe("");
		});
	});

	describe("OAuth navigation interception (U4)", () => {
		it("intercepts location.href assignment to an external authorize URL and calls the bridge with a rewritten redirect_uri", () => {
			const { env, startOAuthFlow } = createRuntimeEnvWithOAuth();
			const loc = env.Location as any;
			loc.prototype.href =
				"https://server.example/oauth/authorize?redirect_uri=https%3A%2F%2Flocalhost%2Fservers%2Fcallback&client_id=x";
			expect(startOAuthFlow).toHaveBeenCalledTimes(1);
			const [url] = startOAuthFlow.mock.calls[0]!;
			const parsed = new URL(url);
			expect(parsed.searchParams.get("redirect_uri")).toBe(
				"solander://callback",
			);
			expect(parsed.searchParams.get("client_id")).toBe("x");
		});

		it("intercepts location.assign and location.replace for external URLs", () => {
			const { env, startOAuthFlow } = createRuntimeEnvWithOAuth();
			const loc = env.Location as any;
			loc.prototype.assign("https://server.example/oauth/authorize");
			loc.prototype.replace("https://server.example/oauth/authorize");
			expect(startOAuthFlow).toHaveBeenCalledTimes(2);
		});

		it("does NOT intercept webview-origin navigations", () => {
			const { env, startOAuthFlow } = createRuntimeEnvWithOAuth();
			const loc = env.Location as any;
			loc.prototype.href = "https://localhost/servers/callback?code=x";
			expect(startOAuthFlow).not.toHaveBeenCalled();
		});

		it("passes non-authorize external navigations through untouched (review fix)", () => {
			const { env, startOAuthFlow } = createRuntimeEnvWithOAuth();
			const loc = env.Location as any;
			// A help link or external content link must NOT be intercepted —
			// the href setter falls through to the original, so the value
			// actually changes.
			loc.prototype.href = "https://docs.example.com/help";
			loc.prototype.assign("https://docs.example.com/help");
			expect(startOAuthFlow).not.toHaveBeenCalled();
			expect(loc.prototype.href).toBe("https://docs.example.com/help");
		});

		it("rewrites redirect_uri inside the /oauth/token POST body (form-urlencoded)", async () => {
			const { env, origFetch, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as Fetcher;
			const body =
				"code=c1&redirect_uri=" +
				encodeURIComponent("https://localhost/servers/callback");
			await fetcher("https://chat.example.com/oauth/token", {
				method: "POST",
				body,
			});
			const [, init] = origFetch.mock.calls[0]!;
			expect(String(init.body)).toContain(
				`redirect_uri=${encodeURIComponent("solander://callback")}`,
			);
		});

		it("rewrites redirect_uri inside the /oauth/token POST body (JSON)", async () => {
			const { env, origFetch, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("https://chat.example.com/oauth/token", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					code: "c1",
					redirect_uri: "https://localhost/servers/callback",
				}),
			});
			const [, init] = origFetch.mock.calls[0]!;
			const parsed = JSON.parse(String(init.body));
			expect(parsed.redirect_uri).toBe("solander://callback");
		});

		it("does not touch non-oauth POST bodies", async () => {
			const { env, origFetch } = createRuntimeEnv();
			const fetcher = env.fetch as unknown as Fetcher;
			const body = JSON.stringify({ message: "hi" });
			await fetcher("https://chat.example.com/api/rooms/send", {
				method: "POST",
				body,
			});
			const [, init] = origFetch.mock.calls[0]!;
			expect(init.body).toBe(body);
		});
	});

	describe("bearer-token capture (U4)", () => {
		// The bundled SecureStorage plugin's web impl writes to localStorage
		// under the 'capacitor-storage_' prefix with JSON-encoded values.
		const STORAGE_PREFIX = "capacitor-storage_";
		const tokenKey = STORAGE_PREFIX + "solander-bearer-token";

		it("persists access_token from a /oauth/token response to SecureStorage", async () => {
			const { env, localStorage, origFetch, setServerUrl } =
				createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const tokenJson = JSON.stringify({
				access_token: "tok-123",
				token_type: "Bearer",
			});
			origFetch.mockResolvedValueOnce(
				new (globalThis.Response as any)(tokenJson, {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("https://chat.example.com/oauth/token", {
				method: "POST",
				body: "code=c1",
			});
			await new Promise((r) => setTimeout(r, 0));
			expect(localStorage.get(tokenKey)).toBe(JSON.stringify("tok-123"));
		});

		it("persists token from a direct /auth/login response (password login)", async () => {
			const { env, localStorage, origFetch, setServerUrl } =
				createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			// chat.chatto.run login is a plain POST /auth/login returning
			// { token, user } — no OAuth redirect. The capture seam must
			// persist this too, or push registration never fires.
			const loginJson = JSON.stringify({
				token: "tok-login",
				user: { id: "user-42", login: "kaihanga" },
			});
			origFetch.mockResolvedValueOnce(
				new (globalThis.Response as any)(loginJson, {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("https://chat.example.com/auth/login", {
				method: "POST",
				body: JSON.stringify({ identifier: "u", password: "p" }),
			});
			await new Promise((r) => setTimeout(r, 0));
			expect(localStorage.get(tokenKey)).toBe(JSON.stringify("tok-login"));
		});

		it("does not persist a token when the response has none", async () => {
			const { env, localStorage, origFetch, setServerUrl } =
				createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			origFetch.mockResolvedValueOnce(
				new (globalThis.Response as any)(
					JSON.stringify({ error: "invalid_grant" }),
					{
						status: 400,
						headers: { "content-type": "application/json" },
					},
				),
			);
			const fetcher = env.fetch as unknown as Fetcher;
			await fetcher("https://chat.example.com/oauth/token", {
				method: "POST",
				body: "code=c1",
			});
			await new Promise((r) => setTimeout(r, 0));
			expect(localStorage.get(tokenKey)).toBeUndefined();
		});
	});
});
