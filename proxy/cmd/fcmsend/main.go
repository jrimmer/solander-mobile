// Command fcmsend sends a REAL push notification to a REAL FCM device token
// through the proxy's own fcm.Sender code path — the end-to-end verification
// of the push delivery chain (proxy → FCM → device).
//
// Usage:
//
//	cd proxy && FCM_CREDENTIALS_PATH=creds/firebase-service-account.json \
//	  go run ./cmd/fcmsend <device-token>
//
// Exit 0 = FCM accepted the message (HTTP 200); exit 1 = error.
package main

import (
	"fmt"
	"os"

	"github.com/jrimmer/solander-mobile/proxy/internal/chatto"
	"github.com/jrimmer/solander-mobile/proxy/internal/fcm"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: fcmsend <device-token>")
		os.Exit(1)
	}
	token := os.Args[1]

	path := os.Getenv("FCM_CREDENTIALS_PATH")
	if path == "" {
		path = "creds/firebase-service-account.json"
	}
	sender, err := fcm.NewSender(path)
	if err != nil {
		fmt.Fprintf(os.Stderr, "fcmsend: %v\n", err)
		os.Exit(1)
	}
	ev := &chatto.NotificationEvent{
		NotificationID: "e2e-verification",
		RoomID:         "e2e-room",
		EventID:        "e2e-event",
		AppBadge:       1,
	}
	if err := sender.Send(token, ev); err != nil {
		fmt.Fprintf(os.Stderr, "fcmsend FAILED: %v\n", err)
		os.Exit(1)
	}
	fmt.Println("fcmsend OK: FCM accepted the message for the device token")
}
