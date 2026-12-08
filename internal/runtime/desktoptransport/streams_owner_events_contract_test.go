//go:build linux

package desktoptransport

// These tests drive the authenticated Unix-socket Desktop stream channel with
// events emitted by the real owners (runtime event stream, activity stream and
// execution hub), so they only run where Unix sockets are available.

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/logger"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

type ownerStreamHarness struct {
	t        *testing.T
	server   *Server
	endpoint Endpoint
	binding  desktopprotocol.SessionBinding
	cred     string
	stream   io.ReadWriteCloser
	pending  []desktopprotocol.Envelope
}

func newOwnerStreamHarness(t *testing.T, sources StreamSources) *ownerStreamHarness {
	t.Helper()
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Streams: sources})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	t.Cleanup(func() { _ = control.Close() })
	harness := &ownerStreamHarness{t: t, server: server, endpoint: endpoint, binding: binding, cred: credential}
	harness.stream = harness.attach()
	return harness
}

func (h *ownerStreamHarness) attach() io.ReadWriteCloser {
	h.t.Helper()
	channel := attachChannel(h.t, h.endpoint, h.binding, h.cred, desktopprotocol.ChannelStream)
	h.t.Cleanup(func() { _ = channel.Close() })
	return channel
}

func (h *ownerStreamHarness) subscribe(channel io.ReadWriteCloser, id desktopprotocol.SubscriptionID, name string, payload SubscribePayload, runID desktopprotocol.RunID) {
	h.t.Helper()
	if err := writeWireFrame(channel, wireFrame{Envelope: desktopprotocol.Envelope{
		Version: h.binding.Version, Kind: desktopprotocol.KindSubscribe, Channel: desktopprotocol.ChannelStream,
		RuntimeID: h.binding.RuntimeID, RunID: runID, TargetID: h.binding.TargetID, SessionID: h.binding.SessionID,
		SubscriptionID: id, Name: name, Payload: mustJSON(h.t, payload),
	}}); err != nil {
		h.t.Fatal(err)
	}
}

func (h *ownerStreamHarness) unsubscribe(id desktopprotocol.SubscriptionID) {
	h.t.Helper()
	if err := writeWireFrame(h.stream, wireFrame{Envelope: desktopprotocol.Envelope{
		Version: h.binding.Version, Kind: desktopprotocol.KindUnsubscribe, Channel: desktopprotocol.ChannelStream,
		RuntimeID: h.binding.RuntimeID, RunID: h.binding.RunID, TargetID: h.binding.TargetID, SessionID: h.binding.SessionID,
		SubscriptionID: id,
	}}); err != nil {
		h.t.Fatal(err)
	}
}

// next reads the next non-heartbeat stream frame for the subscription.
func (h *ownerStreamHarness) next(channel io.ReadWriteCloser, id desktopprotocol.SubscriptionID, wait time.Duration) (desktopprotocol.Envelope, EventBatchPayload, error) {
	h.t.Helper()
	if conn, ok := channel.(net.Conn); ok {
		_ = conn.SetReadDeadline(time.Now().Add(wait))
	}
	for {
		var envelope desktopprotocol.Envelope
		found := false
		for index, held := range h.pending {
			if held.SubscriptionID == id {
				envelope, found = held, true
				h.pending = append(h.pending[:index], h.pending[index+1:]...)
				break
			}
		}
		if !found {
			frame, err := readWireFrame(channel)
			if err != nil {
				return desktopprotocol.Envelope{}, EventBatchPayload{}, err
			}
			envelope = frame.Envelope
			if envelope.Kind == desktopprotocol.KindHeartbeat {
				continue
			}
			if envelope.RunID != h.binding.RunID || envelope.SessionID != h.binding.SessionID || envelope.TargetID != h.binding.TargetID {
				h.t.Fatalf("stream frame escaped the authenticated binding: %+v", envelope)
			}
			if envelope.SubscriptionID != id {
				// Another subscription on the same channel; keep it for its reader.
				h.pending = append(h.pending, envelope)
				continue
			}
		}
		if len(envelope.Payload) > desktopprotocol.MaxPayloadBytes {
			h.t.Fatalf("stream frame exceeds the protocol payload bound: %d", len(envelope.Payload))
		}
		var batch EventBatchPayload
		if envelope.Kind == desktopprotocol.KindEventBatch {
			if err := json.Unmarshal(envelope.Payload, &batch); err != nil {
				h.t.Fatal(err)
			}
		}
		return envelope, batch, nil
	}
}

func (h *ownerStreamHarness) waitSubscriptions(want int) {
	h.t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for h.server.subscriptions.count(h.binding.SessionID) != want && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := h.server.subscriptions.count(h.binding.SessionID); got != want {
		h.t.Fatalf("subscriptions=%d want=%d", got, want)
	}
}

func TestDesktopRuntimeEventStreamFollowsSanitizedPublicEventsAndUnsubscribes(t *testing.T) {
	events := runtimeevent.NewStream(runtimeevent.Metadata{RunID: "run_0123456789abcdef"})
	harness := newOwnerStreamHarness(t, StreamSources{Events: events})
	id := desktopprotocol.SubscriptionID("sub_0000000000000e01")
	harness.subscribe(harness.stream, id, StreamRuntimeEvents, SubscribePayload{SnapshotLimit: 8}, harness.binding.RunID)
	first, snapshot, err := harness.next(harness.stream, id, 2*time.Second)
	if err != nil || first.Kind != desktopprotocol.KindEventBatch || !snapshot.Snapshot {
		t.Fatalf("runtime event snapshot: %+v %+v err=%v", first, snapshot, err)
	}

	secret := "Bearer follow-secret-token-value"
	events.Publish(runtimeevent.Event{Level: "debug", Visibility: logger.VisibilityVerbose, Kind: "info", Name: "verbose.only", Message: "verbose payload must not follow"})
	events.Publish(runtimeevent.Event{
		Level: "info", Kind: "info", Name: "follow.public", Message: "public follow " + secret,
		Fields: []runtimeevent.Field{
			{Key: "authorization", Value: secret},
			{Key: "stdout", Value: "verbose field", Visibility: logger.VisibilityVerbose},
		},
	})
	_, batch, err := harness.next(harness.stream, id, 2*time.Second)
	if err != nil || len(batch.Events) != 1 {
		t.Fatalf("followed batch=%+v err=%v", batch, err)
	}
	raw := string(batch.Events[0])
	if strings.Contains(raw, "follow-secret-token-value") || strings.Contains(raw, "verbose.only") || strings.Contains(raw, "verbose field") {
		t.Fatalf("followed event leaked private or verbose content: %s", raw)
	}
	var followed runtimeevent.Event
	if err := json.Unmarshal(batch.Events[0], &followed); err != nil || followed.Name != "follow.public" {
		t.Fatalf("followed event=%s err=%v", raw, err)
	}

	harness.unsubscribe(id)
	harness.waitSubscriptions(0)
	events.Publish(runtimeevent.Event{Level: "info", Kind: "info", Name: "after.unsubscribe", Message: "must not be delivered"})
	if _, _, err := harness.next(harness.stream, id, 300*time.Millisecond); err == nil {
		t.Fatal("an event was delivered after unsubscribe")
	}
}

func TestDesktopExecutionAndActivityStreamsDeliverOwnerEventsForSelectedWorkspaceOnly(t *testing.T) {
	hub := shellruntime.NewExecutionHub()
	defer hub.Close()
	activityStream := activity.NewStream()
	harness := newOwnerStreamHarness(t, StreamSources{Executions: hub, Activity: activityStream})

	executionID := desktopprotocol.SubscriptionID("sub_0000000000000e02")
	harness.subscribe(harness.stream, executionID, StreamExecutions, SubscribePayload{WorkspaceID: "ws_selected", SnapshotLimit: 8}, harness.binding.RunID)
	if _, snapshot, err := harness.next(harness.stream, executionID, 2*time.Second); err != nil || !snapshot.Snapshot {
		t.Fatalf("execution snapshot=%+v err=%v", snapshot, err)
	}
	activityID := desktopprotocol.SubscriptionID("sub_0000000000000e03")
	harness.subscribe(harness.stream, activityID, StreamActivity, SubscribePayload{WorkspaceID: "ws_selected", SnapshotLimit: 8}, harness.binding.RunID)
	if _, snapshot, err := harness.next(harness.stream, activityID, 2*time.Second); err != nil || !snapshot.Snapshot {
		t.Fatalf("activity snapshot=%+v err=%v", snapshot, err)
	}

	// Foreign workspace work is produced first and must never be projected.
	foreign, err := hub.Begin(shellruntime.ExecutionInput{WorkspaceID: "ws_foreign", Tool: "run_command", Command: "foreign"})
	if err != nil {
		t.Fatal(err)
	}
	activityStream.Publish(activity.Event{Kind: string(activity.EventToolCall), Phase: "start", CallID: "call_foreign", Tool: "run_command", WorkspaceID: "ws_foreign"})
	owned, err := hub.Begin(shellruntime.ExecutionInput{WorkspaceID: "ws_selected", Tool: "run_command", Command: "selected"})
	if err != nil {
		t.Fatal(err)
	}
	activityStream.Publish(activity.Event{Kind: string(activity.EventToolCall), Phase: "start", CallID: "call_selected", Tool: "run_command", WorkspaceID: "ws_selected"})

	_, executionBatch, err := harness.next(harness.stream, executionID, 2*time.Second)
	if err != nil || len(executionBatch.Events) == 0 {
		t.Fatalf("execution delta=%+v err=%v", executionBatch, err)
	}
	for _, raw := range executionBatch.Events {
		var event shellruntime.ExecutionFeedEvent
		if err := json.Unmarshal(raw, &event); err != nil || event.WorkspaceID != "ws_selected" || event.ExecutionID != owned.ID() || event.ExecutionID == foreign.ID() {
			t.Fatalf("execution stream leaked foreign work: %s err=%v", raw, err)
		}
	}
	_, activityBatch, err := harness.next(harness.stream, activityID, 2*time.Second)
	if err != nil || len(activityBatch.Events) != 1 {
		t.Fatalf("activity delta=%+v err=%v", activityBatch, err)
	}
	if strings.Contains(string(activityBatch.Events[0]), "call_foreign") || !strings.Contains(string(activityBatch.Events[0]), "call_selected") {
		t.Fatalf("activity stream workspace fence: %s", activityBatch.Events[0])
	}

	// A burst of output is chunked below the protocol payload bound.
	writer := owned.Writer("stdout")
	for index := range 24 {
		if _, err := writer.Write([]byte(strings.Repeat(fmt.Sprintf("%02d", index), 2048))); err != nil {
			t.Fatal(err)
		}
	}
	if err := owned.Finish(shellruntime.ExecutionStatusSuccess, nil, false); err != nil {
		t.Fatal(err)
	}
	received := 0
	for {
		_, batch, err := harness.next(harness.stream, executionID, 500*time.Millisecond)
		if err != nil {
			break
		}
		received += len(batch.Events)
	}
	if received == 0 {
		t.Fatal("execution output burst was not delivered or resynced")
	}

	harness.unsubscribe(executionID)
	harness.unsubscribe(activityID)
	harness.waitSubscriptions(0)
}

func TestDesktopStreamSubscriptionRejectsForeignRunBindingAndUnavailableOwners(t *testing.T) {
	harness := newOwnerStreamHarness(t, StreamSources{Activity: activity.NewStream()})

	// Streams without an owner report explicit unavailability instead of an empty feed.
	for index, name := range []string{StreamExecutions, StreamApprovals, StreamRuntimeEvents} {
		id := desktopprotocol.SubscriptionID(fmt.Sprintf("sub_00000000000010%02x", index))
		harness.subscribe(harness.stream, id, name, SubscribePayload{}, harness.binding.RunID)
		envelope, _, err := harness.next(harness.stream, id, 2*time.Second)
		if err != nil || envelope.Error == nil || envelope.Error.Code != desktopprotocol.ErrorUnavailable {
			t.Fatalf("%s without an owner produced %+v err=%v", name, envelope, err)
		}
	}
	harness.waitSubscriptions(0)

	// A frame bound to another run closes the stream channel without a subscription.
	harness.subscribe(harness.stream, "sub_0000000000000e04", StreamActivity, SubscribePayload{}, desktopprotocol.RunID("run_ffffffffffffffff"))
	if _, _, err := harness.next(harness.stream, "sub_0000000000000e04", time.Second); err == nil {
		t.Fatal("a subscription bound to a foreign run was served")
	}
	harness.waitSubscriptions(0)
}
