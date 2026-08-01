/**
 * Server-picker page logic — bundled by build-runtime.mjs into
 * dist/server-picker.js (esbuild resolves the ../lib/config import; the
 * page loads it as an ES module, which the webview supports for shell files).
 *
 * Validation policy (U3):
 *   - HTTPS required (iOS ATS + Android API 28+ cleartext policy block
 *     plain http:// from the native HTTP stack and the WebView; token-bearing
 *     flows must not travel cleartext)
 *   - SSRF guard: reject loopback/private/link-local addresses at entry time
 *   - Loading state: submit disabled while setServerUrl persists to Keychain
 *   - Keychain failure surfaces as an inline field error
 */
import { setServerUrl } from "../lib/config";

const input = document.getElementById("server-url") as HTMLInputElement | null;
const form = document.getElementById("server-form") as HTMLFormElement | null;
const errorEl = document.getElementById("error") as HTMLDivElement | null;
const spinner = document.getElementById("spinner") as HTMLDivElement | null;
const submitBtn = document.getElementById("submit-btn") as HTMLButtonElement | null;

function setLoading(loading: boolean) {
	if (!submitBtn || !spinner || !input) return;
	submitBtn.disabled = loading;
	spinner.classList.toggle("visible", loading);
	input.disabled = loading;
}

function showError(msg: string) {
	if (!errorEl) return;
	errorEl.textContent = msg;
	errorEl.classList.add("visible");
}

function hideError() {
	if (!errorEl) return;
	errorEl.textContent = "";
	errorEl.classList.remove("visible");
}

function isPrivateHost(host: string): boolean {
	const h = host.toLowerCase();
	return (
		h === "localhost" ||
		h === "127.0.0.1" ||
		h === "0.0.0.0" ||
		h === "::1" ||
		h.endsWith(".localhost") ||
		h.startsWith("127.") ||
		h.startsWith("10.") ||
		h.startsWith("192.168.") ||
		/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(h) ||
		h.startsWith("169.254.") ||
		h.startsWith("::ffff:7f") // IPv4-mapped loopback
	);
}

if (form) {
	form.addEventListener("submit", async (e) => {
		e.preventDefault();
		hideError();

		if (!input) return;
		let url = input.value.trim();
		if (!url) {
			showError("Please enter a server URL.");
			return;
		}

		// Default to https:// when no protocol is given.
		if (!/^https?:\/\//i.test(url)) {
			url = "https://" + url;
			input.value = url;
		}

		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			showError("Invalid URL. Please enter a valid server address.");
			return;
		}
		if (parsed.protocol !== "https:") {
			showError(
				"HTTPS is required. Enter a server URL starting with https://",
			);
			return;
		}

		// SSRF guard: reject internal/loopback addresses at entry time.
		if (isPrivateHost(parsed.hostname)) {
			showError(
				"Internal/local addresses are not allowed. Enter a public server URL.",
			);
			return;
		}

		setLoading(true);

		try {
			// Persist the validated URL (strip trailing slashes).
			const normalized = url.replace(/\/+$/, "");
			await setServerUrl(normalized);

			// Also store in localStorage for the SPA's runtime getter.
			localStorage.setItem("solander-server-url", normalized);

			// Navigate to the SPA root (NOT /index.html — SvelteKit's router
			// rejects it with a 404 loop).
			window.location.assign("/");
		} catch (err) {
			console.error("Connection error:", err);
			showError(
				"Could not save the server URL (Keychain error). Check the URL and try again.",
			);
		} finally {
			setLoading(false);
		}
	});
}