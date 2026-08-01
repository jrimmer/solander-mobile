package chatto

// Minimal protobuf wire-format encode/decode for the Chatto realtime frames
// the proxy needs. Hand-rolled because protoc-gen-go is not available in the
// offline build environment; the field numbers mirror
// proto/chatto/realtime/v1/realtime.proto + proto/chatto/api/v1/notifications.proto
// (verified against the local checkout at /Users/jrimmer/work/chatto).
//
// Wire format (verified against apps/frontend/src/lib/state/server/eventBus.svelte.ts):
// each WebSocket message is ONE binary protobuf frame — `RealtimeClientFrame`
// from the client, `RealtimeServerFrame` from the server. No length prefix.

import "errors"

// --- low-level wire helpers ---

type wireReader struct {
	buf []byte
	pos int
}

func (r *wireReader) done() bool { return r.pos >= len(r.buf) }

func (r *wireReader) varint() (uint64, error) {
	var v uint64
	var shift uint
	for {
		if r.pos >= len(r.buf) {
			return 0, errors.New("proto: varint overflow")
		}
		b := r.buf[r.pos]
		r.pos++
		v |= uint64(b&0x7f) << shift
		if b&0x80 == 0 {
			return v, nil
		}
		shift += 7
		if shift >= 64 {
			return 0, errors.New("proto: varint too long")
		}
	}
}

func (r *wireReader) bytes() ([]byte, error) {
	n, err := r.varint()
	if err != nil {
		return nil, err
	}
	if n > uint64(len(r.buf)-r.pos) {
		return nil, errors.New("proto: truncated bytes")
	}
	out := r.buf[r.pos : r.pos+int(n)]
	r.pos += int(n)
	return out, nil
}

// skipField skips a field's value given its wire type.
func (r *wireReader) skipField(wireType int) error {
	switch wireType {
	case 0: // varint
		_, err := r.varint()
		return err
	case 1: // 64-bit
		if r.pos+8 > len(r.buf) {
			return errors.New("proto: truncated fixed64")
		}
		r.pos += 8
		return nil
	case 2: // length-delimited
		_, err := r.bytes()
		return err
	case 5: // 32-bit
		if r.pos+4 > len(r.buf) {
			return errors.New("proto: truncated fixed32")
		}
		r.pos += 4
		return nil
	default:
		return errors.New("proto: unsupported wire type")
	}
}

type wireWriter struct {
	buf []byte
}

func (w *wireWriter) varint(v uint64) {
	for v >= 0x80 {
		w.buf = append(w.buf, byte(v)|0x80)
		v >>= 7
	}
	w.buf = append(w.buf, byte(v))
}

func (w *wireWriter) tag(field int, wireType int) {
	w.varint(uint64(field)<<3 | uint64(wireType))
}

func (w *wireWriter) bytesField(field int, b []byte) {
	w.tag(field, 2)
	w.varint(uint64(len(b)))
	w.buf = append(w.buf, b...)
}

func (w *wireWriter) varintField(field int, v uint64) {
	w.tag(field, 0)
	w.varint(v)
}

// --- client frames (encode) ---

// clientHelloFrame encodes RealtimeClientFrame{ hello: RealtimeClientHello }.
// RealtimeClientHello: protocol_version=1 (uint32), bearer_token=2 (string).
func clientHelloFrame(token string) []byte {
	w := &wireWriter{}
	// RealtimeClientHello
	inner := &wireWriter{}
	inner.varintField(1, 2) // protocol_version = 2 (the only supported version)
	if token != "" {
		inner.bytesField(2, []byte(token))
	}
	// RealtimeClientFrame.hello = field 1, length-delimited
	w.bytesField(1, inner.buf)
	return w.buf
}

// subscribeEventsFrame encodes RealtimeClientFrame{ subscribe_events: ... }.
// RealtimeSubscribeEvents is empty for a fresh subscription (no resume
// cursor, no retained rooms) — the server sends a compacted reset.
func subscribeEventsFrame() []byte {
	w := &wireWriter{}
	w.bytesField(2, nil) // subscribe_events = field 2, empty message
	return w.buf
}

// --- server frames (decode) ---

// serverFrame is the parsed top-level RealtimeServerFrame.
type serverFrame struct {
	kind            int // oneof tag: hello=1 subscribed=2 event=3 heartbeat=4 error=5 close=6 pong=7 caught_up=8 projection_event=9
	raw             []byte
	err             *realtimeError
	close           *realtimeClose
	projectionEvent []byte
}

type realtimeError struct {
	code    string
	message string
	fatal   bool
}

type realtimeClose struct {
	code         string
	message      string
	reconnect    bool
	retryAfterMs uint32
}

// decodeServerFrame parses the oneof tag of RealtimeServerFrame and captures
// the payload bytes needed downstream.
func decodeServerFrame(msg []byte) (*serverFrame, error) {
	r := &wireReader{buf: msg}
	f := &serverFrame{}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return nil, err
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		switch field {
		case 1: // hello
			f.kind = 1
			if _, err := r.bytes(); err != nil {
				return nil, err
			}
		case 2: // subscribed
			f.kind = 2
			if _, err := r.bytes(); err != nil {
				return nil, err
			}
		case 3: // event (transient envelope — reserved notification fields)
			f.kind = 3
			if _, err := r.bytes(); err != nil {
				return nil, err
			}
		case 4: // heartbeat
			f.kind = 4
			if _, err := r.bytes(); err != nil {
				return nil, err
			}
		case 5: // error
			f.kind = 5
			raw, err := r.bytes()
			if err != nil {
				return nil, err
			}
			f.err = decodeRealtimeError(raw)
		case 6: // close
			f.kind = 6
			raw, err := r.bytes()
			if err != nil {
				return nil, err
			}
			f.close = decodeRealtimeClose(raw)
		case 7: // pong
			f.kind = 7
			if _, err := r.bytes(); err != nil {
				return nil, err
			}
		case 8: // caught_up
			f.kind = 8
			if _, err := r.bytes(); err != nil {
				return nil, err
			}
		case 9: // projection_event
			f.kind = 9
			raw, err := r.bytes()
			if err != nil {
				return nil, err
			}
			f.projectionEvent = raw
		default:
			if err := r.skipField(wireType); err != nil {
				return nil, err
			}
		}
	}
	return f, nil
}

// decodeRealtimeError: code=1 (string), message=2 (string), fatal=3 (bool).
func decodeRealtimeError(raw []byte) *realtimeError {
	e := &realtimeError{}
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return e
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		switch field {
		case 1:
			if b, err := r.bytes(); err == nil {
				e.code = string(b)
			}
		case 2:
			if b, err := r.bytes(); err == nil {
				e.message = string(b)
			}
		case 3:
			if v, err := r.varint(); err == nil {
				e.fatal = v != 0
			}
		default:
			_ = r.skipField(wireType)
		}
	}
	return e
}

// decodeRealtimeClose: code=1, message=2, reconnect=3 (bool), retry_after_ms=4.
func decodeRealtimeClose(raw []byte) *realtimeClose {
	c := &realtimeClose{}
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return c
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		switch field {
		case 1:
			if b, err := r.bytes(); err == nil {
				c.code = string(b)
			}
		case 2:
			if b, err := r.bytes(); err == nil {
				c.message = string(b)
			}
		case 3:
			if v, err := r.varint(); err == nil {
				c.reconnect = v != 0
			}
		case 4:
			if v, err := r.varint(); err == nil {
				c.retryAfterMs = uint32(v)
			}
		default:
			_ = r.skipField(wireType)
		}
	}
	return c
}

// --- projection notification extraction ---

// notificationEvent is the proxy-facing representation of a notification
// transition. roomID/eventID are extracted from the matching NotificationItem
// in the replacement page; title/body copy is derived by the senders.
type notificationEvent struct {
	notificationID string
	roomID         string
	eventID        string
	silent         bool
	created        bool // true = CREATED, false = DISMISSED
	appBadge       int  // summed room_counts from the replacement
}

// notificationsReplace is the parsed RealtimeProjectionNotificationsReplace.
type notificationsReplace struct {
	changeAction   int // 1=CREATED 2=DISMISSED 0=unspecified
	notificationID string
	silent         bool
	// page notifications: id + kind (room/event extraction)
	items      []notificationItem
	roomCounts int // summed badge from room_counts
}

type notificationItem struct {
	id      string
	kind    int // 10=direct_message 11=mention 12=reply 13=room_message
	roomID  string
	eventID string
}

// decodeNotificationsReplace parses RealtimeProjectionNotificationsReplace:
// page=1 (ListNotificationsResponse), room_counts=2 (repeated
// RoomNotificationCount), change=3 (RealtimeProjectionNotificationChange).
func decodeNotificationsReplace(raw []byte) *notificationsReplace {
	n := &notificationsReplace{}
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return n
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		switch field {
		case 1:
			if b, err := r.bytes(); err == nil {
				n.items = decodeNotificationPage(b)
			}
		case 2:
			if b, err := r.bytes(); err == nil {
				_ = decodeRoomCount(b, &n.roomCounts)
			}
		case 3:
			if b, err := r.bytes(); err == nil {
				decodeNotificationChange(b, n)
			}
		default:
			_ = r.skipField(wireType)
		}
	}
	return n
}

// decodeNotificationPage parses ListNotificationsResponse.notifications=1
// (repeated NotificationItem).
func decodeNotificationPage(raw []byte) []notificationItem {
	items := make([]notificationItem, 0, 4)
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return items
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		if field == 1 {
			if b, err := r.bytes(); err == nil {
				items = append(items, decodeNotificationItem(b))
			}
			continue
		}
		_ = r.skipField(wireType)
	}
	return items
}

// decodeNotificationItem: id=1, kind oneof direct_message=10 mention=11
// reply=12 room_message=13.
func decodeNotificationItem(raw []byte) notificationItem {
	it := notificationItem{}
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return it
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		switch field {
		case 1:
			if b, err := r.bytes(); err == nil {
				it.id = string(b)
			}
		case 10, 11, 12, 13:
			if b, err := r.bytes(); err == nil {
				it.kind = field
				decodeNotificationKind(b, field, &it)
			}
		default:
			_ = r.skipField(wireType)
		}
	}
	return it
}

// decodeNotificationKind extracts roomID + eventID from the kind payload:
//   - DirectMessageNotification: event_id=2, room=3 (RoomSummary.id=1)
//   - MentionNotification / ReplyNotification / RoomMessageNotification:
//     room=1 (RoomSummary.id=1), event_id=2
func decodeNotificationKind(raw []byte, kind int, it *notificationItem) {
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		switch {
		case kind == 10 && field == 2: // DM event_id
			if b, err := r.bytes(); err == nil {
				it.eventID = string(b)
			}
		case kind == 10 && field == 3: // DM room
			if b, err := r.bytes(); err == nil {
				it.roomID = decodeRoomSummaryID(b)
			}
		case kind != 10 && field == 1: // room
			if b, err := r.bytes(); err == nil {
				it.roomID = decodeRoomSummaryID(b)
			}
		case kind != 10 && field == 2: // event_id
			if b, err := r.bytes(); err == nil {
				it.eventID = string(b)
			}
		default:
			_ = r.skipField(wireType)
		}
	}
}

// decodeRoomSummaryID: RoomSummary.id = field 1 (string).
func decodeRoomSummaryID(raw []byte) string {
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return ""
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		if field == 1 {
			if b, err := r.bytes(); err == nil {
				return string(b)
			}
		}
		_ = r.skipField(wireType)
	}
	return ""
}

// decodeRoomCount: RoomNotificationCount room_id=1, count=2 — sums into total.
func decodeRoomCount(raw []byte, total *int) error {
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return err
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		if field == 2 {
			if v, err := r.varint(); err == nil {
				*total += int(v)
			}
		} else {
			_ = r.skipField(wireType)
		}
	}
	return nil
}

// decodeNotificationChange: action=1 (enum), notification_id=2, silent=3.
func decodeNotificationChange(raw []byte, n *notificationsReplace) {
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		switch field {
		case 1:
			if v, err := r.varint(); err == nil {
				n.changeAction = int(v)
			}
		case 2:
			if b, err := r.bytes(); err == nil {
				n.notificationID = string(b)
			}
		case 3:
			if v, err := r.varint(); err == nil {
				n.silent = v != 0
			}
		default:
			_ = r.skipField(wireType)
		}
	}
}

// notificationEventFromReplace builds the proxy-facing event from a parsed
// replacement, matching the change notification_id to its page item.
func notificationEventFromReplace(n *notificationsReplace) *notificationEvent {
	if n.notificationID == "" {
		return nil
	}
	ev := &notificationEvent{
		notificationID: n.notificationID,
		silent:         n.silent,
		created:        n.changeAction == 1,
		appBadge:       n.roomCounts,
	}
	for _, item := range n.items {
		if item.id == n.notificationID {
			ev.roomID = item.roomID
			ev.eventID = item.eventID
			break
		}
	}
	if n.changeAction == 0 && ev.roomID == "" {
		// Bootstrap/replay replacement without a live change — the proxy does
		// not alert on these (the app reconciles on connect); only live
		// transitions produce push.
		ev.created = false
	}
	return ev
}

// decodeViewerUserID extracts the authenticated user id from a
// RealtimeProjectionOperation.viewer_upsert (field 3):
//
//	GetViewerResponse.user = 1 (ViewerUser)
//	ViewerUser.profile    = 11 (User)
//	User.id               = 1 (string)
//
// Returns "" when absent. Used for userID<->bearer-token binding (review
// residual fix): the first projection event after subscribe carries the
// server-authenticated viewer, which must match the claimed registration.
func decodeViewerUserID(opRaw []byte) string {
	r := &wireReader{buf: opRaw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return ""
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		if field == 3 {
			b, err := r.bytes()
			if err != nil {
				return ""
			}
			return decodeGetViewerUserID(b)
		}
		_ = r.skipField(wireType)
	}
	return ""
}

func decodeGetViewerUserID(raw []byte) string {
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return ""
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		if field == 1 { // GetViewerResponse.user
			b, err := r.bytes()
			if err != nil {
				return ""
			}
			return decodeViewerUserProfileID(b)
		}
		_ = r.skipField(wireType)
	}
	return ""
}

func decodeViewerUserProfileID(raw []byte) string {
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return ""
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		if field == 11 { // ViewerUser.profile (User)
			b, err := r.bytes()
			if err != nil {
				return ""
			}
			// User.id = field 1.
			r2 := &wireReader{buf: b}
			for !r2.done() {
				tag2, err := r2.varint()
				if err != nil {
					return ""
				}
				field2 := int(tag2 >> 3)
				wireType2 := int(tag2 & 0x7)
				if field2 == 1 {
					if idb, err := r2.bytes(); err == nil {
						return string(idb)
					}
				}
				_ = r2.skipField(wireType2)
			}
			return ""
		}
		_ = r.skipField(wireType)
	}
	return ""
}
