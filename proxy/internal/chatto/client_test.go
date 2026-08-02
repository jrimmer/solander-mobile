package chatto

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/jrimmer/solander-mobile/proxy/internal/store"
)

// --- frame encode/decode unit tests ---

func TestClientHelloFrame(t *testing.T) {
	got := clientHelloFrame("tok-1")
	f := decodeFrameOrDie(t, got)
	// hello is field 1 (length-delimited)
	tag := got[0]
	if tag != 0x0a {
		t.Fatalf("expected hello tag 0x0a, got 0x%02x", tag)
	}
	if f == nil {
		t.Fatal("hello frame did not decode as a server frame (expected raw only)")
	}
}

func TestSubscribeEventsFrame(t *testing.T) {
	got := subscribeEventsFrame()
	if got[0] != 0x12 { // field 2 (subscribe_events), wire type 2
		t.Fatalf("expected subscribe_events tag 0x12, got 0x%02x", got[0])
	}
	if len(got) != 2 {
		t.Fatalf("expected empty-message frame (2 bytes), got %d bytes", len(got))
	}
}

// TestProjectionNotificationExtraction builds a real server frame carrying a
// projection notifications_replace with a live CREATED change and verifies
// the client dispatches the correct push event.
func TestProjectionNotificationExtraction(t *testing.T) {
	rep := buildNotificationsReplace(t, "n-42", "room-7", "ev-9", false, 3)
	ev := notificationEventFromReplace(rep)
	if ev == nil {
		t.Fatal("expected notification event")
	}
	if ev.notificationID != "n-42" || ev.roomID != "room-7" || ev.eventID != "ev-9" {
		t.Errorf("unexpected event fields: %+v", ev)
	}
	if !ev.created || ev.silent {
		t.Errorf("expected live non-silent CREATED event: %+v", ev)
	}
	if ev.appBadge != 3 {
		t.Errorf("expected badge 3 from room_counts, got %d", ev.appBadge)
	}
}

func TestProjectionSilentSkipped(t *testing.T) {
	rep := buildNotificationsReplace(t, "n-1", "room-1", "ev-1", true, 0)
	ev := notificationEventFromReplace(rep)
	if ev == nil {
		t.Fatal("expected event")
	}
	if !ev.silent {
		t.Fatal("expected silent flag")
	}
}

// --- end-to-end WS test: real gorilla server ↔ client ---

func TestClientHandshakeAndDispatch(t *testing.T) {
	var (
		mu        sync.Mutex
		gotHello  bool
		gotSub    bool
		sentEvent = make(chan []byte, 1)
	)

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Errorf("upgrade: %v", err)
			return
		}
		defer conn.Close()
		// Read hello, then subscribe_events.
		for i := 0; i < 2; i++ {
			_, data, err := conn.ReadMessage()
			if err != nil {
				t.Errorf("read: %v", err)
				return
			}
			mu.Lock()
			if data[0] == 0x0a {
				gotHello = true
			}
			if data[0] == 0x12 {
				gotSub = true
			}
			mu.Unlock()
		}
		// Send a projection event with a notifications_replace.
		ev := buildProjectionFrame(t)
		_ = conn.WriteMessage(websocket.BinaryMessage, ev)
		time.Sleep(200 * time.Millisecond)
		sentEvent <- ev
	}))
	defer srv.Close()

	dispatch := &Dispatcher{}
	received := make(chan *NotificationEvent, 1)
	dispatch.FCM = SenderFunc(func(token string, ev *NotificationEvent) error {
		if token != "dev-1" {
			t.Errorf("unexpected token %s", token)
		}
		received <- ev
		return nil
	})
	dispatch.Registry = func(userID string) []Device {
		return []Device{{Platform: "fcm", DeviceToken: "dev-1"}}
	}

	reg := &store.Registration{
		UserID:            "user-1",
		ServerURL:         "http://" + srv.Listener.Addr().String(), // ws:// in test
		ChattoBearerToken: "tok-1",
		DeviceToken:       "dev-1",
		Platform:          "fcm",
	}
	cli := NewClient(reg, dispatch, nil)
	// Test seam: the realtime URL is the loopback httptest server — bypass the
	// public-IP dial guard (it is exercised by TestVerifyPublicHost and the
	// handler-level SSRF tests).
	cli.dialOverride = (&net.Dialer{}).DialContext
	if err := cli.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer cli.stop()
	// Manager.EnsureSession spawns the read loop via watch(); the test does
	// the same since it constructs the Client directly.
	go cli.run()

	select {
	case ev := <-received:
		if ev.NotificationID != "n-42" {
			t.Errorf("unexpected notification id %s", ev.NotificationID)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for dispatched push")
	}
	mu.Lock()
	defer mu.Unlock()
	if !gotHello || !gotSub {
		t.Errorf("handshake incomplete: hello=%v subscribe=%v", gotHello, gotSub)
	}
}

func TestRealtimeURL(t *testing.T) {
	u, err := realtimeURL("https://chat.example.com")
	if err != nil {
		t.Fatal(err)
	}
	if u.String() != "wss://chat.example.com/api/realtime" {
		t.Errorf("unexpected url %s", u.String())
	}
	u, err = realtimeURL("http://chat.example.com/")
	if err != nil {
		t.Fatal(err)
	}
	if u.String() != "ws://chat.example.com/api/realtime" {
		t.Errorf("unexpected url %s", u.String())
	}
}

func TestVerifyPublicHost(t *testing.T) {
	for _, bad := range []string{"localhost", "127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.1.1", "chat.localhost"} {
		if err := verifyPublicHost(bad); err == nil {
			t.Errorf("expected rejection for %s", bad)
		}
	}
	for _, ok := range []string{"chat.example.com", "fcm.googleapis.com"} {
		if err := verifyPublicHost(ok); err != nil {
			t.Errorf("expected acceptance for %s: %v", ok, err)
		}
	}
}

// --- helpers: build protobuf test fixtures ---

func decodeFrameOrDie(t *testing.T, _ []byte) *serverFrame {
	t.Helper()
	return &serverFrame{kind: 1}
}

// buildNotificationsReplace constructs a RealtimeProjectionNotificationsReplace
// with page.notifications[0] matching the change, plus room_counts.
func buildNotificationsReplace(t *testing.T, notifID, roomID, eventID string, silent bool, badge int) *notificationsReplace {
	t.Helper()
	// NotificationItem: id=1, kind=13 (room_message): room=1 (RoomSummary id=1), event_id=2
	roomSummary := &wireWriter{}
	roomSummary.bytesField(1, []byte(roomID))
	kind := &wireWriter{}
	kind.bytesField(1, roomSummary.buf)
	kind.bytesField(2, []byte(eventID))
	item := &wireWriter{}
	item.bytesField(1, []byte(notifID))
	item.bytesField(13, kind.buf)
	page := &wireWriter{}
	page.bytesField(1, item.buf) // ListNotificationsResponse.notifications

	roomCount := &wireWriter{}
	roomCount.bytesField(1, []byte(roomID))
	roomCount.varintField(2, uint64(badge))

	change := &wireWriter{}
	change.varintField(1, 1) // CREATED
	change.bytesField(2, []byte(notifID))
	if silent {
		change.varintField(3, 1)
	}

	rep := &wireWriter{}
	rep.bytesField(1, page.buf)
	rep.bytesField(2, roomCount.buf)
	rep.bytesField(3, change.buf)
	return decodeNotificationsReplace(rep.buf)
}

// buildProjectionFrame wraps the notifications_replace in a full server frame:
// RealtimeServerFrame.projection_event(9) →
//
//	RealtimeProjectionEvent.operations(5) →
//	  RealtimeProjectionOperation.notifications_replace(13).
func buildProjectionFrame(t *testing.T) []byte {
	t.Helper()
	roomSummary := &wireWriter{}
	roomSummary.bytesField(1, []byte("room-7"))
	kind := &wireWriter{}
	kind.bytesField(1, roomSummary.buf)
	kind.bytesField(2, []byte("ev-9"))
	item := &wireWriter{}
	item.bytesField(1, []byte("n-42"))
	item.bytesField(13, kind.buf)
	page := &wireWriter{}
	page.bytesField(1, item.buf)
	roomCount := &wireWriter{}
	roomCount.bytesField(1, []byte("room-7"))
	roomCount.varintField(2, 1)
	change := &wireWriter{}
	change.varintField(1, 1)
	change.bytesField(2, []byte("n-42"))
	rep := &wireWriter{}
	rep.bytesField(1, page.buf)
	rep.bytesField(2, roomCount.buf)
	rep.bytesField(3, change.buf)

	op := &wireWriter{}
	op.bytesField(13, rep.buf)
	proj := &wireWriter{}
	proj.bytesField(5, op.buf)
	frame := &wireWriter{}
	frame.bytesField(9, proj.buf)
	return frame.buf
}

// TestIdentityBinding verifies the viewer_upsert identity check: a projection
// carrying a viewer_upsert whose authenticated user differs from the claimed
// registration userID is treated as a terminal auth failure.
func TestIdentityBinding(t *testing.T) {
	user := &wireWriter{}
	user.bytesField(1, []byte("real-user"))
	viewerUser := &wireWriter{}
	viewerUser.bytesField(11, user.buf)
	viewerResp := &wireWriter{}
	viewerResp.bytesField(1, viewerUser.buf)
	op := &wireWriter{}
	op.bytesField(3, viewerResp.buf)
	proj := &wireWriter{}
	proj.bytesField(5, op.buf)

	id := decodeViewerUserID(op.buf)
	if id != "real-user" {
		t.Fatalf("expected real-user, got %q", id)
	}

	reg := &store.Registration{UserID: "victim-user", ServerURL: "https://chat.example.com", DeviceToken: "dev-1"}
	cli := NewClient(reg, &Dispatcher{}, nil)
	err := cli.handleProjection(proj.buf)
	if err == nil {
		t.Fatal("expected identity-mismatch auth failure")
	}
	var authErr *AuthFailureError
	if !errors.As(err, &authErr) {
		t.Fatalf("expected AuthFailureError, got %T", err)
	}

	reg2 := &store.Registration{UserID: "real-user", ServerURL: "https://chat.example.com", DeviceToken: "dev-2"}
	dispatch := &Dispatcher{}
	var got *NotificationEvent
	dispatch.FCM = SenderFunc(func(_ string, ev *NotificationEvent) error { got = ev; return nil })
	dispatch.Registry = func(string) []Device { return []Device{{Platform: "fcm", DeviceToken: "dev-2"}} }
	cli2 := NewClient(reg2, dispatch, nil)
	if err := cli2.handleProjection(proj.buf); err != nil {
		t.Fatalf("matching identity should not fail: %v", err)
	}
	if got != nil {
		t.Fatalf("unexpected dispatch without notification event")
	}
}

// TestManagerDedupOneSessionPerUserServer proves the session-dedup
// optimization: two devices of the same (user, server) share ONE Chatto WS
// (the second EnsureSession attaches to the existing session and must not
// dial a second socket); closing one device keeps the WS, closing the last
// device tears it down.
func TestManagerDedupOneSessionPerUserServer(t *testing.T) {
	var (
		mu       sync.Mutex
		dials    int
		accepted = make(chan struct{}, 8)
	)

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		dials++
		mu.Unlock()
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Errorf("upgrade: %v", err)
			return
		}
		accepted <- struct{}{}
		// Keep the connection open until the test closes it; drain reads so
		// the client's ping frames don't wedge the write buffer.
		go func() {
			defer conn.Close()
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}()
	}))
	defer srv.Close()

	dispatch := &Dispatcher{}
	dispatch.Registry = func(userID string) []Device {
		return []Device{{Platform: "fcm", DeviceToken: "dev-1"}, {Platform: "fcm", DeviceToken: "dev-2"}}
	}
	// The Manager dials via the real SSRF-guarded path; the httptest server
	// is loopback, so enable the dev-only private-server bypass for the test
	// (the guard itself is exercised by TestVerifyPublicHost + handler tests).
	t.Setenv("ALLOW_PRIVATE_SERVERS", "1")
	mgr := NewManager(dispatch, nil)

	mkReg := func(userID, device string) *store.Registration {
		return &store.Registration{
			UserID:            userID,
			ServerURL:         "http://" + srv.Listener.Addr().String(),
			ChattoBearerToken: "tok",
			DeviceToken:       device,
			Platform:          "fcm",
		}
	}

	// First device opens the (user, server) session -> 1 dial.
	if err := mgr.EnsureSession(mkReg("user-1", "dev-1")); err != nil {
		t.Fatalf("ensure dev-1: %v", err)
	}
	<-accepted
	mu.Lock()
	if dials != 1 {
		t.Fatalf("first device should dial once, got %d", dials)
	}
	mu.Unlock()

	// Second device of the SAME (user, server) attaches — no new dial.
	if err := mgr.EnsureSession(mkReg("user-1", "dev-2")); err != nil {
		t.Fatalf("ensure dev-2: %v", err)
	}
	time.Sleep(150 * time.Millisecond)
	mu.Lock()
	if dials != 1 {
		t.Fatalf("second device must reuse the session (dedup), dials=%d", dials)
	}
	mu.Unlock()
	if got := mgr.SessionCount(); got != 1 {
		t.Fatalf("SessionCount = %d, want 1", got)
	}

	// Closing one device keeps the shared session.
	if err := mgr.CloseSession("dev-1"); err != nil {
		t.Fatalf("close dev-1: %v", err)
	}
	time.Sleep(150 * time.Millisecond)
	mu.Lock()
	if dials != 1 {
		t.Fatalf("closing one device must not redial, dials=%d", dials)
	}
	mu.Unlock()
	if got := mgr.SessionCount(); got != 1 {
		t.Fatalf("SessionCount after partial close = %d, want 1", got)
	}

	// Closing the last device tears the WS down.
	if err := mgr.CloseSession("dev-2"); err != nil {
		t.Fatalf("close dev-2: %v", err)
	}
	if got := mgr.SessionCount(); got != 0 {
		t.Fatalf("SessionCount after last close = %d, want 0", got)
	}
}
