/**
 * Foreground notification bridge (U6).
 *
 * Chatto's SPA receives realtime notification events on its WebSocket (the
 * same socket the runtime rewrote in U2) and would display them via the
 * service worker (dead under capacitor://). This module bridges those events
 * to @capacitor/local-notifications and coordinates the app badge.
 *
 * Data source (review fix): the runtime's WebSocket override wraps constructed
 * WS instances and routes frames through __SOLANDER_FRAME_DECODER__ →
 * __SOLANDER_NOTIFICATION_BRIDGE__.handleRealtimeFrame. The decoder (the U6
 * frame-format spike — same protobuf framing U10 reverse-engineers in Phase 2)
 * is injectable via setFrameDecoder; until it lands, the bridge is inert.
 *
 * Dedupe (review fix): scheduling is keyed by notification_id with a dedupe
 * window so the same event delivered via realtime WS (this unit) and via a
 * foreground push (U11) shows once. Both tap listeners feed one
 * pending-deep-link buffer consumed after SPA auth is ready.
 */
import { SERVER_URL_KEY } from "./config";

const DEDUPE_WINDOW_MS = 5000;
const PENDING_DEEP_LINK_KEY = "solander-pending-deep-link";

export interface RealtimeNotificationFrame {
	type: "notification_created" | "notification_dismissed";
	notificationId: string;
	roomId?: string;
	eventId?: string;
	title?: string;
	body?: string;
	silent?: boolean;
}

export type FrameDecoder = (data: unknown) => RealtimeNotificationFrame | null;

type LocalNotificationsPlugin = {
	requestPermissions: () => Promise<{ display?: string }>;
	schedule: (opts: { notifications: unknown[] }) => Promise<void>;
	cancel: (opts: { notifications: Array<{ id: number }> }) => Promise<void>;
	addListener: (
		event: string,
		cb: (e: { notification: { extra?: Record<string, unknown> } }) => void,
	) => Promise<unknown>;
};

function getLocalNotifications(): LocalNotificationsPlugin | null {
	const capacitor = (globalThis as Record<string, unknown>).Capacitor as
		| { Plugins?: Record<string, unknown> }
		| undefined;
	return (
		(capacitor?.Plugins?.LocalNotifications as
			| LocalNotificationsPlugin
			| undefined) ?? null
	);
}

/**
 * U6 spike seam: install the frame decoder. The runtime's WS wrapper reads
 * the decoder from __SOLANDER_FRAME_DECODER__, so this publishes the decoder
 * to the global the runtime consults (pass null to clear).
 */
export function setFrameDecoder(decoder: FrameDecoder | null): void {
	if (decoder) {
		(globalThis as Record<string, unknown>).__SOLANDER_FRAME_DECODER__ =
			decoder;
	} else {
		delete (globalThis as Record<string, unknown>).__SOLANDER_FRAME_DECODER__;
	}
}

export async function requestNotificationPermission(): Promise<boolean> {
	const plugin = getLocalNotifications();
	if (!plugin) return false;
	try {
		const result = await plugin.requestPermissions();
		return result.display === "granted";
	} catch {
		return false;
	}
}

const dedupeSeen = new Map<string, number>();

/** Test hook: clear the dedupe window state between tests. */
export function clearDedupe(): void {
	dedupeSeen.clear();
}

function isDuplicate(notificationId: string): boolean {
	const now = Date.now();
	const last = dedupeSeen.get(notificationId);
	if (last !== undefined && now - last < DEDUPE_WINDOW_MS) {
		return true;
	}
	dedupeSeen.set(notificationId, now);
	// Opportunistic cleanup to bound the map.
	for (const [id, ts] of dedupeSeen) {
		if (now - ts > DEDUPE_WINDOW_MS * 2) dedupeSeen.delete(id);
	}
	return false;
}

// Stable numeric id for LocalNotifications from a string notification id.
// Collision-avoiding: if the hash is already allocated to a DIFFERENT id,
// scan for the next free value (review fix — hash collisions silently
// replaced one notification with another).
const allocatedIds = new Map<number, string>();

function numericId(notificationId: string): number {
	let hash = 0;
	for (let i = 0; i < notificationId.length; i++) {
		hash = (hash * 31 + notificationId.charCodeAt(i)) >>> 0;
	}
	const id = hash % 0x7fffffff;
	const owner = allocatedIds.get(id);
	if (owner === notificationId) {
		return id;
	}
	if (owner === undefined) {
		allocatedIds.set(id, notificationId);
		return id;
	}
	// Collision — find the next free id.
	let probe = (id + 1) % 0x7fffffff;
	while (probe !== id) {
		const o = allocatedIds.get(probe);
		if (o === undefined) {
			allocatedIds.set(probe, notificationId);
			return probe;
		}
		probe = (probe + 1) % 0x7fffffff;
	}
	return id;
}

/**
 * Look up the numeric id allocated to a notification id, or null. Unlike
 * numericId this never allocates.
 */
function lookupAllocatedId(notificationId: string): number | null {
	for (const [id, owner] of allocatedIds) {
		if (owner === notificationId) return id;
	}
	return null;
}

/** Test hook: clear the id allocation table. */
export function clearAllocatedIds(): void {
	allocatedIds.clear();
}

/**
 * Schedule a local notification, deduped by notification_id. `extra` carries
 * roomId/eventId for tap deep-linking.
 */
export async function scheduleLocalNotification(opts: {
	notificationId: string;
	title: string;
	body: string;
	roomId?: string;
	eventId?: string;
}): Promise<void> {
	if (isDuplicate(opts.notificationId)) return;
	const plugin = getLocalNotifications();
	if (!plugin) return;
	const id = numericId(opts.notificationId);
	await plugin.schedule({
		notifications: [
			{
				id,
				title: opts.title,
				body: opts.body,
				extra: { roomId: opts.roomId ?? null, eventId: opts.eventId ?? null },
				sound: undefined,
			},
		],
	});
}

/** Cancel a local notification by its chatto notification id. */
export async function cancelLocalNotification(
	notificationId: string,
): Promise<void> {
	dedupeSeen.delete(notificationId);
	// Look up the allocated id WITHOUT allocating a new slot for a
	// notification that may never have been scheduled (review fix).
	const id = lookupAllocatedId(notificationId);
	if (id !== null) {
		allocatedIds.delete(id);
	}
	const plugin = getLocalNotifications();
	if (!plugin) return;
	await plugin.cancel({
		notifications: [{ id: id ?? numericId(notificationId) }],
	});
}

/** Handle a decoded realtime frame (notification_created / notification_dismissed). */
export async function handleRealtimeFrame(
	frame: RealtimeNotificationFrame,
): Promise<void> {
	switch (frame.type) {
		case "notification_created":
			if (frame.silent) return; // respects DND/silent
			await scheduleLocalNotification({
				notificationId: frame.notificationId,
				title: frame.title ?? "New notification",
				body: frame.body ?? "",
				roomId: frame.roomId,
				eventId: frame.eventId,
			});
			break;
		case "notification_dismissed":
			await cancelLocalNotification(frame.notificationId);
			break;
	}
}

/**
 * Foreground-push entry point (U11): route a push payload into the same
 * bridge. Dedupe by notification_id prevents double display with the WS path.
 */
export async function handleForegroundPush(payload: {
	notificationId?: string;
	title?: string;
	body?: string;
	roomId?: string;
	eventId?: string;
}): Promise<void> {
	if (!payload.notificationId) return;
	await scheduleLocalNotification({
		notificationId: payload.notificationId,
		title: payload.title ?? "New notification",
		body: payload.body ?? "",
		roomId: payload.roomId,
		eventId: payload.eventId,
	});
}

// --- Pending deep-link buffer (shared by local-notification taps and push taps) ---

export function bufferPendingDeepLink(target: string): void {
	try {
		sessionStorage.setItem(PENDING_DEEP_LINK_KEY, target);
	} catch {
		// Ignore storage failures in minimal webviews.
	}
}

export function consumePendingDeepLink(): string | null {
	try {
		const target = sessionStorage.getItem(PENDING_DEEP_LINK_KEY);
		if (target) sessionStorage.removeItem(PENDING_DEEP_LINK_KEY);
		return target;
	} catch {
		return null;
	}
}

function deepLinkFromExtra(extra?: Record<string, unknown>): string | null {
	const roomId = extra?.roomId;
	if (typeof roomId !== "string" || !roomId) return null;
	const serverUrl = localStorage.getItem(SERVER_URL_KEY) ?? "";
	return `${serverUrl}/room/${encodeURIComponent(roomId)}`;
}

/**
 * Register the global bridge the runtime's WS wrapper calls, plus the tap
 * listener that buffers deep-links for post-auth consumption.
 */
export function registerNotificationBridge(): void {
	(globalThis as Record<string, unknown>).__SOLANDER_NOTIFICATION_BRIDGE__ = {
		handleRealtimeFrame: (frame: RealtimeNotificationFrame) =>
			handleRealtimeFrame(frame),
		requestPermission: () => requestNotificationPermission(),
		handleForegroundPush: (
			payload: Parameters<typeof handleForegroundPush>[0],
		) => handleForegroundPush(payload),
	};
	const plugin = getLocalNotifications();
	if (plugin && typeof plugin.addListener === "function") {
		plugin
			.addListener("localNotificationActionPerformed", (event) => {
				const target = deepLinkFromExtra(event.notification?.extra);
				if (target) bufferPendingDeepLink(target);
			})
			.catch((e) => {
				console.warn("notifications: tap listener failed:", e);
			});
	}
}
