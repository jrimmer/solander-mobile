/**
 * Unit tests for src/lib/media.ts — the v1 media seam (all unsupported).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import {
	getPlatformCapability,
	getMic,
	getCamera,
	getScreen,
	joinRoom,
	mediaPlatform,
} from "./media";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("getPlatformCapability", () => {
	it("returns 'unsupported' on iOS", () => {
		vi.stubGlobal("Capacitor", { getPlatform: () => "ios" });
		expect(getPlatformCapability()).toBe("unsupported");
	});

	it("returns 'unsupported' on Android", () => {
		vi.stubGlobal("Capacitor", { getPlatform: () => "android" });
		expect(getPlatformCapability()).toBe("unsupported");
	});

	it("returns 'unsupported' even when the Capacitor global is absent", () => {
		expect(getPlatformCapability()).toBe("unsupported");
	});
});

describe("media functions throw unsupported in v1", () => {
	it("getMic throws", async () => {
		await expect(getMic()).rejects.toThrow(/not supported/);
	});

	it("getCamera throws", async () => {
		await expect(getCamera()).rejects.toThrow(/not supported/);
	});

	it("getScreen throws", async () => {
		await expect(getScreen()).rejects.toThrow(/not supported/);
	});

	it("joinRoom throws", async () => {
		await expect(
			joinRoom({ roomId: "r1", serverUrl: "https://chat.example.com" }),
		).rejects.toThrow(/not supported/);
	});

	it("the default platform implementation is uniformly unsupported", () => {
		expect(mediaPlatform.getPlatformCapability()).toBe("unsupported");
	});
});
