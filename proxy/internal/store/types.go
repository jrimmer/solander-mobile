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
	DeviceToken       string    `json:"deviceToken"` // FCM or APNs token
	Platform          string    `json:"platform"`    // "fcm" | "apns"
	RegisteredAt      time.Time `json:"registeredAt"`
}

// Key returns the store key: one registration per (user, device).
func (r Registration) Key() string {
	return r.UserID + "\x00" + r.DeviceToken
}