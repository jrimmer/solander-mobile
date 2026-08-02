package main

import (
	"encoding/hex"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/jrimmer/solander-mobile/proxy/internal/api"
	"github.com/jrimmer/solander-mobile/proxy/internal/chatto"
	"github.com/jrimmer/solander-mobile/proxy/internal/fcm"
	"github.com/jrimmer/solander-mobile/proxy/internal/store"
)

// WS-Gateway push proxy entry point (U9).
//
// Config via env:
//
//	PORT                    HTTP listen port (default 8080)
//	PROXY_API_KEY           shared secret for the registration API
//	FCM_CREDENTIALS_PATH    Firebase service account JSON (FCM-unified sender)
//	DB_PATH                 SQLite database file (default solander-proxy.db;
//	                        ":memory:" for an ephemeral in-memory store)
//	PROXY_DB_KEY            hex-encoded 32-byte AES-256 key; when set, Chatto
//	                        bearer tokens are ENCRYPTED AT REST in the DB.
//	                        When unset, tokens are stored in plaintext (dev
//	                        only — log a warning).
//
// Push architecture (Path B / FCM-unified): the proxy talks ONLY to FCM.
// Android devices receive natively; iOS devices register FCM tokens and FCM
// relays to APNs using the APNs .p8 key uploaded in the Firebase console. No
// APNs integration exists in the proxy itself.
//
// Scaling posture: one WS per (user, server) — sessions are deduplicated so
// a user's N devices share a single Chatto socket and the Dispatcher fans
// each event out to all N FCM tokens. See proxy/README.md §Scaling.
func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	apiKey := os.Getenv("PROXY_API_KEY")

	dbPath := os.Getenv("DB_PATH")
	if dbPath == "" {
		dbPath = "solander-proxy.db"
	}
	dbKey, err := parseDBKey(os.Getenv("PROXY_DB_KEY"))
	if err != nil {
		log.Fatalf("PROXY_DB_KEY: %v", err)
	}
	st, err := store.Open(dbPath, dbKey)
	if err != nil {
		log.Fatalf("store: %v", err)
	}
	defer st.Close()
	if dbKey == nil && dbPath != ":memory:" {
		log.Println("warning: PROXY_DB_KEY is not set — Chatto bearer tokens are stored in PLAINTEXT at rest")
	}

	// Push sender: FCM requires a Firebase service account. The sender is
	// optional — a proxy without credentials simply holds registrations (v1
	// dev mode logs sends).
	dispatch := &chatto.Dispatcher{
		Registry: func(userID string) []chatto.Device {
			regs, err := st.ListByUser(userID)
			if err != nil {
				log.Printf("dispatch: list registrations for %s: %v", userID, err)
				return nil
			}
			devices := make([]chatto.Device, 0, len(regs))
			for _, reg := range regs {
				devices = append(devices, chatto.Device{
					Platform:    reg.Platform,
					DeviceToken: reg.DeviceToken,
				})
			}
			return devices
		},
	}

	if path := os.Getenv("FCM_CREDENTIALS_PATH"); path != "" {
		sender, err := fcm.NewSender(path)
		if err != nil {
			log.Printf("warning: FCM sender disabled: %v", err)
		} else {
			dispatch.FCM = sender
		}
	}

	sessions := chatto.NewManager(dispatch, log.Default())

	// Invalid device tokens (uninstall) remove the registration AND close the
	// WS session (review fix — the store entry and the live session must not
	// diverge). With session dedup, CloseSession detaches the dead device and
	// keeps the shared WS for the user's other devices.
	chatto.SetSendErrorHook(func(dev chatto.Device, err error) {
		if chatto.IsInvalidToken(err) {
			ok, rerr := st.RemoveByDeviceToken(dev.DeviceToken)
			if rerr != nil {
				log.Printf("remove invalid token %s: %v", dev.DeviceToken, rerr)
				return
			}
			if ok {
				log.Printf("removed registration for invalid token %s…%s",
					dev.DeviceToken[:min(4, len(dev.DeviceToken))],
					dev.DeviceToken[max(0, len(dev.DeviceToken)-4):])
			}
			_ = sessions.CloseSession(dev.DeviceToken)
		}
	})

	// Terminal WS auth failures (expired/revoked Chatto bearer token) drop the
	// whole (user, server) session instead of retrying with a dead token —
	// every device of that pair is dead, so all its registrations go.
	chatto.OnAuthFailure = func(userID, serverURL string, err error) {
		log.Printf("dropping session %s @ %s after auth failure: %v", userID, serverURL, err)
		if regs, rerr := st.RemoveByUserServer(userID, serverURL); rerr == nil {
			for _, reg := range regs {
				_ = sessions.CloseSession(reg.DeviceToken)
			}
		} else {
			log.Printf("remove by user+server %s @ %s: %v", userID, serverURL, rerr)
		}
	}

	if apiKey == "" {
		log.Println("warning: PROXY_API_KEY is not set — registration API is UNAUTHENTICATED (fail-open; set a key for any non-local deployment)")
	}

	handler := api.New(st, sessions, apiKey)

	// TTL backstop (review residual fix): sweep expired registrations hourly
	// so a dead client (uninstall, lost token) does not hold a Chatto WS and
	// its bearer token forever.
	go func() {
		ticker := time.NewTicker(time.Hour)
		defer ticker.Stop()
		for range ticker.C {
			expired, err := st.RemoveExpired(time.Now())
			if err != nil {
				log.Printf("TTL sweep failed: %v", err)
				continue
			}
			for _, reg := range expired {
				log.Printf("swept expired registration for device %s…%s",
					reg.DeviceToken[:min(4, len(reg.DeviceToken))],
					reg.DeviceToken[max(0, len(reg.DeviceToken)-4):])
				_ = sessions.CloseSession(reg.DeviceToken)
			}
		}
	}()

	addr := ":" + port
	log.Printf("WS-Gateway proxy listening on %s", addr)
	if err := http.ListenAndServe(addr, handler.Routes()); err != nil {
		log.Fatal(err)
	}
}

// parseDBKey decodes PROXY_DB_KEY: a hex-encoded 32-byte AES-256 key. Empty
// returns a nil key (plaintext at rest, dev).
func parseDBKey(s string) ([]byte, error) {
	if s == "" {
		return nil, nil
	}
	b, err := hex.DecodeString(s)
	if err != nil {
		return nil, err
	}
	if len(b) != 32 {
		return nil, os.ErrInvalid
	}
	return b, nil
}
