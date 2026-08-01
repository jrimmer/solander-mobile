/**
 * Voice/media abstraction seam (U7).
 *
 * v1 throws "unsupported" everywhere — voice/video (LiveKit WebRTC) is
 * deferred to a follow-up plan. Mobile WebViews are viable for WebRTC
 * (iOS WKWebView getUserMedia since 14.3; Android onPermissionRequest),
 * unlike desktop Linux WebKitGTK, so this seam keeps the call sites stable
 * for the LiveKit integration without shipping any media code in v1.
 *
 * Per review: iOS usage descriptions and Android CAMERA/RECORD_AUDIO
 * permissions are NOT declared in v1 (no code path exercises them, and
 * unused permission declarations invite store-review friction); they land
 * with the LiveKit follow-up. The CSP `media-src` allowance is already in
 * capacitor.config.ts.
 */

export type PlatformCapability =
	| "supported"
	| "unsupported"
	| "not-permitted";

export interface MediaPlatform {
	/** Whether this platform can run WebRTC in v1 (always false today). */
	getPlatformCapability(): PlatformCapability;
	/** Acquire the microphone stream — throws unsupported in v1. */
	getMic(): Promise<MediaStream>;
	/** Acquire the camera stream — throws unsupported in v1. */
	getCamera(): Promise<MediaStream>;
	/** Acquire the screen-share stream — throws unsupported in v1. */
	getScreen(): Promise<MediaStream>;
	/** Join a voice/video room — throws unsupported in v1. */
	joinRoom(opts: { roomId: string; serverUrl: string }): Promise<void>;
}

class UnsupportedMediaPlatform implements MediaPlatform {
	getPlatformCapability(): PlatformCapability {
		return "unsupported";
	}

	async getMic(): Promise<MediaStream> {
		throw unsupportedError("getMic");
	}

	async getCamera(): Promise<MediaStream> {
		throw unsupportedError("getCamera");
	}

	async getScreen(): Promise<MediaStream> {
		throw unsupportedError("getScreen");
	}

	async joinRoom(_opts: { roomId: string; serverUrl: string }): Promise<void> {
		throw unsupportedError("joinRoom");
	}
}

function unsupportedError(feature: string): Error {
	return new Error(
		`${feature} is not supported in Solander Mobile v1 (voice/video arrives with the LiveKit follow-up).`,
	);
}

export function getPlatformCapability(): PlatformCapability {
	// v1 returns 'unsupported' uniformly. The platform is detected via the
	// Capacitor global (Capacitor.getPlatform) so the LiveKit follow-up can
	// branch here without changing the call sites.
	const capacitor = (globalThis as Record<string, unknown>).Capacitor as
		| { getPlatform?: () => string }
		| undefined;
	if (typeof capacitor?.getPlatform === "function") {
		void capacitor.getPlatform();
	}
	return "unsupported";
}

export async function getMic(): Promise<MediaStream> {
	throw unsupportedError("getMic");
}

export async function getCamera(): Promise<MediaStream> {
	throw unsupportedError("getCamera");
}

export async function getScreen(): Promise<MediaStream> {
	throw unsupportedError("getScreen");
}

export async function joinRoom(_opts: {
	roomId: string;
	serverUrl: string;
}): Promise<void> {
	throw unsupportedError("joinRoom");
}

// Default platform implementation — all unsupported in v1.
export const mediaPlatform: MediaPlatform = new UnsupportedMediaPlatform();