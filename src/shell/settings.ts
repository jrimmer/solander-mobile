/**
 * Settings page logic (U12) — bundled to dist/settings.js.
 *
 * Reached via solander://settings (surfaced from the SPA). Lets the user:
 *  - configure the push proxy URL (https required; user-configured default)
 *  - configure the proxy API key (optional)
 *  - change the Chatto server (clears the server URL → boot guard re-routes
 *    to server-picker.html) — fixes the otherwise permanent first-run lock-in
 */
import {
	getProxyUrl,
	setProxyUrl,
	getProxyApiKey,
	setProxyApiKey,
	clearServerUrl,
} from "../lib/config";

const proxyInput = document.getElementById(
	"proxy-url",
) as HTMLInputElement | null;
const keyInput = document.getElementById(
	"proxy-api-key",
) as HTMLInputElement | null;
const form = document.getElementById("settings-form") as HTMLFormElement | null;
const errorEl = document.getElementById("error") as HTMLDivElement | null;
const statusEl = document.getElementById("status") as HTMLDivElement | null;
const changeServerBtn = document.getElementById(
	"change-server",
) as HTMLButtonElement | null;

function showError(msg: string) {
	if (!errorEl) return;
	errorEl.textContent = msg;
	errorEl.classList.add("visible");
	statusEl?.classList.remove("visible");
}

function showStatus(msg: string) {
	if (!statusEl) return;
	statusEl.textContent = msg;
	statusEl.classList.add("visible");
	errorEl?.classList.remove("visible");
}

async function load() {
	try {
		const proxyUrl = await getProxyUrl();
		if (proxyInput && proxyUrl) proxyInput.value = proxyUrl;
		const key = await getProxyApiKey();
		if (keyInput && key) keyInput.value = key;
	} catch (e) {
		console.error("settings: load failed:", e);
	}
}

if (form) {
	form.addEventListener("submit", async (e) => {
		e.preventDefault();
		errorEl?.classList.remove("visible");
		statusEl?.classList.remove("visible");

		if (!proxyInput) return;
		const raw = proxyInput.value.trim();
		if (!raw) {
			showError(
				"Enter a proxy URL to enable push, or clear the field to disable it.",
			);
			return;
		}
		let parsed: URL;
		try {
			parsed = new URL(raw);
		} catch {
			showError("Invalid proxy URL.");
			return;
		}
		// HTTPS required: token-bearing registration must not travel cleartext.
		if (parsed.protocol !== "https:") {
			showError("The proxy URL must start with https://");
			return;
		}

		try {
			await setProxyUrl(parsed.toString().replace(/\/+$/, ""));
			if (keyInput && keyInput.value.trim()) {
				await setProxyApiKey(keyInput.value.trim());
			}
			showStatus("Saved. Push registration will use this proxy.");
		} catch (err) {
			console.error("settings: save failed:", err);
			showError("Could not save settings (Keychain error).");
		}
	});
}

changeServerBtn?.addEventListener("click", async () => {
	try {
		await clearServerUrl();
		localStorage.removeItem("solander-server-url");
		window.location.replace("server-picker.html");
	} catch (e) {
		console.error("settings: change-server failed:", e);
		showError("Could not clear the server URL.");
	}
});

void load();
