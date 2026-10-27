package credentialbroker

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

const (
	ProtocolVersion          = 1
	MaxFrameBytes            = 4096
	MaxWorkerFrameBytes      = 64 << 10
	IOTimeout                = 3 * time.Second
	WorkerOperationTimeout   = 60 * time.Second
	StatusNotReady           = "NOT_READY"
	OperationInspectScope    = "scope.inspect"
	OperationWorkerProvision = "worker.provision"
	OperationWorkerVerify    = "worker.verify"
	OperationWorkerRelease   = "worker.release"
)

var (
	ErrUnsupported = errors.New("credential broker: authenticated native transport unsupported on this platform")
	ErrIdentity    = errors.New("credential broker: independent broker and controller identities required")
	ErrProtocol    = errors.New("credential broker: invalid readiness protocol frame")
)

type Config struct {
	SocketPath    string
	BrokerUID     int
	ControllerUID int
	SocketGID     int
	PipeName      string
	BrokerSID     string
	ControllerSID string
}

type WorkerOperationHandler func(context.Context, string, []byte) error

type Status struct {
	Version int    `json:"version"`
	State   string `json:"state"`
}

type request struct {
	Version   int    `json:"version"`
	Operation string `json:"operation"`
}

type response struct {
	Version int    `json:"version"`
	State   string `json:"state"`
}

type scopeInspectionResponse struct {
	Version   int    `json:"version"`
	State     string `json:"state"`
	Operation string `json:"operation"`
	Nonce     string `json:"nonce"`
}

type workerOperationRequest struct {
	Version   int             `json:"version"`
	Operation string          `json:"operation"`
	RequestID string          `json:"request_id"`
	Payload   json.RawMessage `json:"payload"`
}

type workerOperationResponse struct {
	Version   int    `json:"version"`
	Operation string `json:"operation"`
	RequestID string `json:"request_id"`
	State     string `json:"state"`
}

func readFramePayload(conn io.Reader) ([]byte, error) {
	return readFramePayloadLimit(conn, MaxFrameBytes)
}

func readFramePayloadLimit(conn io.Reader, limit int) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(conn, header[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(header[:])
	if n == 0 || uint64(n) > uint64(limit) {
		return nil, ErrProtocol
	}
	buf := make([]byte, int(n))
	if _, err := io.ReadFull(conn, buf); err != nil {
		return nil, err
	}
	return buf, nil
}

func readFrame(conn io.Reader, dst any) error {
	return readFrameLimit(conn, dst, MaxFrameBytes)
}

func readFrameLimit(conn io.Reader, dst any, limit int) error {
	buf, err := readFramePayloadLimit(conn, limit)
	if err != nil {
		return err
	}
	if err := validateFrameObject(buf, dst); err != nil {
		return err
	}
	decoder := json.NewDecoder(bytes.NewReader(buf))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dst); err != nil {
		return fmt.Errorf("%w: invalid fields", ErrProtocol)
	}
	return nil
}

func readBrokerRequest(conn io.Reader) (request, *OperationEnvelope, *workerOperationRequest, error) {
	buf, err := readFramePayloadLimit(conn, MaxWorkerFrameBytes)
	if err != nil {
		return request{}, nil, nil, err
	}
	if len(buf) <= MaxFrameBytes && validateFrameObject(buf, &request{}) == nil {
		var req request
		if json.Unmarshal(buf, &req) != nil {
			return request{}, nil, nil, ErrProtocol
		}
		return req, nil, nil, nil
	}
	if validateFrameObject(buf, &workerOperationRequest{}) == nil {
		var req workerOperationRequest
		if json.Unmarshal(buf, &req) != nil || !validWorkerOperationRequest(req) {
			return request{}, nil, nil, ErrProtocol
		}
		return request{}, nil, &req, nil
	}
	envelope, err := DecodeOperationEnvelope(buf)
	if err != nil {
		return request{}, nil, nil, ErrProtocol
	}
	return request{}, &envelope, nil, nil
}

func validWorkerOperationRequest(req workerOperationRequest) bool {
	if req.Version != ProtocolVersion || !validWorkerOperation(req.Operation) || len(req.RequestID) != 32 ||
		len(req.Payload) == 0 || len(req.Payload) > MaxWorkerFrameBytes-256 || !json.Valid(req.Payload) {
		return false
	}
	if req.Payload[0] != '{' || req.Payload[len(req.Payload)-1] != '}' {
		return false
	}
	_, err := hex.DecodeString(req.RequestID)
	return err == nil && strings.ToLower(req.RequestID) == req.RequestID
}

func validWorkerOperation(operation string) bool {
	return operation == OperationWorkerProvision || operation == OperationWorkerVerify || operation == OperationWorkerRelease
}

func validateFrameObject(buf []byte, dst any) error {
	var allowed map[string]bool
	switch dst.(type) {
	case *request:
		allowed = map[string]bool{"version": true, "operation": true}
	case *response:
		allowed = map[string]bool{"version": true, "state": true}
	case *scopeInspectionResponse:
		allowed = map[string]bool{"version": true, "state": true, "operation": true, "nonce": true}
	case *workerOperationRequest:
		allowed = map[string]bool{"version": true, "operation": true, "request_id": true, "payload": true}
	case *workerOperationResponse:
		allowed = map[string]bool{"version": true, "operation": true, "request_id": true, "state": true}
	default:
		return ErrProtocol
	}
	decoder := json.NewDecoder(bytes.NewReader(buf))
	start, err := decoder.Token()
	if err != nil || start != json.Delim('{') {
		return ErrProtocol
	}
	seen := make(map[string]struct{}, 3)
	for decoder.More() {
		field, err := decoder.Token()
		if err != nil {
			return ErrProtocol
		}
		name, ok := field.(string)
		if !ok {
			return ErrProtocol
		}
		if !allowed[name] {
			return ErrProtocol
		}
		if _, duplicate := seen[name]; duplicate {
			return ErrProtocol
		}
		seen[name] = struct{}{}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return ErrProtocol
		}
		if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return ErrProtocol
		}
	}
	end, err := decoder.Token()
	if err != nil || end != json.Delim('}') {
		return ErrProtocol
	}
	if _, err := decoder.Token(); err != io.EOF {
		return ErrProtocol
	}
	if len(seen) != len(allowed) {
		return ErrProtocol
	}
	return nil
}

func writeFrame(conn io.Writer, value any) error {
	return writeFrameLimit(conn, value, MaxFrameBytes)
}

func writeFrameLimit(conn io.Writer, value any, limit int) error {
	buf, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if len(buf) == 0 || len(buf) > limit {
		return ErrProtocol
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(buf)))
	frame := append(header[:], buf...)
	for len(frame) != 0 {
		n, err := conn.Write(frame)
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		frame = frame[n:]
	}
	return nil
}
