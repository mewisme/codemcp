package credentialbroker

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"
)

const (
	ProtocolVersion       = 1
	MaxFrameBytes         = 4096
	IOTimeout             = 3 * time.Second
	StatusNotReady        = "NOT_READY"
	OperationInspectScope = "scope.inspect"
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

func readFramePayload(conn io.Reader) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(conn, header[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(header[:])
	if n == 0 || n > MaxFrameBytes {
		return nil, ErrProtocol
	}
	buf := make([]byte, int(n))
	if _, err := io.ReadFull(conn, buf); err != nil {
		return nil, err
	}
	return buf, nil
}

func readFrame(conn io.Reader, dst any) error {
	buf, err := readFramePayload(conn)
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

func readBrokerRequest(conn io.Reader) (request, *OperationEnvelope, error) {
	buf, err := readFramePayload(conn)
	if err != nil {
		return request{}, nil, err
	}
	if validateFrameObject(buf, &request{}) == nil {
		var req request
		if json.Unmarshal(buf, &req) != nil {
			return request{}, nil, ErrProtocol
		}
		return req, nil, nil
	}
	envelope, err := DecodeOperationEnvelope(buf)
	if err != nil {
		return request{}, nil, ErrProtocol
	}
	return request{}, &envelope, nil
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
	buf, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if len(buf) == 0 || len(buf) > MaxFrameBytes {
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
