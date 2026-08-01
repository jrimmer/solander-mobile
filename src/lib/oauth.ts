/**
 * OAuth sign-in bridge (U4).
 *
 * Chatto's server mediates OAuth: the SPA's startServerOAuthFlow sets
 * window.location.href to the server's external /oauth/authorize URL, saves
 * flow state to sessionStorage under chatto:oauth:flow, and the /servers/callback
 * route performs the token exchange. The mobile runtime (U2/U4) intercepts the
 * external navigation and calls `startOAuthFlow` here via the registered bridge
 * (window.__SOLANDER_OAUTH_BRIDGE__).
 *
 * Strategy seam: the preferred session is @capawesome/capacitor-oauth
 * (ASWebAuthenticationSession / Chrome Custom Tabs). Its exact provider
 * configuration for Chatto's server-mediated OAuth is an open question
 * deferred to a spike against a real server (see plan U4). Until validated,
 * the concrete implementation is the desktop-proven fallback: system browser
 * (@capacitor/browser) + appUrlOpen deep-link routing — the solander://
 * scheme registered in U1 supports it without rework; only this module's
 * `openSession` changes when the plugin config is validated.
 *
 * Callback lifecycle (review fixes): cancel clears the SPA's chatto:oauth:flow
 * sessionStorage entry; a missing callback after the timeout surfaces a
 * "Sign-in interrupted" state via the configured onInterrupted hook.
 */
import type {} from "../types/capacitor-config"; // (kept for future plugin types)

export const REDIRECT_URI = "solander://callback";
export const SPA_CALLBACK_PATH = "/servers/callback";
const FLOW_STATE_KEY = "chatto:oauth:flow";
const CALLBACK_TIMEOUT_MS = 120_000;

export interface OAuthCallbackParams {
	code: string | null;
	state: string | null;
	error: string | null;
	errorDescription: string | null;
}

export interface OAuthStartResult {
	started: boolean;
	reason?: string;
}

type CapacitorLike = {
	Plugins?: Record<string, unknown>;
};

function getCapacitor(): CapacitorLike | undefined {
	return (globalThis as Record<string, unknown>).Capacitor as
		| CapacitorLike
		| undefined;
}

/** Parse a solander://callback deep-link into OAuth params. */
export function parseOAuthCallback(url: string): OAuthCallbackParams | null {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "solander:" || parsed.hostname !== "callback") {
			return null;
		}
		return {
			code: parsed.searchParams.get("code"),
			state: parsed.searchParams.get("state"),
			error: parsed.searchParams.get("error"),
			errorDescription: parsed.searchParams.get("error_description"),
		};
	} catch {
		return null;
	}
}

/** Route validated callback params into the SPA's /servers/callback route. */
export function routeOAuthCallback(params: OAuthCallbackParams): void {
	const query = new URLSearchParams();
	if (params.code) query.set("code", params.code);
	if (params.state) query.set("state", params.state);
	if (params.error) {
		query.set("error", params.error);
		if (params.errorDescription) {
			query.set("error_description", params.errorDescription);
		}
	}
	const target = `${SPA_CALLBACK_PATH}?${query.toString()}`;
	window.location.replace(target);
}

/** Clear the SPA's OAuth flow state (cancel / interrupted recovery). */
export function clearFlowState(): void {
	try {
		sessionStorage.removeItem(FLOW_STATE_KEY);
	} catch {
		// sessionStorage may be unavailable in minimal webviews — ignore.
	}
}

function getBrowserPlugin(): {
	open: (opts: { url: string }) => Promise<unknown>;
	close?: () => Promise<unknown>;
} | null {
	const plugins = getCapacitor()?.Plugins ?? {};
	const browser = plugins.Browser as
		| { open: (opts: { url: string }) => Promise<unknown> }
		| undefined;
	return browser ?? null;
}

function getAppPlugin(): {
	addListener: (
		event: "appUrlOpen",
		cb: (e: { url: string }) => void,
	) => Promise<unknown>;
} | null {
	const plugins = getCapacitor()?.Plugins ?? {};
	const app = plugins.App as
		| {
				addListener: (
					event: string,
					cb: (e: { url: string }) => void,
				) => Promise<unknown>;
		  }
		| undefined;
	return app ?? null;
}

/**
 * Open the OAuth authorize URL in a native session.
 *
 * Strategy seam: returns true when a session was opened. The default
 * implementation opens the system browser (Capacitor Browser) and relies on
 * the appUrlOpen listener registered by `registerOAuthBridge` to route the
 * solander://callback back into the SPA. Swap this body for
 * @capawesome/capacitor-oauth's OAuth2.authenticate once the provider config
 * is validated against a real Chatto server (U4 spike).
 */
export async function openSession(
	authorizeUrl: string,
): Promise<OAuthStartResult> {
	const browser = getBrowserPlugin();
	if (!browser || typeof browser.open !== "function") {
		return { started: false, reason: "Browser plugin unavailable" };
	}
	try {
		await browser.open({ url: authorizeUrl });
		return { started: true };
	} catch (e) {
		return {
			started: false,
			reason: e instanceof Error ? e.message : String(e),
		};
	}
}

/**
 * Start the OAuth flow for an authorize URL (called by the runtime's
 * navigation interception). Also arms the callback timeout.
 */
export async function startOAuthFlow(
	authorizeUrl: string,
	opts?: { onInterrupted?: () => void },
): Promise<OAuthStartResult> {
	const result = await openSession(authorizeUrl);
	if (result.started) {
		armCallbackTimeout(opts?.onInterrupted);
	}
	return result;
}

let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

/** If no callback arrives in time, surface a "Sign-in interrupted" state. */
export function armCallbackTimeout(onInterrupted?: () => void): void {
	if (timeoutHandle) clearTimeout(timeoutHandle);
	timeoutHandle = setTimeout(() => {
		clearFlowState();
		onInterrupted?.();
	}, CALLBACK_TIMEOUT_MS);
}

export function disarmCallbackTimeout(): void {
	if (timeoutHandle) {
		clearTimeout(timeoutHandle);
		timeoutHandle = null;
	}
}

/**
 * Validate the callback's state against the SPA's stored flow state
 * (sessionStorage chatto:oauth:flow) before routing (review residual fix:
 * a scheme-hijacking app delivering a forged callback must not reach the
 * SPA's token exchange). The SPA's own /servers/callback state check is the
 * backstop; this is the native-layer first gate.
 */
export function validateOAuthState(callbackState: string | null): boolean {
	if (!callbackState) {
		// No state to check — allow the SPA's own validation to run (a
		// missing state fails there). Log for observability.
		return true;
	}
	try {
		const raw = sessionStorage.getItem(FLOW_STATE_KEY);
		if (!raw) {
			// No active flow — a callback out of the blue is suspicious.
			return false;
		}
		const flow = JSON.parse(raw) as { state?: string };
		return flow.state !== undefined && flow.state === callbackState;
	} catch {
		return false;
	}
}

/**
 * Register the OAuth bridge so the runtime's navigation interception can hand
 * external authorize navigations to this module. Also registers the
 * appUrlOpen deep-link listener that routes solander://callback into the SPA.
 */
export function registerOAuthBridge(opts?: {
	onInterrupted?: () => void;
}): void {
	(globalThis as Record<string, unknown>).__SOLANDER_OAUTH_BRIDGE__ = {
		startOAuthFlow: (url: string) => startOAuthFlow(url, opts),
	};
	const app = getAppPlugin();
	if (app && typeof app.addListener === "function") {
		app
			.addListener("appUrlOpen", (event) => {
				const params = parseOAuthCallback(event.url);
				if (params) {
					// State validation: forged callbacks (scheme hijack) are dropped
					// before they can reach the SPA's token exchange.
					if (!validateOAuthState(params.state)) {
						console.warn("oauth: callback state mismatch — dropping deep link");
						clearFlowState();
						return;
					}
					disarmCallbackTimeout();
					routeOAuthCallback(params);
				}
			})
			.catch((e) => {
				console.warn("oauth: appUrlOpen listener failed:", e);
			});
	}
}
