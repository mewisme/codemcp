package windowsipc

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"strconv"
)

const Version = 1
const MaxFrameBytes = 4096
const MaxWorkerFrameBytes = 64 << 10
const InspectOperation = "scope.inspect"

var (
	ErrDenied      = errors.New("windows broker IPC: authorization denied")
	ErrUnsupported = errors.New("windows broker IPC: supported only on Windows")
	ErrInvalid     = errors.New("windows broker IPC: invalid configuration or frame")
)

type Scope struct {
	Domain  string `json:"domain"`
	Account string `json:"account"`
	Name    string `json:"name"`
}

type Config struct {
	ServiceName       string
	PipeName          string
	BrokerSID         string
	BrokerImageSHA256 string
	ControllerSID     string
	WorkerSID         string
	JournalDir        string
	Key               []byte
	WorkerGrantKey    []byte
	Scope             Scope
}

type Request struct {
	Version           int    `json:"version"`
	Operation         string `json:"operation"`
	ServiceName       string `json:"service_name"`
	PipeName          string `json:"pipe_name"`
	WorkerSID         string `json:"worker_sid"`
	ControllerSID     string `json:"controller_sid"`
	BrokerSID         string `json:"broker_sid"`
	BrokerImageSHA256 string `json:"broker_image_sha256"`
	Scope             Scope  `json:"scope"`
	Nonce             string `json:"nonce"`
	MAC               string `json:"mac"`
}

type Receipt struct {
	Version        int    `json:"version"`
	Operation      string `json:"operation"`
	RequestNonce   string `json:"request_nonce"`
	BrokerNonce    string `json:"broker_nonce"`
	State          string `json:"state"`
	RequestDigest  string `json:"request_digest"`
	ResponseDigest string `json:"response_digest"`
	MAC            string `json:"mac"`
}

func validToken(value string, limit int) bool {
	if len(value) == 0 || len(value) > limit {
		return false
	}
	for _, b := range []byte(value) {
		if !(b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '_' || b == '-' || b == '.' || b == ':' || b == '/') {
			return false
		}
	}
	return true
}

func validScope(s Scope) bool {
	return validToken(s.Domain, 128) && validToken(s.Account, 128) && validToken(s.Name, 128)
}

func validHex(s string, size int) bool {
	if len(s) != size*2 {
		return false
	}
	b, err := hex.DecodeString(s)
	return err == nil && hex.EncodeToString(b) == s
}

func appendMACFields(key []byte, fields ...string) []byte {
	m := hmac.New(sha256.New, key)
	for _, s := range fields {
		var n [4]byte
		binary.BigEndian.PutUint32(n[:], uint32(len(s)))
		m.Write(n[:])
		m.Write([]byte(s))
	}
	return m.Sum(nil)
}

func requestMAC(r Request, key []byte) []byte {
	return appendMACFields(key, "codemcp/windowsipc/request/v1", strconv.Itoa(r.Version), r.Operation, r.ServiceName, r.PipeName, r.WorkerSID, r.ControllerSID, r.BrokerSID, r.BrokerImageSHA256, r.Scope.Domain, r.Scope.Account, r.Scope.Name, r.Nonce)
}

func requestDigest(r Request) string {
	data, _ := json.Marshal(r)
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

func receiptMAC(r Receipt, key []byte) []byte {
	return appendMACFields(key, "codemcp/windowsipc/receipt/v1", strconv.Itoa(r.Version), r.Operation, r.RequestNonce, r.BrokerNonce, r.State, r.RequestDigest, r.ResponseDigest)
}

func responseDigest(r Receipt) string {
	data, _ := json.Marshal(struct {
		Version       int
		Operation     string
		RequestNonce  string
		BrokerNonce   string
		State         string
		RequestDigest string
	}{r.Version, r.Operation, r.RequestNonce, r.BrokerNonce, r.State, r.RequestDigest})
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

func NewRequest(cfg Config, operation string) (Request, error) {
	if len(cfg.Key) != 32 || !validToken(cfg.ServiceName, 96) || !validScope(cfg.Scope) || operation != InspectOperation || !validHex(cfg.BrokerImageSHA256, 32) || !validToken(cfg.WorkerSID, 128) || cfg.WorkerSID == cfg.BrokerSID || cfg.WorkerSID == cfg.ControllerSID || !validToken(cfg.BrokerSID, 128) || !validToken(cfg.ControllerSID, 128) || cfg.BrokerSID == cfg.ControllerSID {
		return Request{}, ErrInvalid
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return Request{}, ErrDenied
	}
	r := Request{Version: Version, Operation: operation, ServiceName: cfg.ServiceName, PipeName: cfg.PipeName, WorkerSID: cfg.WorkerSID, ControllerSID: cfg.ControllerSID, BrokerSID: cfg.BrokerSID, BrokerImageSHA256: cfg.BrokerImageSHA256, Scope: cfg.Scope, Nonce: hex.EncodeToString(nonce[:])}
	r.MAC = hex.EncodeToString(requestMAC(r, cfg.Key))
	return r, nil
}

func verifyRequest(r Request, cfg Config) error {
	if r.Version != Version || r.Operation != InspectOperation || !validScope(r.Scope) || !validHex(r.Nonce, 16) || !validHex(r.MAC, 32) ||
		r.ServiceName != cfg.ServiceName || r.PipeName != cfg.PipeName || r.WorkerSID != cfg.WorkerSID || r.ControllerSID != cfg.ControllerSID || r.BrokerSID != cfg.BrokerSID || r.BrokerImageSHA256 != cfg.BrokerImageSHA256 || !validHex(r.BrokerImageSHA256, 32) || r.Scope != cfg.Scope || len(cfg.Key) != 32 {
		return ErrDenied
	}
	tag, _ := hex.DecodeString(r.MAC)
	if !hmac.Equal(tag, requestMAC(r, cfg.Key)) {
		return ErrDenied
	}
	return nil
}

func newReceipt(r Request, key []byte) (Receipt, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return Receipt{}, ErrDenied
	}
	out := Receipt{Version: Version, Operation: r.Operation, RequestNonce: r.Nonce, BrokerNonce: hex.EncodeToString(nonce[:]), State: "ACKNOWLEDGED", RequestDigest: requestDigest(r)}
	out.ResponseDigest = responseDigest(out)
	out.MAC = hex.EncodeToString(receiptMAC(out, key))
	return out, nil
}

func VerifyReceipt(r Receipt, req Request, key []byte) error {
	if len(key) != 32 || r.Version != Version || r.Operation != req.Operation || r.RequestNonce != req.Nonce ||
		r.State != "ACKNOWLEDGED" || !validHex(r.BrokerNonce, 16) || r.BrokerNonce == req.Nonce ||
		!validHex(r.RequestDigest, 32) || r.RequestDigest != requestDigest(req) ||
		!validHex(r.ResponseDigest, 32) || r.ResponseDigest != responseDigest(r) || !validHex(r.MAC, 32) {
		return ErrDenied
	}
	tag, _ := hex.DecodeString(r.MAC)
	if !hmac.Equal(tag, receiptMAC(r, key)) {
		return ErrDenied
	}
	return nil
}

func exactObject(raw []byte, fields ...string) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	start, err := d.Token()
	if err != nil || start != json.Delim('{') {
		return ErrInvalid
	}
	allowed := make(map[string]bool, len(fields))
	for _, f := range fields {
		allowed[f] = true
	}
	seen := make(map[string]bool, len(fields))
	for d.More() {
		k, err := d.Token()
		name, ok := k.(string)
		if err != nil || !ok || !allowed[name] || seen[name] {
			return ErrInvalid
		}
		seen[name] = true
		var value json.RawMessage
		if d.Decode(&value) != nil || bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return ErrInvalid
		}
	}
	end, err := d.Token()
	if err != nil || end != json.Delim('}') {
		return ErrInvalid
	}
	if _, err := d.Token(); err != io.EOF || len(seen) != len(fields) {
		return ErrInvalid
	}
	return nil
}

func decodeRequest(data []byte) (Request, error) {
	var r Request
	if len(data) == 0 || len(data) > MaxFrameBytes || exactObject(data, "version", "operation", "service_name", "pipe_name", "worker_sid", "controller_sid", "broker_sid", "broker_image_sha256", "scope", "nonce", "mac") != nil {
		return r, ErrInvalid
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(data, &obj) != nil || exactObject(obj["scope"], "domain", "account", "name") != nil || json.Unmarshal(data, &r) != nil {
		return Request{}, ErrInvalid
	}
	return r, nil
}

func decodeReceipt(data []byte) (Receipt, error) {
	var r Receipt
	if len(data) == 0 || len(data) > MaxFrameBytes || exactObject(data, "version", "operation", "request_nonce", "broker_nonce", "state", "request_digest", "response_digest", "mac") != nil || json.Unmarshal(data, &r) != nil {
		return r, ErrInvalid
	}
	return r, nil
}

func writeFrame(w io.Writer, v any) error {
	data, err := json.Marshal(v)
	if err != nil || len(data) == 0 || len(data) > MaxFrameBytes {
		return ErrInvalid
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(data)))
	data = append(header[:], data...)
	for len(data) > 0 {
		n, err := w.Write(data)
		if err != nil {
			return err
		}
		if n <= 0 || n > len(data) {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}

func readFrame(r io.Reader) ([]byte, error) {
	return readFrameLimit(r, MaxFrameBytes)
}

func readFrameLimit(r io.Reader, limit int) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(header[:])
	if n == 0 || int64(n) > int64(limit) {
		return nil, ErrInvalid
	}
	data := make([]byte, int(n))
	if _, err := io.ReadFull(r, data); err != nil {
		return nil, err
	}
	return data, nil
}

func writeFrameLimit(w io.Writer, v any, limit int) error {
	data, err := json.Marshal(v)
	if err != nil || len(data) == 0 || len(data) > limit {
		return ErrInvalid
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(data)))
	data = append(header[:], data...)
	for len(data) > 0 {
		n, err := w.Write(data)
		if err != nil {
			return err
		}
		if n <= 0 || n > len(data) {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}
