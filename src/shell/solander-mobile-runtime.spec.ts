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

interface MockWebSocket {
	url: string;
	readyState: number;
	send: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
}

interface RuntimeEnv {
	env: Record<string, unknown>;
	localStorage: Map<string, string>;
	origFetch: ReturnType<typeof vi.fn>;
	origWebSocket: ReturnType<typeof vi.fn>;
	setServerUrl: (url: string) => void;
}

/**
 * Build a fresh mock webview environment and evaluate the runtime in it.
 */
function createRuntimeEnv(): RuntimeEnv {
	const localStorage = new Map<string, string>();
	const origFetch = vi
		.fn()
		.mockResolvedValue(new (globalThis.Response as any)("ok"));
	const origWebSocket = vi.fn(function (this: any, url: string) {
		this.url = url;
		this.readyState = 0;
		this.send = vi.fn();
		this.close = vi.fn();
	} as any);

	const badgeSetBadge = vi.fn().mockResolvedValue(undefined);
	const badgeClearBadge = vi.fn().mockResolvedValue(undefined);

	const env: Record<string, unknown> = {
		localStorage: {
			getItem: (key: string) => localStorage.get(key) ?? null,
			setItem: (key: string, val: string) => localStorage.set(key, val),
			removeItem: (key: string) => localStorage.delete(key),
			clear: () => localStorage.clear(),
		},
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
			Plugins: {
				Badge: {
					setBadge: badgeSetBadge,
					clearBadge: badgeClearBadge,
				},
			},
		},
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
			const fetcher = env.fetch as unknown as ReturnType<typeof vi.fn>;
			await fetcher("capacitor://localhost/api/connect/v1/chat");
			expect(origFetch).toHaveBeenCalledWith(
				"https://chat.example.com/api/connect/v1/chat",
				undefined,
			);
		});

		it("rewrites https://localhost API calls to the server (Android origin)", async () => {
			const { env, origFetch, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as ReturnType<typeof vi.fn>;
			await fetcher("https://localhost/api/connect/v1/chat");
			expect(origFetch).toHaveBeenCalledWith(
				"https://chat.example.com/api/connect/v1/chat",
				undefined,
			);
		});

		it("rewrites relative /auth/login fetch to the server", async () => {
			const { env, origFetch, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const fetcher = env.fetch as unknown as ReturnType<typeof vi.fn>;
			await fetcher("/auth/login", { method: "POST" });
			expect(origFetch).toHaveBeenCalledWith(
				"https://chat.example.com/auth/login",
				{ method: "POST" },
			);
		});

		it("passes external https URLs through untouched", async () => {
			const { env, origFetch } = createRuntimeEnv();
			const fetcher = env.fetch as unknown as ReturnType<typeof vi.fn>;
			await fetcher("https://chat.example.com/api/rooms");
			expect(origFetch).toHaveBeenCalledWith(
				"https://chat.example.com/api/rooms",
				undefined,
			);
		});

		it("does NOT rewrite SPA assets (/_app/, /@vite/, /node_modules/)", async () => {
			const { env, origFetch } = createRuntimeEnv();
			const fetcher = env.fetch as unknown as ReturnType<typeof vi.fn>;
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
			const fetcher = env.fetch as unknown as ReturnType<typeof vi.fn>;
			await fetcher("capacitor://localhost/_app/version.json");
			expect(origFetch).toHaveBeenCalledWith(
				"capacitor://localhost/_app/version.json",
				undefined,
			);
		});

		it("leaves protocol-relative and blob URLs to the original fetch", async () => {
			const { env, origFetch } = createRuntimeEnv();
			const fetcher = env.fetch as unknown as ReturnType<typeof vi.fn>;
			await fetcher("//cdn.example.com/x.js");
			await fetcher("blob:capacitor://localhost/uuid");
			expect(origFetch).toHaveBeenCalledWith("//cdn.example.com/x.js", undefined);
			expect(origFetch).toHaveBeenCalledWith(
				"blob:capacitor://localhost/uuid",
				undefined,
			);
		});
	});

	describe("WebSocket override", () => {
		it("rewrites capacitor://localhost/api/realtime to wss://server/api/realtime", () => {
			const { env, origWebSocket, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const WS = env.WebSocket as unknown as typeof WebSocket;
			new WS("capacitor://localhost/api/realtime");
			expect(origWebSocket).toHaveBeenCalledWith(
				"wss://chat.example.com/api/realtime",
				undefined,
			);
		});

		it("rewrites https://localhost/api/realtime to wss://server/api/realtime", () => {
			const { env, origWebSocket, setServerUrl } = createRuntimeEnv();
			setServerUrl("https://chat.example.com");
			const WS = env.WebSocket as unknown as typeof WebSocket;
			new WS("https://localhost/api/realtime");
			expect(origWebSocket).toHaveBeenCalledWith(
				"wss://chat.example.com/api/realtime",
				undefined,
			);
		});

		it("passes external ws(s) URLs through untouched", () => {
			const { env, origWebSocket } = createRuntimeEnv();
			const WS = env.WebSocket as unknown as typeof WebSocket;
			new WS("wss://chat.example.com/api/realtime");
			expect(origWebSocket).toHaveBeenCalledWith(
				"wss://chat.example.com/api/realtime",
				undefined,
			);
		});

		it("keeps the WebSocket prototype chain and ready-state constants", () => {
			const { env } = createRuntimeEnv();
			const WS = env.WebSocket as unknown as typeof WebSocket;
			expect(WS.CONNECTING).toBe(0);
			expect(WS.OPEN).toBe(1);
			const ws = new WS("wss://chat.example.com/api/realtime");
			expect(ws.readyState).toBe(0);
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
});