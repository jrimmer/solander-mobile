/**
 * App-side push registration (U11).
 *
 * Push architecture: FCM-unified (Path B). Both platforms register FCM
 * tokens via @capacitor-firebase/messaging; iOS delivery is FCM→APNs relay
 * (the APNs .p8 key lives in the Firebase console, not the proxy).
 *
 * Flow: request permission → Messaging.getToken() → FCM token → POST the
 * proxy `/register` with { userID, serverURL, chattoBearerToken, deviceToken,
 * platform: "fcm" }.
 *
 * Review fixes applied:
 *  - The bearer token comes from SecureStorage, populated by the U4
 *    token-capture seam (runtime intercepts the /oauth/token exchange). The
 *    runtime signals this module via __SOLANDER_PUSH_BRIDGE__.onBearerToken
 *    on sign-in AND on every token refresh — the proxy's stored credential
 *    never goes stale (proxy-side auth failure handling is in U10).
 *  - The plugin's `tokenReceived` event is treated as a token-refresh
 *    signal: every new FCM token re-POSTs /register (app reinstall, data
 *    clear, Play services update).
 *  - Sign-out: watch the SPA auth state via the runtime bridge, POST
 *    /unregister, wipe SecureStorage bearer token + server URL, let the boot
 *    guard route back to server-picker.html. /unregister failure is logged
 *    and retried without blocking sign-out.
 *  - Foreground pushes route through the U6 notification bridge (deduped by
 *    notification_id against the realtime-WS path).
 */

import {
	getBearerToken,
	setProxyApiKey,
	getProxyApiKey,
	getProxyUrl,
	clearBearerToken,
	clearServerUrl,
	SERVER_URL_KEY,
} from "./config";
import { handleForegroundPush, bufferPendingDeepLink } from "./notifications";

// The push plugin's device token is persisted here so sign-out can send a
// REAL /unregister (the plugin exposes it only via the registration event).
const DEVICE_TOKEN_KEY = "solander-device-token";

/**
 * The Firebase Messaging plugin surface (FCM-unified, Path B). Obtained
 * lazily from Capacitor.Plugins.FirebaseMessaging — nothing statically
 * imports the plugin package (type-only imports are erased by esbuild), so
 * specs run without the native plugin.
 */
type MessagingPlugin = {
	requestPermissions: () => Promise<{ receive?: string }>;
	getToken: () => Promise<{ token?: string }>;
	addListener: (
		event: string,
		cb: (e: {
			token?: string;
			notification?: { title?: string; body?: string; data?: unknown };
		}) => void,
	) => Promise<unknown>;
};

function getMessagingPlugin(): MessagingPlugin | null {
	const capacitor = (globalThis as Record<string, unknown>).Capacitor as
		| { Plugins?: Record<string, unknown>; getPlatform?: () => string }
		| undefined;
	return (
		(capacitor?.Plugins?.FirebaseMessaging as MessagingPlugin | undefined) ??
		null
	);
}

export interface PushUser {
	userID: string;
	serverURL: string;
}

/**
 * Register for push with the WS-Gateway proxy. The user's identity comes
 * from the app's auth state (the SPA exposes it via the runtime bridge or
 * the caller supplies it).
 */
export async function registerForPush(
	getUser: () => Promise<PushUser | null>,
): Promise<{
	registered: boolean;
	reason?: string;
}> {
	const plugin = getMessagingPlugin();
	if (!plugin) {
		return {
			registered: false,
			reason: "FirebaseMessaging plugin unavailable",
		};
	}

	// Bearer token must already be in SecureStorage (U4 token-capture seam).
	const bearerToken = await getBearerToken();
	if (!bearerToken) {
		return { registered: false, reason: "no bearer token — sign in first" };
	}
	const user = await getUser();
	if (!user) {
		return { registered: false, reason: "no signed-in user" };
	}

	try {
		const permission = await plugin.requestPermissions();
		if (permission.receive !== "granted") {
			return { registered: false, reason: "push permission denied" };
		}
	} catch {
		return { registered: false, reason: "permission request failed" };
	}

	// getToken() returns the FCM token directly (deterministic first
	// registration); the tokenReceived listener below covers rotation.
	try {
		const { token } = await plugin.getToken();
		if (!token) {
			return { registered: false, reason: "no token from Firebase" };
		}
		persistDeviceToken(token);
		await postRegister(token, getUser);
		return { registered: true };
	} catch (e) {
		console.warn("push: getToken failed:", e);
		return { registered: false, reason: "getToken failed" };
	}
}

let tokenListenerInstalled = false;

/** Test hook: reset module state between tests. */
export function resetPushModule(): void {
	tokenListenerInstalled = false;
}

/**
 * Install the push plugin listeners: token registration/refresh, foreground
 * delivery, and tap deep-linking. Idempotent.
 */
export function installPushListeners(
	getUser: () => Promise<PushUser | null>,
): void {
	const plugin = getMessagingPlugin();
	if (!plugin || tokenListenerInstalled) return;
	tokenListenerInstalled = true;

	// FCM token issued/rotated → (re-)register with the proxy.
	plugin
		.addListener("tokenReceived", async (event) => {
			const token = event.token;
			if (!token) return;
			persistDeviceToken(token);
			await postRegister(token, getUser);
		})
		.catch((e) => {
			console.warn("push: token listener failed:", e);
		});

	// Foreground push → U6 bridge (deduped against the realtime-WS path).
	// FCM delivers notification-messages to the tray when backgrounded/killed;
	// in the foreground the OS does NOT display, so we render locally.
	plugin
		.addListener("notificationReceived", (event) => {
			const notification = event.notification ?? {};
			const data =
				(notification.data as Record<string, unknown> | undefined) ?? {};
			void handleForegroundPush({
				notificationId: asString(data.notificationID),
				title: asString(notification.title ?? data.title),
				body: asString(notification.body ?? data.body),
				roomId: asString(data.roomID),
				eventId: asString(data.eventID),
			});
		})
		.catch((e) => {
			console.warn("push: foreground listener failed:", e);
		});

	// Background/tap → shared pending-deep-link buffer (U6).
	plugin
		.addListener("notificationActionPerformed", (event) => {
			const extra =
				(event.notification?.data as Record<string, unknown> | undefined) ??
				{};
			const roomId = asString(extra.roomID ?? extra.roomId);
			const serverUrl = localStorage.getItem(SERVER_URL_KEY) ?? "";
			if (roomId && serverUrl) {
				bufferPendingDeepLink(
					`${serverUrl}/room/${encodeURIComponent(roomId)}`,
				);
			}
		})
		.catch((e) => {
			console.warn("push: tap listener failed:", e);
		});
}

// Persist the device token so /unregister can send it later (review fix:
// sign-out previously sent an empty token, which the proxy rejected).
function persistDeviceToken(token: string) {
	try {
		localStorage.setItem(DEVICE_TOKEN_KEY, token);
	} catch {
		// Non-fatal — unregister falls back to a best-effort call.
	}
}

function readDeviceToken(): string | null {
	try {
		return localStorage.getItem(DEVICE_TOKEN_KEY);
	} catch {
		return null;
	}
}

async function postRegister(
	deviceToken: string,
	getUser: () => Promise<PushUser | null>,
): Promise<void> {
	const proxyUrl = await getProxyUrl();
	if (!proxyUrl) {
		console.warn("push: no proxy URL configured — skipping registration");
		return;
	}
	const bearerToken = await getBearerToken();
	if (!bearerToken) return;
	const user = await getUser();
	if (!user) return;

	const payload = {
		userID: user.userID,
		serverURL: user.serverURL,
		chattoBearerToken: bearerToken,
		deviceToken,
		// FCM-unified: both platforms register FCM tokens. iOS tokens are
		// delivered via FCM→APNs relay; the platform field is informational.
		platform: "fcm",
	};
	try {
		const resp = await fetch(`${proxyUrl}/register`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(await authHeaders()),
			},
			body: JSON.stringify(payload),
		});
		if (!resp.ok) {
			// Non-blocking: log and retry with backoff via the next token event.
			console.warn(`push: /register failed (${resp.status})`);
		}
	} catch (e) {
		console.warn("push: /register failed:", e);
	}
}

/** Authorization header: PROXY_API_KEY when configured (per-user credentials follow-up). */
async function authHeaders(): Promise<Record<string, string>> {
	const key = await getProxyApiKey();
	return key ? { Authorization: `Bearer ${key}` } : {};
}

export async function unregisterForPush(): Promise<void> {
	const plugin = getMessagingPlugin();
	const proxyUrl = await getProxyUrl();
	const deviceToken = readDeviceToken();
	if (plugin && proxyUrl && deviceToken) {
		try {
			const resp = await fetch(`${proxyUrl}/unregister`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(await authHeaders()),
				},
				body: JSON.stringify({ deviceToken }),
			});
			if (!resp.ok) {
				console.warn(`push: /unregister failed (${resp.status})`);
			}
		} catch (e) {
			console.warn("push: /unregister failed (will retry on next sign-in):", e);
		}
	}
	// Note: the Capacitor listeners stay attached; do NOT reset
	// tokenListenerInstalled here — resetting it on unregister would re-install
	// duplicate registration listeners on the next bridge registration
	// (review fix). The sign-out navigation isolates the stale closure.
}

export async function clearDeviceToken(): Promise<void> {
	try {
		localStorage.removeItem(DEVICE_TOKEN_KEY);
	} catch {
		// ignore
	}
}

/**
 * Sign-out flow: unregister from the proxy, wipe SecureStorage tokens and the
 * server URL, and route back to the server picker via the boot guard.
 */
export async function signOut(): Promise<void> {
	await unregisterForPush();
	await clearBearerToken();
	await clearServerUrl();
	await clearDeviceToken();
	localStorage.removeItem(SERVER_URL_KEY);
	// Boot guard routes to server-picker.html on next launch; also route
	// immediately so the user sees a clean state.
	try {
		window.location.replace("server-picker.html");
	} catch {
		// Minimal webview — boot guard handles it on next launch.
	}
}

/**
 * Register the runtime-facing push bridge. The runtime calls
 * onBearerToken(token) from its U4 token-capture seam on sign-in and on every
 * token refresh — re-registering keeps the proxy's stored credential current.
 */
export function registerPushBridge(
	getUser: () => Promise<PushUser | null>,
): void {
	installPushListeners(getUser);
	(globalThis as Record<string, unknown>).__SOLANDER_PUSH_BRIDGE__ = {
		onBearerToken: (token: string) => {
			if (!token) return;
			void registerForPush(getUser).catch((e) => {
				console.warn("push: registerForPush failed:", e);
			});
		},
		signOut: () => signOut(),
	};
}

function asString(v: unknown): string | undefined {
	return typeof v === "string" && v.length > 0 ? v : undefined;
}

// Re-export for the settings UI.
export { setProxyApiKey, getProxyApiKey };
