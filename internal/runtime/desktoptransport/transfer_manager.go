package desktoptransport

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"os"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

// Large canonical read results are transported as session-bound snapshots.
// The wire frame and request time limits do not change. All limits here are
// resource quotas, not an arbitrary 4 MiB truncation of project context.
const (
	DesktopTransferOpenRequest   = "transfer.open"
	DesktopTransferReadRequest   = "transfer.read"
	DesktopTransferCancelRequest = "transfer.cancel"

	desktopTransferChunkBytes    = 24 * 1024
	desktopTransferMemoryBytes   = 64 * 1024
	desktopTransferMaxBytes      = 512 * 1024 * 1024
	desktopTransferGlobalBytes   = 1024 * 1024 * 1024
	desktopTransferSessionBytes  = 512 * 1024 * 1024
	desktopTransferMaxCount      = 16
	desktopTransferMaxPerSession = 2
	desktopTransferMaxInFlight   = 4
	desktopTransferTTL           = 2 * time.Minute
	desktopTransferSweepInterval = 30 * time.Second
)

type desktopTransfer struct {
	binding    desktopprotocol.SessionBinding
	data       []byte
	file       *os.File
	size       int64
	hash       string
	expires    time.Time
	nextOffset int64
}

func (transfer *desktopTransfer) dispose() {
	if transfer.file != nil {
		name := transfer.file.Name()
		_ = transfer.file.Close()
		_ = os.Remove(name)
		transfer.file = nil
	}
	transfer.data = nil
}

type desktopTransferManager struct {
	mu        sync.Mutex
	snapshots map[string]*desktopTransfer
	inFlight  map[desktopprotocol.SessionID]int
	closed    bool
}

func newDesktopTransferManager() *desktopTransferManager {
	return &desktopTransferManager{
		snapshots: make(map[string]*desktopTransfer),
		inFlight:  make(map[desktopprotocol.SessionID]int),
	}
}

func (manager *desktopTransferManager) sweepLocked(now time.Time) {
	for id, item := range manager.snapshots {
		if !now.Before(item.expires) {
			item.dispose()
			delete(manager.snapshots, id)
		}
	}
}

func (manager *desktopTransferManager) sweep() {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	manager.sweepLocked(time.Now())
}

func (manager *desktopTransferManager) close() {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	manager.closed = true
	for id, item := range manager.snapshots {
		item.dispose()
		delete(manager.snapshots, id)
	}
}

func (manager *desktopTransferManager) begin(binding desktopprotocol.SessionBinding) error {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return desktopProtocolError(desktopprotocol.ErrorUnavailable, "desktop transfer manager is closed")
	}
	active := 0
	for _, n := range manager.inFlight {
		active += n
	}
	if active >= desktopTransferMaxInFlight || manager.inFlight[binding.SessionID] >= desktopTransferMaxPerSession {
		return desktopProtocolError(desktopprotocol.ErrorUnavailable, "desktop transfer build quota reached")
	}
	manager.inFlight[binding.SessionID]++
	return nil
}

func (manager *desktopTransferManager) finish(binding desktopprotocol.SessionBinding) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.inFlight[binding.SessionID] <= 1 {
		delete(manager.inFlight, binding.SessionID)
	} else {
		manager.inFlight[binding.SessionID]--
	}
}

func (manager *desktopTransferManager) put(binding desktopprotocol.SessionBinding, transfer *desktopTransfer) (string, error) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	manager.sweepLocked(time.Now())
	if manager.closed {
		return "", desktopProtocolError(desktopprotocol.ErrorUnavailable, "desktop transfer manager is closed")
	}
	var allBytes, sessionBytes int64
	sessionCount := 0
	for _, item := range manager.snapshots {
		allBytes += item.size
		if item.binding.SessionID == binding.SessionID {
			sessionBytes += item.size
			sessionCount++
		}
	}
	if len(manager.snapshots) >= desktopTransferMaxCount ||
		sessionCount >= desktopTransferMaxPerSession ||
		allBytes+transfer.size > desktopTransferGlobalBytes ||
		sessionBytes+transfer.size > desktopTransferSessionBytes {
		return "", desktopProtocolError(desktopprotocol.ErrorUnavailable, "desktop transfer storage quota reached")
	}
	id := idgen.Must("xfer", 16)
	transfer.binding = binding
	transfer.expires = time.Now().Add(desktopTransferTTL)
	manager.snapshots[id] = transfer
	return id, nil
}

type desktopTransferWriter struct {
	ctx    context.Context
	buf    bytes.Buffer
	file   *os.File
	size   int64
	digest hash.Hash
}

func newDesktopTransferWriter(ctx context.Context) *desktopTransferWriter {
	if ctx == nil {
		ctx = context.Background()
	}
	return &desktopTransferWriter{ctx: ctx, digest: sha256.New()}
}

// Encode canonical JSON directly into a small memory buffer, spilling
// to a 0600 temporary file once the memory threshold is reached.
func (writer *desktopTransferWriter) Write(value []byte) (int, error) {
	if err := writer.ctx.Err(); err != nil {
		return 0, err
	}
	if int64(len(value)) > desktopTransferMaxBytes-writer.size {
		return 0, desktopProtocolError(desktopprotocol.ErrorTooLarge, "desktop transfer exceeded snapshot quota")
	}
	if writer.file == nil && writer.size+int64(len(value)) > desktopTransferMemoryBytes {
		file, err := os.CreateTemp("", "codemcp-desktop-transfer-*")
		if err != nil {
			return 0, err
		}
		if _, err = file.Write(writer.buf.Bytes()); err != nil {
			name := file.Name()
			_ = file.Close()
			_ = os.Remove(name)
			return 0, err
		}
		writer.file = file
		writer.buf.Reset()
	}
	var n int
	var err error
	if writer.file != nil {
		n, err = writer.file.Write(value)
	} else {
		n, err = writer.buf.Write(value)
	}
	writer.size += int64(n)
	_, _ = writer.digest.Write(value[:n])
	return n, err
}

func (writer *desktopTransferWriter) dispose() {
	if writer.file != nil {
		name := writer.file.Name()
		_ = writer.file.Close()
		_ = os.Remove(name)
		writer.file = nil
	}
	writer.buf.Reset()
}

func (writer *desktopTransferWriter) finalize() (*desktopTransfer, error) {
	if err := writer.ctx.Err(); err != nil {
		return nil, err
	}
	item := &desktopTransfer{size: writer.size, hash: hex.EncodeToString(writer.digest.Sum(nil))}
	if writer.file != nil {
		item.file = writer.file
		writer.file = nil
	} else {
		item.data = append([]byte(nil), writer.buf.Bytes()...)
	}
	return item, nil
}

type transferOpenInput struct {
	Operation string          `json:"operation"`
	Input     json.RawMessage `json:"input,omitempty"`
}

type transferTokenInput struct {
	TransferID string `json:"transfer_id"`
}

type transferReadInput struct {
	TransferID string `json:"transfer_id"`
	Offset     int64  `json:"offset"`
}

type transferOpenResult struct {
	TransferID string `json:"transfer_id"`
	TotalBytes int64  `json:"total_bytes"`
	SHA256     string `json:"sha256"`
	ChunkBytes int    `json:"chunk_bytes"`
}

type transferReadResult struct {
	Data       string `json:"data"`
	NextOffset int64  `json:"next_offset"`
	TotalBytes int64  `json:"total_bytes"`
}

type transferCancelResult struct {
	Cancelled bool `json:"cancelled"`
}

func (server *Server) desktopTransferStore() *desktopTransferManager {
	server.transferOnce.Do(func() {
		server.transfers = newDesktopTransferManager()
	})
	return server.transfers
}

func (server *Server) handleDesktopTransfer(ctx context.Context, binding desktopprotocol.SessionBinding, request desktopprotocol.Envelope) desktopprotocol.Envelope {
	reply := func(value any, err error) desktopprotocol.Envelope {
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
		}
		payload, marshalErr := marshalPayload(value)
		if marshalErr != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(marshalErr), nil)
		}
		return responseEnvelope(binding, request.RequestID, nil, payload)
	}
	invocation, err := decodeStrictJSON[InvokePayload](request.Payload)
	if err != nil || invocation.Confirmed {
		return reply(nil, desktopProtocolError(desktopprotocol.ErrorInvalidArgument, "invalid desktop transfer invocation"))
	}
	store := server.desktopTransferStore()
	switch request.Name {
	case DesktopTransferOpenRequest:
		var input transferOpenInput
		input, err = decodeStrictJSON[transferOpenInput](invocation.Input)
		if err != nil || input.Operation == "" {
			return reply(nil, desktopProtocolError(desktopprotocol.ErrorInvalidArgument, "invalid desktop transfer operation"))
		}
		spec, ok := capability.Lookup(capability.ID(input.Operation))
		if !ok || spec.Kind != capability.KindQuery || !spec.Effects.ReadOnly {
			return reply(nil, desktopProtocolError(desktopprotocol.ErrorUnsupported, "desktop transfer supports read-only canonical operations"))
		}
		if err = store.begin(binding); err != nil {
			return reply(nil, err)
		}
		defer store.finish(binding)
		raw, marshalErr := json.Marshal(InvokePayload{Input: input.Input})
		if marshalErr != nil {
			return reply(nil, marshalErr)
		}
		value, dispatchErr := dispatchDesktopOperation(ctx, server.operations, input.Operation, raw)
		if dispatchErr != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(dispatchErr), nil)
		}
		writer := newDesktopTransferWriter(ctx)
		defer writer.dispose()
		if err = json.NewEncoder(writer).Encode(value); err != nil {
			return reply(nil, err)
		}
		transfer, finishErr := writer.finalize()
		if finishErr != nil {
			return reply(nil, finishErr)
		}
		id, putErr := store.put(binding, transfer)
		if putErr != nil {
			transfer.dispose()
			return reply(nil, putErr)
		}
		return reply(transferOpenResult{TransferID: id, TotalBytes: transfer.size, SHA256: transfer.hash, ChunkBytes: desktopTransferChunkBytes}, nil)
	case DesktopTransferReadRequest:
		input, parseErr := decodeStrictJSON[transferReadInput](invocation.Input)
		if parseErr != nil || input.TransferID == "" || input.Offset < 0 {
			return reply(nil, desktopProtocolError(desktopprotocol.ErrorInvalidArgument, "invalid desktop transfer read request"))
		}
		store.mu.Lock()
		defer store.mu.Unlock()
		store.sweepLocked(time.Now())
		transfer := store.snapshots[input.TransferID]
		if transfer == nil || transfer.binding != binding {
			return reply(nil, desktopProtocolError(desktopprotocol.ErrorNotFound, "desktop transfer is unavailable"))
		}
		if input.Offset != transfer.nextOffset || input.Offset >= transfer.size {
			return reply(nil, desktopProtocolError(desktopprotocol.ErrorInvalidArgument, "desktop transfer offset is invalid"))
		}
		end := min(input.Offset+desktopTransferChunkBytes, transfer.size)
		chunk := make([]byte, end-input.Offset)
		var count int
		if transfer.file != nil {
			count, err = transfer.file.ReadAt(chunk, input.Offset)
		} else {
			count = copy(chunk, transfer.data[input.Offset:end])
		}
		if err != nil && !errors.Is(err, io.EOF) || count != len(chunk) {
			return reply(nil, desktopProtocolError(desktopprotocol.ErrorInternal, "desktop transfer read failed"))
		}
		result := transferReadResult{Data: base64.StdEncoding.EncodeToString(chunk), NextOffset: end, TotalBytes: transfer.size}
		transfer.nextOffset = end
		transfer.expires = time.Now().Add(desktopTransferTTL)
		if end == transfer.size {
			transfer.dispose()
			delete(store.snapshots, input.TransferID)
		}
		return reply(result, nil)
	case DesktopTransferCancelRequest:
		input, parseErr := decodeStrictJSON[transferTokenInput](invocation.Input)
		if parseErr != nil || input.TransferID == "" {
			return reply(nil, desktopProtocolError(desktopprotocol.ErrorInvalidArgument, "invalid desktop transfer cancellation"))
		}
		store.mu.Lock()
		defer store.mu.Unlock()
		store.sweepLocked(time.Now())
		item := store.snapshots[input.TransferID]
		if item == nil || item.binding != binding {
			return reply(transferCancelResult{Cancelled: false}, nil)
		}
		item.dispose()
		delete(store.snapshots, input.TransferID)
		return reply(transferCancelResult{Cancelled: true}, nil)
	default:
		return reply(nil, desktopProtocolError(desktopprotocol.ErrorUnsupported, "unknown desktop transfer operation"))
	}
}
