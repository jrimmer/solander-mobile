/**
 * Minimal structural type for the Capacitor configuration object.
 *
 * Offline stand-in: `@capacitor/cli` (which exports the canonical
 * `CapacitorConfig` type) is not installed in this environment yet.
 * The shape below mirrors the subset capacitor.config.ts uses. When
 * `@capacitor/cli` is installed (network available), switch the import
 * in capacitor.config.ts back to `@capacitor/cli` and delete this file.
 */
export interface CapacitorConfig {
	appId: string;
	appName: string;
	webDir: string;
	plugins?: Record<string, Record<string, unknown> | boolean>;
}
