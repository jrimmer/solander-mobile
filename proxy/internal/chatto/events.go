package chatto

import "sync"

// Events and dispatch targets for the Chatto realtime WS client.

// Action is the notification transition kind.
type Action int

const (
	ActionUnspecified Action = 0
	ActionCreated     Action = 1
	ActionDismissed   Action = 2
)

// NotificationEvent is the proxy-facing notification transition forwarded to
// FCM (FCM-unified: one sender serves both Android and iOS — iOS tokens are
// FCM tokens that FCM relays to APNs). appBadge is the summed per-room
// notification count from the enclosing projection replacement (badge source
// — review fix).
type NotificationEvent struct {
	NotificationID string
	RoomID         string
	EventID        string
	Silent         bool
	Action         Action
	AppBadge       int
}

// Sender delivers a push payload to one push service.
type Sender interface {
	// Send delivers a push for a device token.
	Send(token string, ev *NotificationEvent) error
}

// SenderFunc adapts a function to Sender.
type SenderFunc func(token string, ev *NotificationEvent) error

func (f SenderFunc) Send(token string, ev *NotificationEvent) error {
	return f(token, ev)
}

// Dispatcher fans out a notification event to every registered device of the
// user via the single FCM sender (Path B / FCM-unified decision). The sender
// is optional — a proxy without credentials holds registrations and logs.
type Dispatcher struct {
	FCM Sender // both platforms (Android natively, iOS via FCM→APNs relay)
	// Registry returns the device tokens for a user (injected by the proxy).
	Registry func(userID string) []Device
}

// Device is a registered device for a user.
type Device struct {
	Platform    string // "fcm" (both platforms register FCM tokens; informational)
	DeviceToken string
}

// maxConcurrentSends bounds the FCM fan-out worker pool. FCM v1 has no
// multicast endpoint, so a room-wide notification to a user with many devices
// (or many users at once) fans out as parallel messages:send POSTs. The
// semaphore caps concurrent in-flight requests so a burst doesn't exhaust
// connections or trip FCM's quota in a thundering herd.
const maxConcurrentSends = 16

// Dispatch sends the event to every registered device of the user with
// bounded concurrency. FCM invalid-token feedback removes the registration
// (handled by the proxy's error hook — see Store).
func (d *Dispatcher) Dispatch(userID string, ev *NotificationEvent) {
	if d.Registry == nil || d.FCM == nil {
		return
	}
	devices := d.Registry(userID)
	if len(devices) == 0 {
		return
	}
	sem := make(chan struct{}, maxConcurrentSends)
	var wg sync.WaitGroup
	for _, dev := range devices {
		wg.Add(1)
		go func(dev Device) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			if err := d.FCM.Send(dev.DeviceToken, ev); err != nil {
				d.onSendError(dev, err)
			}
		}(dev)
	}
	wg.Wait()
}

// onSendError is a hook the proxy sets to drop registrations whose device
// token is invalid (FCM feedback — uninstall → token invalid → remove).
var onSendErrorHook func(dev Device, err error)

func (d *Dispatcher) onSendError(dev Device, err error) {
	if onSendErrorHook != nil {
		onSendErrorHook(dev, err)
	}
}

// SetSendErrorHook wires the proxy's invalid-token cleanup.
func SetSendErrorHook(hook func(dev Device, err error)) {
	onSendErrorHook = hook
}

// IsInvalidToken reports whether a send error indicates a dead device token.
func IsInvalidToken(err error) bool {
	if err == nil {
		return false
	}
	for _, marker := range []string{
		"InvalidRegistration", // FCM legacy
		"UNREGISTERED",        // FCM v1
	} {
		if contains(err.Error(), marker) {
			return true
		}
	}
	return false
}

func contains(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexOf(s, sub) >= 0)
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
