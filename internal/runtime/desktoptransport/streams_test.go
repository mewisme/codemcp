package desktoptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/sequence"
)

func TestDesktopSubscriptionReplaysRetainedCursorWithoutRenumbering(t *testing.T) {
	source := desktopStreamSource{
		latest:          5,
		oldest:          2,
		historyComplete: false,
		retained: []desktopStreamEvent{
			{Sequence: 2, Payload: json.RawMessage(`{"sequence":2}`)},
			{Sequence: 4, Payload: json.RawMessage(`{"sequence":4}`)},
			{Sequence: 5, Payload: json.RawMessage(`{"sequence":5}`)},
		},
	}
	replay := replayAfter(source.retained, 2, source.latest)
	if len(replay) != 2 || replay[0].Sequence != 4 || replay[1].Sequence != 5 {
		t.Fatalf("replay=%#v", replay)
	}
	if source.cursorExpired(2) {
		t.Fatal("retained cursor was incorrectly expired")
	}
	if source.cursorExpired(0) || source.cursorExpired(1) {
		t.Fatal("new/exact-before-retained cursor was incorrectly expired")
	}
	stale := source
	stale.oldest = 4
	stale.retained = stale.retained[1:]
	if !stale.cursorExpired(1) {
		t.Fatal("stale cursor did not require resync")
	}
	filtered := source
	filtered.retained = nil
	filtered.oldest = 2
	if filtered.cursorExpired(2) {
		t.Fatal("filtered empty projection incorrectly expired retained canonical cursor")
	}
}

func TestDesktopExpiredCursorEmitsGapThenDeterministicResyncSnapshot(t *testing.T) {
	binding := testStreamBinding()
	subscriptionID := desktopprotocol.SubscriptionID("sub_4444444444444444")
	events := make(chan desktopStreamEvent)
	close(events)
	source := desktopStreamSource{
		latest:          8,
		oldest:          5,
		historyComplete: false,
		retained: []desktopStreamEvent{
			{Sequence: 5, Payload: json.RawMessage(`{"sequence":5}`)},
			{Sequence: 6, Payload: json.RawMessage(`{"sequence":6}`)},
			{Sequence: 7, Payload: json.RawMessage(`{"sequence":7}`)},
			{Sequence: 8, Payload: json.RawMessage(`{"sequence":8}`)},
		},
		state:  json.RawMessage(`{"ready":true}`),
		events: events,
	}
	var output bytes.Buffer
	(&Server{}).runDesktopSubscription(
		context.Background(), binding, subscriptionID, StreamActivity,
		SubscribePayload{Cursor: 2, SnapshotLimit: 3}, source, &lockedWriter{writer: &output},
	)

	gapFrame, err := readWireFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	if gapFrame.Envelope.Kind != desktopprotocol.KindGap {
		t.Fatalf("first frame=%#v", gapFrame.Envelope)
	}
	var gap GapPayload
	if err := json.Unmarshal(gapFrame.Envelope.Payload, &gap); err != nil {
		t.Fatal(err)
	}
	if gap.Reason != "cursor_expired" || gap.RequestedSequence != 2 ||
		gap.OldestAvailableSequence != 5 || gap.LatestSequence != 8 || !gap.ResyncRequired {
		t.Fatalf("gap=%#v", gap)
	}

	snapshotFrame, err := readWireFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	if snapshotFrame.Envelope.Kind != desktopprotocol.KindEventBatch {
		t.Fatalf("second frame=%#v", snapshotFrame.Envelope)
	}
	var snapshot EventBatchPayload
	if err := json.Unmarshal(snapshotFrame.Envelope.Payload, &snapshot); err != nil {
		t.Fatal(err)
	}
	if !snapshot.Snapshot || !snapshot.Resync || snapshot.FirstSequence != 6 ||
		snapshot.LastSequence != 8 || snapshot.LatestSequence != 8 || len(snapshot.Events) != 3 ||
		string(snapshot.State) != `{"ready":true}` {
		t.Fatalf("snapshot=%#v", snapshot)
	}
}

func TestDesktopSubscriptionEmitsExplicitGapOnSourceOverflow(t *testing.T) {
	binding := testStreamBinding()
	subscriptionID := desktopprotocol.SubscriptionID("sub_0123456789abcdef")
	events := make(chan desktopStreamEvent)
	overflow := make(chan sequence.Overflow, 1)
	overflow <- sequence.Overflow{DroppedSequence: 12, LatestSequence: 18}

	var output bytes.Buffer
	writer := &lockedWriter{writer: &output}
	server := &Server{}
	server.runDesktopSubscription(context.Background(), binding, subscriptionID, StreamActivity, SubscribePayload{SnapshotLimit: 10}, desktopStreamSource{
		latest:          10,
		historyComplete: true,
		events:          events,
		overflow:        overflow,
	}, writer)

	first, err := readWireFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	if first.Envelope.Kind != desktopprotocol.KindEventBatch {
		t.Fatalf("first frame=%#v", first.Envelope)
	}
	second, err := readWireFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	if second.Envelope.Kind != desktopprotocol.KindGap {
		t.Fatalf("second frame=%#v", second.Envelope)
	}
	var gap GapPayload
	if err := json.Unmarshal(second.Envelope.Payload, &gap); err != nil {
		t.Fatal(err)
	}
	if gap.Reason != "overflow" || gap.DroppedSequence != 12 || gap.LatestSequence != 18 || !gap.ResyncRequired {
		t.Fatalf("gap=%#v", gap)
	}
}

func TestDesktopSubscriptionEmitsExplicitGapOnProjectionFailure(t *testing.T) {
	binding := testStreamBinding()
	subscriptionID := desktopprotocol.SubscriptionID("sub_3333333333333333")
	events := make(chan desktopStreamEvent, 1)
	events <- desktopStreamEvent{Sequence: 7, Err: errors.New("projection failed")}
	close(events)

	var output bytes.Buffer
	writer := &lockedWriter{writer: &output}
	server := &Server{}
	server.runDesktopSubscription(context.Background(), binding, subscriptionID, StreamActivity, SubscribePayload{SnapshotLimit: 10}, desktopStreamSource{
		latest:          6,
		historyComplete: true,
		events:          events,
	}, writer)

	first, err := readWireFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	if first.Envelope.Kind != desktopprotocol.KindEventBatch {
		t.Fatalf("first frame=%#v", first.Envelope)
	}
	second, err := readWireFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	if second.Envelope.Kind != desktopprotocol.KindGap {
		t.Fatalf("second frame=%#v", second.Envelope)
	}
	var gap GapPayload
	if err := json.Unmarshal(second.Envelope.Payload, &gap); err != nil {
		t.Fatal(err)
	}
	if gap.Reason != "projection_error" || gap.DroppedSequence != 7 ||
		gap.LatestSequence != 7 || !gap.ResyncRequired {
		t.Fatalf("gap=%#v", gap)
	}
}

func TestDesktopEventBatchingRespectsProtocolPayloadLimit(t *testing.T) {
	binding := testStreamBinding()
	subscriptionID := desktopprotocol.SubscriptionID("sub_1111111111111111")
	events := make([]desktopStreamEvent, 0, 80)
	for index := 1; index <= 80; index++ {
		payload, err := json.Marshal(map[string]any{
			"sequence": index,
			"message":  strings.Repeat("x", 2048),
		})
		if err != nil {
			t.Fatal(err)
		}
		events = append(events, desktopStreamEvent{Sequence: uint64(index), Payload: payload})
	}
	var output bytes.Buffer
	server := &Server{}
	writer := &lockedWriter{writer: &output}
	if err := server.writeEventBatches(binding, subscriptionID, StreamActivity, events, 80, true, false, json.RawMessage(`{"state":"ok"}`), writer); err != nil {
		t.Fatal(err)
	}
	seen := 0
	for output.Len() > 0 {
		frame, err := readWireFrame(&output)
		if err != nil {
			t.Fatal(err)
		}
		if frame.Envelope.Kind != desktopprotocol.KindEventBatch || len(frame.Envelope.Payload) > desktopprotocol.MaxPayloadBytes {
			t.Fatalf("frame kind=%s payload=%d", frame.Envelope.Kind, len(frame.Envelope.Payload))
		}
		var batch EventBatchPayload
		if err := json.Unmarshal(frame.Envelope.Payload, &batch); err != nil {
			t.Fatal(err)
		}
		if len(batch.Events) > maxStreamBatchEvents {
			t.Fatalf("batch events=%d", len(batch.Events))
		}
		seen += len(batch.Events)
	}
	if seen != len(events) {
		t.Fatalf("seen=%d want=%d", seen, len(events))
	}
}

func TestDesktopEventBatchDropsOversizedStateBeforePayload(t *testing.T) {
	binding := testStreamBinding()
	subscriptionID := desktopprotocol.SubscriptionID("sub_2222222222222222")
	var output bytes.Buffer
	server := &Server{}
	writer := &lockedWriter{writer: &output}
	state, _ := json.Marshal(map[string]string{"state": strings.Repeat("s", desktopprotocol.MaxPayloadBytes)})
	if err := server.writeEventBatches(binding, subscriptionID, StreamActivity, nil, 9, true, false, state, writer); err != nil {
		t.Fatal(err)
	}
	frame, err := readWireFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	var batch EventBatchPayload
	if err := json.Unmarshal(frame.Envelope.Payload, &batch); err != nil {
		t.Fatal(err)
	}
	if !batch.StateTruncated || len(batch.State) != 0 || len(frame.Envelope.Payload) > desktopprotocol.MaxPayloadBytes {
		t.Fatalf("batch=%#v payload=%d", batch, len(frame.Envelope.Payload))
	}
}

func TestDesktopManagedAgentStreamExcludesUnboundedResult(t *testing.T) {
	agent := managedagent.Snapshot{
		ID:          "agent_0123456789abcdef",
		WorkspaceID: "ws_test",
		Title:       "Managed agent",
		Result:      strings.Repeat("secret", desktopprotocol.MaxPayloadBytes),
		Revision:    8,
	}
	public := desktopManagedAgent(agent)
	state := marshalStreamState(map[string]any{"agents": []map[string]any{public}})
	if bytes.Contains(state, []byte("secret")) || len(state) >= desktopprotocol.MaxPayloadBytes {
		t.Fatalf("native snapshot leaked the unbounded result, bytes=%d", len(state))
	}
	if public["revision"] != uint64(8) || public["id"] != agent.ID {
		t.Fatalf("native snapshot lost agent metadata: %#v", public)
	}
}

func TestDesktopSubscriptionRegistryIsSessionScopedAndBounded(t *testing.T) {
	registry := newDesktopSubscriptionRegistry()
	sessionA := desktopprotocol.SessionID("dsk_0123456789abcdef")
	sessionB := desktopprotocol.SessionID("dsk_1111111111111111")
	cancelled := 0
	newCancel := func() context.CancelFunc { return func() { cancelled++ } }
	for index := 0; index < maxStreamSubscriptions; index++ {
		id := desktopprotocol.SubscriptionID("sub_" + strings.Repeat(string("0123456789abcdef"[index%16]), 16))
		if err := registry.add(sessionA, id, newCancel()); err != nil {
			t.Fatalf("add %d: %v", index, err)
		}
	}
	if registry.count(sessionA) != maxStreamSubscriptions {
		t.Fatalf("count=%d", registry.count(sessionA))
	}
	if err := registry.add(sessionA, desktopprotocol.SubscriptionID("sub_0123456789abcdee"), newCancel()); !desktopprotocol.IsErrorCode(err, desktopprotocol.ErrorUnavailable) {
		t.Fatalf("limit error=%v", err)
	}
	if err := registry.add(sessionB, desktopprotocol.SubscriptionID("sub_bbbbbbbbbbbbbbbb"), newCancel()); err != nil {
		t.Fatal(err)
	}
	registry.closeSession(sessionA)
	if registry.count(sessionA) != 0 || registry.count(sessionB) != 1 || cancelled != maxStreamSubscriptions {
		t.Fatalf("counts a=%d b=%d cancelled=%d", registry.count(sessionA), registry.count(sessionB), cancelled)
	}
	registry.closeAll()
	if registry.count(sessionB) != 0 || cancelled != maxStreamSubscriptions+1 {
		t.Fatalf("close all count=%d cancelled=%d", registry.count(sessionB), cancelled)
	}
}

func testStreamBinding() desktopprotocol.SessionBinding {
	return desktopprotocol.SessionBinding{
		Version:   desktopprotocol.Version,
		RuntimeID: desktopprotocol.RuntimeID("inst_0123456789abcdef0123456789abcdef"),
		RunID:     desktopprotocol.RunID("run_0123456789abcdef"),
		TargetID:  desktopprotocol.TargetID("target_0123456789abcdef"),
		SessionID: desktopprotocol.SessionID("dsk_0123456789abcdef"),
	}
}
