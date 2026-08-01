package main

import (
	"log"
	"net/http"
	"os"

	"github.com/jrimmer/solander-mobile/proxy/internal/api"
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
	handler := api.New(st, api.NoopSessionManager{}, apiKey)

	addr := ":" + port
	log.Printf("WS-Gateway proxy listening on %s", addr)
	if err := http.ListenAndServe(addr, handler.Routes()); err != nil {
		log.Fatal(err)
	}
}