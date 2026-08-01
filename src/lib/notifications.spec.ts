/**
 * Unit tests for src/lib/notifications.ts — the foreground notification bridge.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	requestNotificationPermission,
	scheduleLocalNotification,
	cancelLocalNotification,
	handleRealtimeFrame,
	handleForegroundPush,
	registerNotificationBridge,
	consumePendingDeepLink,
	setFrameDecoder,
	clearDedupe,
} from "./notifications";
import type { RealtimeNotificationFrame } from "./notifications";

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

const schedule = vi.fn().mockResolvedValue(undefined);
const cancel = vi.fn().mockResolvedValue(undefined);
const requestPermissions = vi.fn().mockResolvedValue({ display: "granted" });
let actionHandler: ((e: unknown) => void) | null = null;
const addListener = vi.fn(async (_event: string, cb: (e: unknown) => void) => {
	actionHandler = cb;
	return 1;
});

beforeEach(() => {
	vi.clearAllMocks();
	lsStore.clear();
	ssStore.clear();
	actionHandler = null;
	vi.stubGlobal("localStorage", mockLocalStorage);
	vi.stubGlobal("sessionStorage", mockSessionStorage);
	vi.stubGlobal("Capacitor", {
		Plugins: {
			LocalNotifications: {
				schedule,
				cancel,
				requestPermissions,
				addListener,
			},
		},
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	delete (globalThis as Record<string, unknown>)
		.__SOLANDER_NOTIFICATION_BRIDGE__;
	setFrameDecoder(null);
	clearDedupe();
});

describe("requestNotificationPermission", () => {
	it("requests permission and reports the grant result", async () => {
		expect(await requestNotificationPermission()).toBe(true);
		expect(requestPermissions).toHaveBeenCalled();
	});

	it("returns false when the plugin is unavailable", async () => {
		vi.stubGlobal("Capacitor", { Plugins: {} });
		expect(await requestNotificationPermission()).toBe(false);
	});
});

describe("scheduleLocalNotification", () => {
	it("schedules via the LocalNotifications plugin with room/event extras", async () => {
		await scheduleLocalNotification({
			notificationId: "n-1",
			title: "Mention",
			body: "@you in #general",
			roomId: "room-1",
			eventId: "ev-1",
		});
		expect(schedule).toHaveBeenCalledTimes(1);
		const arg = schedule.mock.calls[0]![0] as {
			notifications: Array<Record<string, unknown>>;
		};
		expect(arg.notifications[0]!.extra).toEqual({
			roomId: "room-1",
			eventId: "ev-1",
		});
	});

	it("dedupes the same notification_id within the dedupe window", async () => {
		await scheduleLocalNotification({
			notificationId: "n-1",
			title: "A",
			body: "b",
		});
		await scheduleLocalNotification({
			notificationId: "n-1",
			title: "A",
			body: "b",
		});
		expect(schedule).toHaveBeenCalledTimes(1);
	});
});

describe("cancelLocalNotification", () => {
	it("cancels by notification id and clears the dedupe entry", async () => {
		await scheduleLocalNotification({
			notificationId: "n-1",
			title: "A",
			body: "b",
		});
		await cancelLocalNotification("n-1");
		// Dedupe cleared — a re-schedule after cancel shows again.
		await scheduleLocalNotification({
			notificationId: "n-1",
			title: "A",
			body: "b",
		});
		expect(schedule).toHaveBeenCalledTimes(2);
		expect(cancel).toHaveBeenCalled();
	});
});

describe("handleRealtimeFrame", () => {
	it("schedules on notification_created (non-silent)", async () => {
		await handleRealtimeFrame({
			type: "notification_created",
			notificationId: "n-2",
			title: "DM",
			body: "hello",
			silent: false,
		});
		expect(schedule).toHaveBeenCalledTimes(1);
	});

	it("skips silent notifications (respects DND)", async () => {
		await handleRealtimeFrame({
			type: "notification_created",
			notificationId: "n-3",
			title: "DM",
			body: "hello",
			silent: true,
		});
		expect(schedule).not.toHaveBeenCalled();
	});

	it("cancels on notification_dismissed", async () => {
		await handleRealtimeFrame({
			type: "notification_dismissed",
			notificationId: "n-2",
		});
		expect(cancel).toHaveBeenCalled();
	});
});

describe("handleForegroundPush (U11 path)", () => {
	it("routes a foreground push through the same deduped bridge", async () => {
		await handleForegroundPush({
			notificationId: "n-4",
			title: "Push",
			body: "bg",
			roomId: "room-9",
		});
		expect(schedule).toHaveBeenCalledTimes(1);
		// Same id via WS path within the window → deduped.
		await handleRealtimeFrame({
			type: "notification_created",
			notificationId: "n-4",
			title: "Push",
			body: "bg",
			silent: false,
		});
		expect(schedule).toHaveBeenCalledTimes(1);
	});
});

describe("registerNotificationBridge", () => {
	it("exposes the runtime-facing bridge global", () => {
		registerNotificationBridge();
		const bridge = (globalThis as Record<string, unknown>)
			.__SOLANDER_NOTIFICATION_BRIDGE__ as {
			handleRealtimeFrame: (f: RealtimeNotificationFrame) => Promise<void>;
			requestPermission: () => Promise<boolean>;
		};
		expect(typeof bridge.handleRealtimeFrame).toBe("function");
		expect(typeof bridge.requestPermission).toBe("function");
	});

	it("buffers a deep-link when a local notification is tapped", async () => {
		lsStore.set("solander-server-url", "https://chat.example.com");
		registerNotificationBridge();
		expect(addListener).toHaveBeenCalled();
		await actionHandler?.({
			notification: { extra: { roomId: "room-7", eventId: "ev-7" } },
		});
		expect(ssStore.has("solander-pending-deep-link")).toBe(true);
		expect(consumePendingDeepLink()).toBe(
			"https://chat.example.com/room/room-7",
		);
		expect(consumePendingDeepLink()).toBeNull(); // consumed once
	});
});
