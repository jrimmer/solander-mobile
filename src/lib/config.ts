/**
 * Typed configuration access over Capacitor SecureStorage.
 *
 * Storage keys:
 *   solander-server-url   — the Chatto server URL (mirrored to localStorage)
 *   solander-proxy-url    — the WS-Gateway push proxy URL (NOT mirrored)
 *   solander-bearer-token — the Chatto bearer token (SecureStorage ONLY —
 *                           never mirrored to localStorage for security)
 *
 * SecureStorage is obtained lazily from `Capacitor.Plugins.SecureStorage`
 * (@aparajita/capacitor-secure-storage registers itself there; the direct
 * package import is a drop-in replacement once it is installed — the plan
 * targets it, but the lazy-global access keeps this module bundleable and
 * unit-testable offline). Tests inject a fake provider via
 * `setSecureStorageProvider()`.
 */

export const SERVER_URL_KEY = "solander-server-url";
export const PROXY_URL_KEY = "solander-proxy-url";
export const PROXY_API_KEY = "solander-proxy-api-key";
export const BEARER_TOKEN_KEY = "solander-bearer-token";

export interface SecureStorageProvider {
	get: (key: string) => Promise<{ value: string | null }>;
	set: (key: string, value: string) => Promise<void>;
	remove: (key: string) => Promise<void>;
}

let providerOverride: SecureStorageProvider | null = null;

/** Test hook: inject a fake SecureStorage provider. */
export function setSecureStorageProvider(
	provider: SecureStorageProvider | null,
) {
	providerOverride = provider;
}

function getSecureStorage(): SecureStorageProvider {
	if (providerOverride) return providerOverride;
	const capacitor = (globalThis as Record<string, unknown>).Capacitor as
		| { Plugins?: Record<string, unknown> }
		| undefined;
	const plugin = capacitor?.Plugins?.SecureStorage as
		| SecureStorageProvider
		| undefined;
	if (!plugin || typeof plugin.get !== "function") {
		throw new Error(
			"SecureStorage plugin unavailable (Capacitor.Plugins.SecureStorage)",
		);
	}
	return plugin;
}

/** Storage for the SPA runtime's synchronous serverUrl getter. */
function mirrorToLocalStorage(key: string, value: string | null) {
	if (value === null) {
		localStorage.removeItem(key);
	} else {
		localStorage.setItem(key, value);
	}
}

// --- Server URL ---

export async function getServerUrl(): Promise<string | null> {
	const { value } = await getSecureStorage().get(SERVER_URL_KEY);
	if (value) mirrorToLocalStorage(SERVER_URL_KEY, value);
	return value ?? null;
}

export async function setServerUrl(url: string): Promise<void> {
	const normalized = url.replace(/\/+$/, "");
	enforceHttps(normalized, "server URL");
	await getSecureStorage().set(SERVER_URL_KEY, normalized);
	mirrorToLocalStorage(SERVER_URL_KEY, normalized);
}

export async function clearServerUrl(): Promise<void> {
	await getSecureStorage().remove(SERVER_URL_KEY);
	mirrorToLocalStorage(SERVER_URL_KEY, null);
}

// --- Proxy URL ---

export async function getProxyUrl(): Promise<string | null> {
	const { value } = await getSecureStorage().get(PROXY_URL_KEY);
	return value ?? null;
}

export async function setProxyUrl(url: string): Promise<void> {
	const normalized = url.replace(/\/+$/, "");
	enforceHttps(normalized, "proxy URL");
	await getSecureStorage().set(PROXY_URL_KEY, normalized);
}

export async function clearProxyUrl(): Promise<void> {
	await getSecureStorage().remove(PROXY_URL_KEY);
}

// --- Proxy API key (SecureStorage only) ---
// The WS-Gateway registration API is gated by PROXY_API_KEY on the server;
// the app stores its copy here (never mirrored to localStorage). Per-user
// proxy credentials are the documented follow-up (plan U9 review).

export async function getProxyApiKey(): Promise<string | null> {
	const { value } = await getSecureStorage().get(PROXY_API_KEY);
	return value ?? null;
}

export async function setProxyApiKey(key: string): Promise<void> {
	await getSecureStorage().set(PROXY_API_KEY, key);
}

export async function clearProxyApiKey(): Promise<void> {
	await getSecureStorage().remove(PROXY_API_KEY);
}

// HTTPS enforcement at the config layer (review fix — defense in depth
// beyond the picker/settings UI): token-bearing flows must never travel
// cleartext. A dev override (globalThis.__SOLANDER_ALLOW_INSECURE_URLS__)
// exists for local testing against http:// servers.
function enforceHttps(url: string, label: string): void {
	const allowInsecure =
		(globalThis as Record<string, unknown>).__SOLANDER_ALLOW_INSECURE_URLS__ ===
		true;
	if (allowInsecure) return;
	if (!/^https:\/\//.test(url)) {
		throw new Error(`${label} must use https://`);
	}
}

// --- Bearer token (SecureStorage only) ---

export async function getBearerToken(): Promise<string | null> {
	const { value } = await getSecureStorage().get(BEARER_TOKEN_KEY);
	return value ?? null;
}

export async function setBearerToken(token: string): Promise<void> {
	await getSecureStorage().set(BEARER_TOKEN_KEY, token);
}

export async function clearBearerToken(): Promise<void> {
	await getSecureStorage().remove(BEARER_TOKEN_KEY);
}
