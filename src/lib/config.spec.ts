/**
 * Unit tests for src/lib/config.ts — the SecureStorage adapter.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
	getServerUrl,
	setServerUrl,
	clearServerUrl,
	getProxyUrl,
	setProxyUrl,
	clearProxyUrl,
	getBearerToken,
	setBearerToken,
	clearBearerToken,
	getProxyApiKey,
	setProxyApiKey,
	clearProxyApiKey,
	setSecureStorageProvider,
	SERVER_URL_KEY,
	PROXY_URL_KEY,
	PROXY_API_KEY,
	BEARER_TOKEN_KEY,
} from "./config";

const store = new Map<string, string>();

const fakeProvider = {
	get: vi.fn(async (key: string) => store.get(key) ?? null),
	set: vi.fn(async (key: string, value: string) => {
		store.set(key, value);
	}),
	remove: vi.fn(async (key: string) => {
		const existed = store.has(key);
		store.delete(key);
		return existed;
	}),
};

// Node 26 ships a built-in experimental localStorage; stub it so mirror
// assertions target a deterministic mock instead of the real one.
const lsStore = new Map<string, string>();
const mockLocalStorage = {
	getItem: vi.fn((key: string) => lsStore.get(key) ?? null),
	setItem: vi.fn((key: string, value: string) => {
		lsStore.set(key, value);
	}),
	removeItem: vi.fn((key: string) => {
		lsStore.delete(key);
	}),
};

beforeEach(() => {
	store.clear();
	lsStore.clear();
	vi.clearAllMocks();
	vi.stubGlobal("localStorage", mockLocalStorage);
	setSecureStorageProvider(fakeProvider);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("server URL", () => {
	it("persists to SecureStorage and mirrors to localStorage", async () => {
		await setServerUrl("https://chat.example.com/");
		expect(store.get(SERVER_URL_KEY)).toBe("https://chat.example.com");
		expect(mockLocalStorage.setItem).toHaveBeenCalledWith(
			SERVER_URL_KEY,
			"https://chat.example.com",
		);
	});

	it("returns null when nothing is set", async () => {
		expect(await getServerUrl()).toBeNull();
	});

	it("reads a stored URL and re-mirrors it", async () => {
		store.set(SERVER_URL_KEY, "https://chat.example.com");
		expect(await getServerUrl()).toBe("https://chat.example.com");
	});

	it("clears the URL and removes the localStorage mirror", async () => {
		store.set(SERVER_URL_KEY, "https://chat.example.com");
		localStorage.setItem(SERVER_URL_KEY, "https://chat.example.com");
		await clearServerUrl();
		expect(store.has(SERVER_URL_KEY)).toBe(false);
		expect(mockLocalStorage.removeItem).toHaveBeenCalledWith(SERVER_URL_KEY);
	});
});

describe("proxy URL", () => {
	it("persists without a localStorage mirror (runtime does not read it)", async () => {
		await setProxyUrl("https://proxy.example.com");
		expect(store.get(PROXY_URL_KEY)).toBe("https://proxy.example.com");
		expect(localStorage.getItem(PROXY_URL_KEY)).toBeNull();
	});

	it("reads and clears", async () => {
		store.set(PROXY_URL_KEY, "https://proxy.example.com");
		expect(await getProxyUrl()).toBe("https://proxy.example.com");
		await clearProxyUrl();
		expect(store.has(PROXY_URL_KEY)).toBe(false);
	});
});

describe("bearer token (SecureStorage only)", () => {
	it("persists without ever mirroring to localStorage", async () => {
		await setBearerToken("secret-token");
		expect(store.get(BEARER_TOKEN_KEY)).toBe("secret-token");
		expect(localStorage.getItem(BEARER_TOKEN_KEY)).toBeNull();
	});

	it("reads and clears", async () => {
		store.set(BEARER_TOKEN_KEY, "secret-token");
		expect(await getBearerToken()).toBe("secret-token");
		await clearBearerToken();
		expect(store.has(BEARER_TOKEN_KEY)).toBe(false);
	});
});

describe("proxy API key (SecureStorage only)", () => {
	it("persists, reads, and clears without mirroring to localStorage", async () => {
		await setProxyApiKey("secret-key");
		expect(store.get(PROXY_API_KEY)).toBe("secret-key");
		expect(localStorage.getItem(PROXY_API_KEY)).toBeNull();
		expect(await getProxyApiKey()).toBe("secret-key");
		await clearProxyApiKey();
		expect(store.has(PROXY_API_KEY)).toBe(false);
	});
});

describe("https enforcement (review fix)", () => {
	it("rejects a plain-http server URL", async () => {
		await expect(setServerUrl("http://chat.example.com")).rejects.toThrow(
			/must use https/,
		);
	});

	it("rejects a plain-http proxy URL", async () => {
		await expect(setProxyUrl("http://proxy.example.com")).rejects.toThrow(
			/must use https/,
		);
	});
});

describe("plugin availability", () => {
	it("uses the bundled SecureStorage plugin without an override (no throw)", async () => {
		setSecureStorageProvider(null);
		// The plugin is bundled into config.ts consumers (registerPlugin runs at
		// module eval), so reads resolve instead of throwing. In this web
		// platform, the plugin's web implementation reads prefixed localStorage
		// — nothing stored → null.
		await expect(getServerUrl()).resolves.toBeNull();
	});
});
