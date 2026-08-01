// Command fcmcheck verifies the proxy's FCM credential end-to-end without a
// device: it loads the Firebase service-account JSON (FCM_CREDENTIALS_PATH or
// proxy/creds/firebase-service-account.json), mints an OAuth2 access token via
// the sender's RFC 7523 JWT-bearer flow, and POSTs one message to the FCM v1
// API with a deliberately-invalid device token.
//
// Verdict:
//   - "credential OK"  — FCM returned INVALID_ARGUMENT (invalid registration
//     token), which is the expected response for the fake token and PROVES the
//     service-account auth chain works (JWT signing + token endpoint + auth).
//   - "credential BROKEN" — 401/403/UNAUTHENTICATED/UNAUTHORIZED: the service
//     account cannot authenticate (bad key, wrong scope, clock skew...).
//   - any other non-2xx — surfaced verbatim for inspection.
//
// Usage:
//
//	cd proxy && go run ./cmd/fcmcheck
//
// Exit 0 = credential chain verified; exit 1 = broken or unexpected.
package main

import (
	"fmt"
	"os"
	"strings"

	"github.com/jrimmer/solander-mobile/proxy/internal/chatto"
	"github.com/jrimmer/solander-mobile/proxy/internal/fcm"
)

func main() {
	path := os.Getenv("FCM_CREDENTIALS_PATH")
	if path == "" {
		path = "creds/firebase-service-account.json"
	}
	if _, err := os.Stat(path); err != nil {
		fmt.Fprintf(os.Stderr, "fcmcheck: cannot read service account at %s: %v\n", path, err)
		os.Exit(1)
	}
	sender, err := fcm.NewSender(path)
	if err != nil {
		fmt.Fprintf(os.Stderr, "fcmcheck: %v\n", err)
		os.Exit(1)
	}
	// Deliberately invalid token: a real FCM token is ~150 chars of base64url.
	ev := &chatto.NotificationEvent{
		NotificationID: "fcmcheck-probe",
		RoomID:         "fcmcheck-room",
		EventID:        "fcmcheck-event",
		AppBadge:       0,
	}
	err = sender.Send("fcmcheck-invalid-device-token-probe", ev)
	if err == nil {
		// FCM accepted a bogus token — extremely unexpected.
		fmt.Println("UNEXPECTED: FCM accepted the invalid probe token (this should not happen)")
		os.Exit(1)
	}
	msg := err.Error()
	lower := strings.ToLower(msg)
	switch {
	case strings.Contains(lower, "invalid_argument"), strings.Contains(lower, "unregistered"),
		strings.Contains(lower, "registration token"):
		fmt.Printf("CREDENTIAL OK: service account authenticated against FCM v1 API.\n")
		fmt.Printf("(expected rejection of the fake probe token: %s)\n", msg)
	case strings.Contains(lower, "401"), strings.Contains(lower, "403"),
		strings.Contains(lower, "unauthenticated"), strings.Contains(lower, "unauthorized"),
		strings.Contains(lower, "invalid_grant"), strings.Contains(lower, "token endpoint"):
		fmt.Printf("CREDENTIAL BROKEN: %s\n", msg)
		fmt.Println("Check: FCM_CREDENTIALS_PATH points at a service-account JSON for the")
		fmt.Println("same project as google-services.json; clock skew; key not revoked.")
		os.Exit(1)
	default:
		fmt.Printf("UNEXPECTED FCM RESPONSE: %s\n", msg)
		os.Exit(1)
	}
}
