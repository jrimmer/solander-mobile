package main

import (
	"log"
	"net/http"
	"os"
	"time"

	"github.com/jrimmer/solander-mobile/proxy/internal/api"
	"github.com/jrimmer/solander-mobile/proxy/internal/apns"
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
//	FCM_CREDENTIALS_PATH    Firebase service account JSON (U10 FCM sender)
//	APNS_KEY_PATH           APNs .p8 key (U10 APNs sender)
//	APNS_KEY_ID             APNs key id
//	APNS_TEAM_ID            Apple team id
//	APNS_TOPIC              app bundle id (default com.solander.mobile)
func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	apiKey := os.Getenv("PROXY_API_KEY")

	st := store.New()

	// Push senders: FCM requires a Firebase service account; APNs requires the
	// .p8 auth key. Each is optional — a proxy without credentials simply
	// holds registrations (v1 dev mode logs sends).
	dispatch := &chatto.Dispatcher{
		Registry: func(userID string) []chatto.Device {
			regs := st.ListByUser(userID)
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
	if cfg := apnsConfig(); cfg != nil {
		sender, err := apns.NewSender(*cfg)
		if err != nil {
			log.Printf("warning: APNs sender disabled: %v", err)
		} else {
			dispatch.APNs = sender
		}
	}

	sessions := chatto.NewManager(dispatch, log.Default())

	// Invalid device tokens (uninstall) remove the registration AND close the
	// WS session (review fix — the store entry and the live session must not
	// diverge).
	chatto.SetSendErrorHook(func(dev chatto.Device, err error) {
		if chatto.IsInvalidToken(err) {
			if st.RemoveByDeviceToken(dev.DeviceToken) {
				log.Printf("removed registration for invalid token %s…%s",
					dev.DeviceToken[:min(4, len(dev.DeviceToken))],
					dev.DeviceToken[max(0, len(dev.DeviceToken)-4):])
			}
			_ = sessions.CloseSession(dev.DeviceToken)
		}
	})

	// Terminal WS auth failures (expired/revoked Chatto bearer token) drop the
	// registration instead of retrying with a dead token.
	chatto.OnAuthFailure = func(key string, err error) {
		log.Printf("dropping registration %q after auth failure: %v", key, err)
		for _, reg := range st.All() {
			if reg.Key() == key {
				st.RemoveByDeviceToken(reg.DeviceToken)
				return
			}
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
			for _, reg := range st.RemoveExpired(time.Now()) {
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

func apnsConfig() *apns.Config {
	if os.Getenv("APNS_KEY_PATH") == "" ||
		os.Getenv("APNS_KEY_ID") == "" ||
		os.Getenv("APNS_TEAM_ID") == "" {
		return nil
	}
	return &apns.Config{
		KeyPath: os.Getenv("APNS_KEY_PATH"),
		KeyID:   os.Getenv("APNS_KEY_ID"),
		TeamID:  os.Getenv("APNS_TEAM_ID"),
		Topic:   os.Getenv("APNS_TOPIC"),
	}
}
