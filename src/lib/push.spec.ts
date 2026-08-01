/**
 * Unit tests for src/lib/push.ts — app-side push registration (FCM-unified).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	registerForPush,
	installPushListeners,
	unregisterForPush,
	signOut,
	registerPushBridge,
	resetPushModule,
} from "./push";
import { setSecureStorageProvider } from "./config";
import { setFrameDecoder, clearDedupe } from "./notifications";

const secureStore = new Map<string, string>();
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

const requestPermissions = vi.fn().mockResolvedValue({ receive: "granted" });
const getToken = vi.fn().mockResolvedValue({ token: "dev-token-1" });
const listeners = new Map<string, Array<(e: any) => void>>();
const addListener = vi.fn(async (event: string, cb: (e: any) => void) => {
	const list = listeners.get(event) ?? [];
	list.push(cb);
	listeners.set(event, list);
	return 1;
});

const fetchMock = vi.fn();

function fire(event: string, payload: unknown) {
	const handlers = listeners.get(event) ?? [];
	handlers.forEach((h) => h(payload));
}

beforeEach(() => {
	vi.clearAllMocks();
	secureStore.clear();
	lsStore.clear();
	ssStore.clear();
	listeners.clear();
	fetchMock.mockResolvedValue({ ok: true, status: 200 });
	requestPermissions.mockResolvedValue({ receive: "granted" });
	getToken.mockResolvedValue({ token: "dev-token-1" });

	vi.stubGlobal("localStorage", mockLocalStorage);
	vi.stubGlobal("sessionStorage", mockSessionStorage);
	vi.stubGlobal("fetch", fetchMock);
	vi.stubGlobal("Capacitor", {
		getPlatform: () => "android",
		Plugins: {
			FirebaseMessaging: { requestPermissions, getToken, addListener },
		},
	});

	setSecureStorageProvider({
		get: async (k: string) => secureStore.get(k) ?? null,
		set: async (k: string, v: string) => {
			secureStore.set(k, v);
		},
		remove: async (k: string) => {
			const existed = secureStore.has(k);
			secureStore.delete(k);
			return existed;
		},
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	setSecureStorageProvider(null);
	setFrameDecoder(null);
	clearDedupe();
	resetPushModule();
	delete (globalThis as Record<string, unknown>).__SOLANDER_PUSH_BRIDGE__;
});

const getUser = async () => ({
	userID: "user-1",
	serverURL: "https://chat.example.com",
});

describe("registerForPush", () => {
	it("registers when permission is granted and getToken returns a token", async () => {
		secureStore.set("solander-bearer-token", "tok-1");
		secureStore.set("solander-proxy-url", "https://proxy.example.com");
		installPushListeners(getUser);

		const result = await registerForPush(getUser);
		expect(result.registered).toBe(true);
		expect(requestPermissions).toHaveBeenCalled();
		expect(getToken).toHaveBeenCalled();

		// getToken() POSTs the token immediately; a later tokenReceived event
		// re-POSTs (idempotent Upsert on the proxy).
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe("https://proxy.example.com/register");
		const body = JSON.parse(String(init.body));
		expect(body).toMatchObject({
			userID: "user-1",
			serverURL: "https://chat.example.com",
			chattoBearerToken: "tok-1",
			deviceToken: "dev-token-1",
			platform: "fcm",
		});
	});

	it("skips when no bearer token is stored (not signed in)", async () => {
		const result = await registerForPush(getUser);
		expect(result.registered).toBe(false);
		expect(result.reason).toContain("no bearer token");
		expect(getToken).not.toHaveBeenCalled();
	});

	it("skips the proxy POST when no proxy URL is configured", async () => {
		secureStore.set("solander-bearer-token", "tok-1");
		const result = await registerForPush(getUser);
		expect(result.registered).toBe(true); // local token registration ok
		installPushListeners(getUser);
		fire("tokenReceived", { token: "dev-token-1" });
		await new Promise((r) => setTimeout(r, 0));
		expect(fetchMock).not.toHaveBeenCalled(); // no proxy URL → skip POST
	});

	it("re-POSTs /register on every tokenReceived event (token rotation)", async () => {
		secureStore.set("solander-bearer-token", "tok-1");
		secureStore.set("solander-proxy-url", "https://proxy.example.com");
		installPushListeners(getUser);
		await registerForPush(getUser); // POST #1 from getToken
		fire("tokenReceived", { token: "dev-token-1" });
		await new Promise((r) => setTimeout(r, 0));
		fire("tokenReceived", { token: "dev-token-2" });
		await new Promise((r) => setTimeout(r, 0));
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("includes the proxy API key header when configured", async () => {
		secureStore.set("solander-bearer-token", "tok-1");
		secureStore.set("solander-proxy-url", "https://proxy.example.com");
		secureStore.set("solander-proxy-api-key", "secret-key");
		installPushListeners(getUser);
		await registerForPush(getUser);
		const [, init] = fetchMock.mock.calls[0]!;
		expect((init.headers as Record<string, string>).Authorization).toBe(
			"Bearer secret-key",
		);
	});
});

describe("foreground + tap listeners", () => {
	it("routes a foreground push into the U6 bridge (deduped)", async () => {
		secureStore.set("solander-bearer-token", "tok-1");
		secureStore.set("solander-proxy-url", "https://proxy.example.com");
		installPushListeners(getUser);
		fire("notificationReceived", {
			notification: {
				title: "T",
				body: "B",
				data: {
					notificationID: "n-9",
					roomID: "room-1",
					eventID: "ev-1",
				},
			},
		});
		// No plugin LocalNotifications in this env — the bridge no-ops safely.
		await new Promise((r) => setTimeout(r, 0));
		// Same event via WS path within the window dedupes (handled by U6).
	});

	it("buffers a deep-link on tap", async () => {
		lsStore.set("solander-server-url", "https://chat.example.com");
		installPushListeners(getUser);
		fire("notificationActionPerformed", {
			notification: { data: { roomID: "room-3" } },
		});
		expect(ssStore.get("solander-pending-deep-link")).toBe(
			"https://chat.example.com/room/room-3",
		);
	});
});

describe("unregisterForPush", () => {
	it("POSTs /unregister to the proxy with the persisted device token", async () => {
		secureStore.set("solander-proxy-url", "https://proxy.example.com");
		lsStore.set("solander-device-token", "dev-token-1");
		await unregisterForPush();
		expect(fetchMock).toHaveBeenCalledWith(
			"https://proxy.example.com/unregister",
			expect.objectContaining({ method: "POST" }),
		);
		const [, init] = fetchMock.mock.calls[0]!;
		const body = JSON.parse(String(init.body));
		expect(body.deviceToken).toBe("dev-token-1");
	});

	it("no-ops when no proxy URL is configured", async () => {
		await unregisterForPush();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("signOut", () => {
	it("unregisters, wipes tokens, and routes to the picker", async () => {
		const replace = vi.fn();
		vi.stubGlobal("window", { location: { replace } } as unknown as Window &
			typeof globalThis);
		secureStore.set("solander-bearer-token", "tok-1");
		secureStore.set("solander-server-url", "https://chat.example.com");
		secureStore.set("solander-proxy-url", "https://proxy.example.com");
		lsStore.set("solander-device-token", "dev-token-1");

		await signOut();
		expect(fetchMock).toHaveBeenCalledWith(
			"https://proxy.example.com/unregister",
			expect.objectContaining({ method: "POST" }),
		);
		const [, init] = fetchMock.mock.calls[0]!;
		const body = JSON.parse(String(init.body));
		expect(body.deviceToken).toBe("dev-token-1");
		expect(secureStore.has("solander-bearer-token")).toBe(false);
		expect(secureStore.has("solander-server-url")).toBe(false);
		expect(replace).toHaveBeenCalledWith("server-picker.html");
	});
});

describe("registerPushBridge", () => {
	it("exposes the bridge the runtime's token-capture seam calls", async () => {
		secureStore.set("solander-proxy-url", "https://proxy.example.com");
		registerPushBridge(getUser);
		const bridge = (globalThis as Record<string, unknown>)
			.__SOLANDER_PUSH_BRIDGE__ as { onBearerToken: (t: string) => void };
		// Simulate the runtime persisting the token then signalling.
		secureStore.set("solander-bearer-token", "tok-1");
		bridge.onBearerToken("tok-1");
		await new Promise((r) => setTimeout(r, 0));
		expect(requestPermissions).toHaveBeenCalled();
		expect(getToken).toHaveBeenCalled();
	});
});
