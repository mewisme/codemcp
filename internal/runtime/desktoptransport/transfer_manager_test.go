package desktoptransport

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

type transferTestDispatcher struct {
	value any
	calls int
	input json.RawMessage
}

func (dispatcher *transferTestDispatcher) Bound(id capability.ID) bool {
	return id == capability.ProjectContextRead
}

func (dispatcher *transferTestDispatcher) Dispatch(ctx context.Context, req application.DispatchRequest) (application.DispatchResult, error) {
	dispatcher.calls++
	dispatcher.input, _ = json.Marshal(req.Input)
	if req.Operation != capability.ProjectContextRead || application.OperationInterfaceFromContext(ctx) != application.OperationInterfaceDesktop {
		return application.DispatchResult{}, applicationOperationError(application.ErrorUnsupported)
	}
	return application.DispatchResult{Value: dispatcher.value}, nil
}

func transferTestBinding() desktopprotocol.SessionBinding {
	return desktopprotocol.SessionBinding{
		Version:   desktopprotocol.Version,
		RuntimeID: desktopprotocol.RuntimeID("inst_0123456789abcdef0123456789abcdef"),
		RunID:     desktopprotocol.RunID("run_0123456789abcdef"),
		TargetID:  desktopprotocol.TargetID("target_0123456789abcdef"),
		SessionID: desktopprotocol.SessionID("dsk_0123456789abcdef"),
	}
}

func transferTestRequest(binding desktopprotocol.SessionBinding, name string, input any) desktopprotocol.Envelope {
	rawInput, err := json.Marshal(input)
	if err != nil {
		panic(err)
	}
	payload, err := json.Marshal(InvokePayload{Input: rawInput})
	if err != nil {
		panic(err)
	}
	return desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindRequest,
		Channel: desktopprotocol.ChannelControl, RuntimeID: binding.RuntimeID,
		RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
		RequestID: desktopprotocol.RequestID("req_0123456789abcdef"), Name: name, Payload: payload,
	}
}

func transferTestOpen(t *testing.T, server *Server, binding desktopprotocol.SessionBinding, operation string) transferOpenResult {
	t.Helper()
	req := transferTestRequest(binding, DesktopTransferOpenRequest, transferOpenInput{Operation: operation, Input: json.RawMessage(`{"WorkspaceID":"ws_123","Options":{}}`)})
	reply := server.handleRequest(t.Context(), binding, req)
	if reply.Error != nil {
		t.Fatalf("open error: %#v", reply.Error)
	}
	if err := reply.Validate(); err != nil {
		t.Fatal(err)
	}
	var result transferOpenResult
	if err := json.Unmarshal(reply.Payload, &result); err != nil {
		t.Fatal(err)
	}
	if result.TransferID == "" || result.TotalBytes < 1 || result.ChunkBytes != desktopTransferChunkBytes || len(result.SHA256) != 64 {
		t.Fatalf("unexpected metadata: %#v", result)
	}
	return result
}

func TestDesktopTransferSpillsLargeCanonicalReadAndPreservesChecksum(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	// The previous transport rejected >4 MiB, so exercise a substantially
	// larger result without raising the 48 KiB per-frame limit.
	value := map[string]any{
		"workspace_id": "ws_123",
		"instruction_context": map[string]any{
			"instructions_text": strings.Repeat("Việt Nam rules and integrations –\n", 170_000),
			"rules":             []string{"one", "two"},
		},
	}
	dispatcher := &transferTestDispatcher{value: value}
	server := &Server{operations: dispatcher}
	binding := transferTestBinding()
	meta := transferTestOpen(t, server, binding, string(capability.ProjectContextRead))
	if meta.TotalBytes <= 4*1024*1024 {
		t.Fatalf("snapshot too small: %d", meta.TotalBytes)
	}
	item := server.desktopTransferStore().snapshots[meta.TransferID]
	if item == nil || item.file == nil || len(item.data) != 0 {
		t.Fatalf("snapshot did not spill to a file")
	}
	path := item.file.Name()
	if stat, err := os.Stat(path); err != nil {
		t.Fatal(err)
	} else if runtime.GOOS != "windows" && stat.Mode().Perm() != 0600 {
		t.Fatalf("temporary file permission %v", stat.Mode().Perm())
	}
	if dispatcher.calls != 1 || !bytes.Contains(dispatcher.input, []byte("ws_123")) {
		t.Fatalf("canonical dispatcher was not used: %#v", dispatcher)
	}
	reconstructed := make([]byte, 0, meta.TotalBytes)
	for offset := int64(0); offset < meta.TotalBytes; {
		reply := server.handleRequest(t.Context(), binding, transferTestRequest(binding, DesktopTransferReadRequest, transferReadInput{TransferID: meta.TransferID, Offset: offset}))
		if reply.Error != nil {
			t.Fatal(reply.Error)
		}
		if err := reply.Validate(); err != nil {
			t.Fatal(err)
		}
		if len(reply.Payload) > desktopprotocol.MaxPayloadBytes {
			t.Fatalf("oversized wire payload %d", len(reply.Payload))
		}
		var chunk transferReadResult
		if err := json.Unmarshal(reply.Payload, &chunk); err != nil {
			t.Fatal(err)
		}
		if chunk.NextOffset <= offset || chunk.TotalBytes != meta.TotalBytes {
			t.Fatalf("invalid sequence: %#v", chunk)
		}
		data, err := base64.StdEncoding.DecodeString(chunk.Data)
		if err != nil {
			t.Fatal(err)
		}
		if int64(len(data)) != chunk.NextOffset-offset {
			t.Fatal("chunk length mismatch")
		}
		reconstructed = append(reconstructed, data...)
		offset = chunk.NextOffset
	}
	sum := sha256.Sum256(reconstructed)
	if hex.EncodeToString(sum[:]) != meta.SHA256 {
		t.Fatal("snapshot checksum mismatch")
	}
	var decoded any
	if err := json.Unmarshal(reconstructed, &decoded); err != nil {
		t.Fatal(err)
	}
	canonical, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if string(bytes.TrimSpace(reconstructed)) != string(canonical) {
		t.Fatal("canonical context changed during transfer")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("completed temporary file remains: %v", err)
	}
	if len(server.desktopTransferStore().snapshots) != 0 {
		t.Fatal("completed snapshot retained")
	}
}

func TestDesktopTransferRejectsMutationAndCrossSessionReads(t *testing.T) {
	server := &Server{operations: &transferTestDispatcher{value: map[string]any{"a": "secret"}}}
	binding := transferTestBinding()
	mutation := server.handleRequest(t.Context(), binding, transferTestRequest(binding, DesktopTransferOpenRequest, transferOpenInput{Operation: string(capability.WorkspacePurge)}))
	if mutation.Error == nil || mutation.Error.Code != desktopprotocol.ErrorUnsupported {
		t.Fatalf("read-only protection bypassed: %#v", mutation.Error)
	}
	meta := transferTestOpen(t, server, binding, string(capability.ProjectContextRead))
	other := binding
	other.SessionID = "dsk_aaaaaaaaaaaaaaaa"
	request := transferTestRequest(other, DesktopTransferReadRequest, transferReadInput{TransferID: meta.TransferID, Offset: 0})
	if response := server.handleRequest(t.Context(), other, request); response.Error == nil || response.Error.Code != desktopprotocol.ErrorNotFound {
		t.Fatalf("cross-session data leak: %#v", response.Error)
	}
	cancelOther := server.handleRequest(t.Context(), other, transferTestRequest(other, DesktopTransferCancelRequest, transferTokenInput{TransferID: meta.TransferID}))
	var denied transferCancelResult
	_ = json.Unmarshal(cancelOther.Payload, &denied)
	if denied.Cancelled {
		t.Fatal("cross-session cancel succeeded")
	}
	badOffset := server.handleRequest(t.Context(), binding, transferTestRequest(binding, DesktopTransferReadRequest, transferReadInput{TransferID: meta.TransferID, Offset: 1}))
	if badOffset.Error == nil || badOffset.Error.Code != desktopprotocol.ErrorInvalidArgument {
		t.Fatal("out-of-order read accepted")
	}
	cancel := server.handleRequest(t.Context(), binding, transferTestRequest(binding, DesktopTransferCancelRequest, transferTokenInput{TransferID: meta.TransferID}))
	var result transferCancelResult
	if err := json.Unmarshal(cancel.Payload, &result); err != nil || !result.Cancelled {
		t.Fatalf("cancel failed: %v %#v", err, result)
	}
	if len(server.desktopTransferStore().snapshots) != 0 {
		t.Fatal("cancel retained snapshot")
	}
}

func TestDesktopTransferExpiryCleanupAndQuotas(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	store := newDesktopTransferManager()
	binding := transferTestBinding()
	writer := newDesktopTransferWriter(t.Context())
	if _, err := writer.Write(bytes.Repeat([]byte("a"), desktopTransferMemoryBytes+1)); err != nil {
		t.Fatal(err)
	}
	transfer, err := writer.finalize()
	if err != nil {
		t.Fatal(err)
	}
	path := transfer.file.Name()
	id, err := store.put(binding, transfer)
	if err != nil {
		t.Fatal(err)
	}
	store.mu.Lock()
	store.snapshots[id].expires = time.Now().Add(-time.Second)
	store.mu.Unlock()
	store.sweep()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("expired file not removed")
	}
	if len(store.snapshots) != 0 {
		t.Fatal("expired snapshot retained")
	}
	limited := newDesktopTransferWriter(t.Context())
	limited.size = desktopTransferMaxBytes
	if _, err := limited.Write([]byte("x")); err == nil {
		t.Fatal("oversized transfer was accepted")
	}

	huge := &desktopTransfer{size: desktopTransferSessionBytes}
	_, err = store.put(binding, huge)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.put(binding, &desktopTransfer{size: 1}); err == nil {
		t.Fatal("session quota not enforced")
	}
	store.close()
	if _, err := store.put(binding, &desktopTransfer{size: 1}); err == nil {
		t.Fatal("closed manager accepted transfer")
	}
}

func TestDesktopTransferCancelledBuildDoesNotKeepSnapshot(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	writer := newDesktopTransferWriter(ctx)
	if _, err := writer.Write([]byte("x")); err == nil {
		t.Fatal("cancelled writer accepted content")
	}
	server := &Server{operations: &transferTestDispatcher{value: map[string]string{"ok": "value"}}}
	binding := transferTestBinding()
	reply := server.handleRequest(ctx, binding, transferTestRequest(binding, DesktopTransferOpenRequest, transferOpenInput{Operation: string(capability.ProjectContextRead)}))
	if reply.Error == nil || len(server.desktopTransferStore().snapshots) != 0 {
		t.Fatalf("cancelled build published snapshot: %#v", reply.Error)
	}
}
