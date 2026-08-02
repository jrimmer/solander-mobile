// Live validation of the WS-Gateway proxy client against a real Chatto
// server (the U10 entry gate). Connects as the user, verifies the
// hello+subscribe_events handshake, the projection stream start, and the
// viewer_upsert identity binding — for real.
//
// Usage:
//
//	./livegate -server http://localhost:4000 -token cht_... -user U1sBDKukEjhs1Xt
package main

import (
	"flag"
	"log"
	"time"

	"github.com/jrimmer/solander-mobile/proxy/internal/chatto"
	"github.com/jrimmer/solander-mobile/proxy/internal/store"
)

func main() {
	server := flag.String("server", "http://localhost:4000", "Chatto server URL")
	token := flag.String("token", "", "bearer token")
	userID := flag.String("user", "", "claimed user id")
	watch := flag.Duration("watch", 20*time.Second, "how long to watch the projection")
	flag.Parse()
	if *token == "" || *userID == "" {
		log.Fatal("--token and --user are required")
	}

	dispatch := &chatto.Dispatcher{
		// Log instead of sending: the entry gate verifies transport, not FCM.
		FCM: chatto.SenderFunc(func(deviceToken string, ev *chatto.NotificationEvent) error {
			log.Printf(">>> PUSH DISPATCH to %s: %+v", deviceToken, ev)
			return nil
		}),
		Registry: func(uid string) []chatto.Device {
			return []chatto.Device{{Platform: "fcm", DeviceToken: "live-device-1"}}
		},
	}

	authFailures := make(chan error, 4)
	chatto.OnAuthFailure = func(userID, serverURL string, err error) {
		log.Printf("!!! AUTH FAILURE: %s @ %s: %v", userID, serverURL, err)
		select {
		case authFailures <- err:
		default:
		}
	}

	reg := &store.Registration{
		UserID:            *userID,
		ServerURL:         *server,
		ChattoBearerToken: *token,
		DeviceToken:       "live-device-1",
		Platform:          "fcm",
	}

	mgr := chatto.NewManager(dispatch, log.Default())
	if err := mgr.EnsureSession(reg); err != nil {
		log.Fatalf("dial failed: %v", err)
	}

	log.Printf("connected to %s as %s — watching projection for %s...", *server, *userID, *watch)
	select {
	case err := <-authFailures:
		log.Fatalf("AUTH FAILURE within window: %v", err)
	case <-time.After(*watch):
		log.Printf("OK: connection survived %s without auth failure (identity binding held)", *watch)
	}
	_ = mgr.CloseSession(reg.DeviceToken)
	log.Println("done")
}
