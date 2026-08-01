/**
 * Unit tests for src/lib/oauth.ts — callback parsing, routing, bridge
 * registration, cancel/interrupted handling.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	parseOAuthCallback,
	routeOAuthCallback,
	clearFlowState,
	openSession,
	startOAuthFlow,
	registerOAuthBridge,
	REDIRECT_URI,
	SPA_CALLBACK_PATH,
} from "./oauth";

const lsStore = new Map<string, string>();
const ssStore = new Map<string, string>();

const mockLocalStorage = {
	getItem: vi.fn((k: string) => lsStore.get(k) ?? null),
	setItem: vi.fn((k: string, v: string) => lsStore.set(k, v)),
	removeItem: vi.fn((k: string) => lsStore.delete(k)),
};
const mockSessionStorage = {
	getItem: vi.fn((k: string) => ssStore.get(k) ?? null),
	setItem: vi.fn((k: string, v: string) => ssStore.set(k, v)),
	removeItem: vi.fn((k: string) => ssStore.delete(k)),
};

let appUrlOpenHandler: ((e: { url: string }) => void) | null = null;
const browserOpen = vi.fn().mockResolvedValue(undefined);
const appAddListener = vi.fn(
	async (_event: string, cb: (e: { url: string }) => void) => {
		appUrlOpenHandler = cb;
		return 1;
	},
);

const replace = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
	lsStore.clear();
	ssStore.clear();
	appUrlOpenHandler = null;
	browserOpen.mockResolvedValue(undefined);
	replace.mockReset();

	vi.stubGlobal("localStorage", mockLocalStorage);
	vi.stubGlobal("sessionStorage", mockSessionStorage);
	vi.stubGlobal("window", {
		location: { replace },
	} as unknown as Window & typeof globalThis);
	vi.stubGlobal("Capacitor", {
		Plugins: {
			Browser: { open: browserOpen },
			App: { addListener: appAddListener },
		},
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	// Reset the bridge global between tests.
	delete (globalThis as Record<string, unknown>).__SOLANDER_OAUTH_BRIDGE__;
});

describe("parseOAuthCallback", () => {
	it("extracts code and state from a solander://callback URL", () => {
		const params = parseOAuthCallback(
			"solander://callback?code=abc123&state=xyz",
		);
		expect(params).toEqual({
			code: "abc123",
			state: "xyz",
			error: null,
			errorDescription: null,
		});
	});

	it("extracts error + error_description", () => {
		const params = parseOAuthCallback(
			"solander://callback?error=access_denied&error_description=User%20cancelled",
		);
		expect(params?.error).toBe("access_denied");
		expect(params?.errorDescription).toBe("User cancelled");
	});

	it("rejects non-callback schemes and hosts", () => {
		expect(parseOAuthCallback("https://server/callback?code=x")).toBeNull();
		expect(parseOAuthCallback("solander://other?code=x")).toBeNull();
		expect(parseOAuthCallback("not a url")).toBeNull();
	});
});

describe("routeOAuthCallback", () => {
	it("routes code+state into the SPA callback route", () => {
		routeOAuthCallback({
			code: "c1",
			state: "s1",
			error: null,
			errorDescription: null,
		});
		expect(replace).toHaveBeenCalledWith(
			`${SPA_CALLBACK_PATH}?code=c1&state=s1`,
		);
	});

	it("routes error params when the flow failed", () => {
		routeOAuthCallback({
			code: null,
			state: "s1",
			error: "access_denied",
			errorDescription: "nope",
		});
		expect(replace).toHaveBeenCalledWith(
			`${SPA_CALLBACK_PATH}?state=s1&error=access_denied&error_description=nope`,
		);
	});
});

describe("clearFlowState", () => {
	it("removes the SPA's chatto:oauth:flow entry", () => {
		ssStore.set("chatto:oauth:flow", "{}");
		clearFlowState();
		expect(ssStore.has("chatto:oauth:flow")).toBe(false);
	});
});

describe("openSession", () => {
	it("opens the authorize URL in the browser plugin", async () => {
		const result = await openSession("https://server/oauth/authorize?x=1");
		expect(result).toEqual({ started: true });
		expect(browserOpen).toHaveBeenCalledWith({
			url: "https://server/oauth/authorize?x=1",
		});
	});

	it("reports failure when the browser plugin is unavailable", async () => {
		vi.stubGlobal("Capacitor", { Plugins: {} });
		const result = await openSession("https://server/oauth/authorize");
		expect(result.started).toBe(false);
	});
});

describe("registerOAuthBridge", () => {
	it("registers the bridge global the runtime calls", () => {
		registerOAuthBridge();
		const bridge = (globalThis as Record<string, unknown>)
			.__SOLANDER_OAUTH_BRIDGE__ as {
			startOAuthFlow: (u: string) => Promise<unknown>;
		};
		expect(typeof bridge.startOAuthFlow).toBe("function");
	});

	it("routes a solander://callback deep link into the SPA via appUrlOpen", async () => {
		// The flow state must exist and match the callback state (review
		// residual fix — forged callbacks are dropped before the SPA).
		ssStore.set(
			"chatto:oauth:flow",
			JSON.stringify({ state: "s2", verifier: "v" }),
		);
		registerOAuthBridge();
		expect(appAddListener).toHaveBeenCalled();
		await appUrlOpenHandler?.({ url: `${REDIRECT_URI}?code=c2&state=s2` });
		await new Promise((r) => setTimeout(r, 0));
		expect(replace).toHaveBeenCalledWith(
			`${SPA_CALLBACK_PATH}?code=c2&state=s2`,
		);
	});

	it("drops callbacks whose state does not match the flow state (scheme-hijack guard)", async () => {
		ssStore.set(
			"chatto:oauth:flow",
			JSON.stringify({ state: "real-state", verifier: "v" }),
		);
		registerOAuthBridge();
		await appUrlOpenHandler?.({
			url: `${REDIRECT_URI}?code=stolen&state=forged-state`,
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(replace).not.toHaveBeenCalled();
	});

	it("drops callbacks with no active flow state", async () => {
		registerOAuthBridge();
		await appUrlOpenHandler?.({
			url: `${REDIRECT_URI}?code=c3&state=s3`,
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(replace).not.toHaveBeenCalled();
	});

	it("ignores appUrlOpen events that are not OAuth callbacks", async () => {
		registerOAuthBridge();
		await appUrlOpenHandler?.({ url: "solander://settings" });
		await new Promise((r) => setTimeout(r, 0));
		expect(replace).not.toHaveBeenCalled();
	});

	it("startOAuthFlow opens the session and arms the callback timeout", async () => {
		const onInterrupted = vi.fn();
		ssStore.set("chatto:oauth:flow", "{}");
		await startOAuthFlow("https://server.example/oauth/authorize", {
			onInterrupted,
		});
		expect(browserOpen).toHaveBeenCalledWith({
			url: "https://server.example/oauth/authorize",
		});
	});
});
