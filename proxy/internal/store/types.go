package store

import "time"

// Registration is a per-device push registration held by the WS-Gateway.
//
// Security posture (v1, documented in the plan's Key Technical Decisions):
// the Chatto bearer token is stored in PLAINTEXT in the in-memory store —
// accepted as a v1 constraint (the proxy holds it to authenticate as the
// user on the realtime WS). At-rest protection (e.g. SQLCipher or an
// OS-keychain-backed encryption) is specified for the SQLite persistence
// follow-up, along with token revocation on WS auth failure (U10).
type Registration struct {
	UserID            string    `json:"userID"`
	ServerURL         string    `json:"serverURL"`
	ChattoBearerToken string    `json:"chattoBearerToken"`
	DeviceToken       string    `json:"deviceToken"` // FCM token (both platforms)
	Platform          string    `json:"platform"`    // "fcm" (informational; FCM-unified)
	RegisteredAt      time.Time `json:"registeredAt"`
	// ExpiresAt is the TTL backstop (review residual fix): a registration the
	// app never re-registers (uninstall, lost token, dead client) is swept by
	// the proxy instead of holding a live Chatto WS forever.
	ExpiresAt time.Time `json:"expiresAt"`
}

// TTL for registrations; the app re-registers on every launch and on token
// refresh, so 14 days is far longer than any healthy re-registration cycle.
const RegistrationTTL = 14 * 24 * time.Hour

// Expired reports whether the registration is past its TTL.
func (r Registration) Expired(now time.Time) bool {
	return now.After(r.ExpiresAt)
}

// Key returns the store key: one registration per (user, device).
func (r Registration) Key() string {
	return r.UserID + "\x00" + r.DeviceToken
}
