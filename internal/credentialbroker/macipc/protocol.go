package macipc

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
	"path/filepath"
	"strings"
	"time"
	"unicode"
)

const (
	Version        = 1
	MaxFrameBytes  = 8192
	OperationProbe = "helper.probe"
	StatusNotReady = "NOT_READY"
	MaxClockSkew   = 30 * time.Second
	MaxNonceAge    = 90 * time.Second
	MaxNonces      = 4096
)

var (
	ErrUnsupported = errors.New("macipc: Darwin privileged helper required")
	ErrIdentity    = errors.New("macipc: OS identity or pinned descriptor mismatch")
	ErrPolicy      = errors.New("macipc: independent launchd policy not verified")
	ErrProtocol    = errors.New("macipc: invalid bounded protocol")
	ErrAuth        = errors.New("macipc: operation authentication denied")
	ErrNotReady    = errors.New("macipc: independent worker access proof unavailable")
)

type Config struct {
	SocketPath        string        `json:"socket_path"`
	PlistPath         string        `json:"plist_path"`
	HelperPath        string        `json:"helper_path"`
	Label             string        `json:"label"`
	ControllerKeyPath string        `json:"controller_key_path"`
	HelperKeyPath     string        `json:"helper_key_path"`
	ReplayDir         string        `json:"replay_dir"`
	ControllerUID     uint32        `json:"controller_uid"`
	WorkerUID         uint32        `json:"worker_uid"`
	SocketGID         uint32        `json:"socket_gid"`
	Scope             Scope         `json:"scope"`
	Worker            *WorkerPolicy `json:"worker,omitempty"`
}

type Scope struct {
	WorkspaceID   string `json:"workspace_id"`
	AttemptID     string `json:"attempt_id"`
	WorkspaceRoot string `json:"workspace_root"`
	Root          string `json:"root"`
	WorkerUID     uint32 `json:"worker_uid"`
}

type Request struct {
	Version   int    `json:"version"`
	Operation string `json:"operation"`
	Scope     Scope  `json:"scope"`
	Nonce     string `json:"nonce"`
	IssuedAt  int64  `json:"issued_at"`
	MAC       string `json:"mac"`
}

type Response struct {
	Version       int    `json:"version"`
	State         string `json:"state"`
	Nonce         string `json:"nonce"`
	RequestDigest string `json:"request_digest"`
	MAC           string `json:"mac"`
}

func canonical(path string) bool {
	return filepath.IsAbs(path) && filepath.Clean(path) == path && path != "/" &&
		!strings.ContainsRune(path, 0) && !strings.Contains(path, "//") && len(path) <= 1024
}

func token(value string) bool {
	if len(value) == 0 || len(value) > 128 {
		return false
	}
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.') {
			return false
		}
	}
	return true
}

func validScope(s Scope) bool {
	if !token(s.WorkspaceID) || !token(s.AttemptID) || !canonical(s.WorkspaceRoot) ||
		!canonical(s.Root) || s.WorkerUID == 0 {
		return false
	}
	root := s.Root + "/"
	workspace := s.WorkspaceRoot + "/"
	return s.Root != s.WorkspaceRoot && !strings.HasPrefix(root, workspace) && !strings.HasPrefix(workspace, root)
}

func validConfig(cfg Config) bool {
	return canonical(cfg.SocketPath) && len(cfg.SocketPath) <= 103 && canonical(cfg.PlistPath) &&
		canonical(cfg.HelperPath) && canonical(cfg.ControllerKeyPath) && canonical(cfg.HelperKeyPath) &&
		validReplayDirectory(cfg) &&
		cfg.ControllerKeyPath != cfg.HelperKeyPath && cfg.PlistPath != cfg.HelperPath &&
		cfg.Label != "" && token(cfg.Label) && cfg.ControllerUID != 0 && cfg.WorkerUID != 0 &&
		cfg.ControllerUID != cfg.WorkerUID && cfg.SocketGID != 0 && validScope(cfg.Scope) &&
		cfg.Scope.WorkerUID == cfg.WorkerUID && validWorkerPolicy(cfg)
}

func overlapsPath(a, b string) bool {
	return a == b || strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

func validReplayDirectory(cfg Config) bool {
	if !canonical(cfg.ReplayDir) || cfg.ReplayDir == "/private" {
		return false
	}
	for _, path := range []string{cfg.SocketPath, cfg.PlistPath, cfg.HelperPath, cfg.ControllerKeyPath, cfg.HelperKeyPath, cfg.Scope.Root, cfg.Scope.WorkspaceRoot} {
		if !canonical(path) || overlapsPath(cfg.ReplayDir, path) {
			return false
		}
	}
	return true
}

func signRequest(req Request, key []byte) string {
	req.MAC = ""
	data, _ := json.Marshal(req)
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte("codemcp/mac-helper/request/v1\x00"))
	_, _ = mac.Write(data)
	return hex.EncodeToString(mac.Sum(nil))
}

func signResponse(resp Response, key []byte) string {
	resp.MAC = ""
	data, _ := json.Marshal(resp)
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte("codemcp/mac-helper/response/v1\x00"))
	_, _ = mac.Write(data)
	return hex.EncodeToString(mac.Sum(nil))
}

func equalMAC(received string, expected string) bool {
	if len(received) != 64 || len(expected) != 64 {
		return false
	}
	actual, err := hex.DecodeString(received)
	if err != nil || hex.EncodeToString(actual) != received {
		return false
	}
	want, _ := hex.DecodeString(expected)
	return hmac.Equal(actual, want)
}

func newRequest(scope Scope, key []byte) (Request, error) {
	if !validScope(scope) || len(key) != 32 {
		return Request{}, ErrAuth
	}
	var nonce [32]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return Request{}, ErrAuth
	}
	req := Request{Version: Version, Operation: OperationProbe, Scope: scope,
		Nonce: hex.EncodeToString(nonce[:]), IssuedAt: time.Now().Unix()}
	req.MAC = signRequest(req, key)
	return req, nil
}

func validRequest(req Request, scope Scope, key []byte, now time.Time) bool {
	if req.Version != Version || req.Operation != OperationProbe || req.Scope != scope || !validScope(req.Scope) ||
		len(key) != 32 || len(req.Nonce) != 64 {
		return false
	}
	nonce, err := hex.DecodeString(req.Nonce)
	if err != nil || len(nonce) != 32 || hex.EncodeToString(nonce) != req.Nonce {
		return false
	}
	seconds := now.Unix()
	if req.IssuedAt < seconds-int64(MaxNonceAge/time.Second) || req.IssuedAt > seconds+int64(MaxClockSkew/time.Second) {
		return false
	}
	return equalMAC(req.MAC, signRequest(req, key))
}

func requestDigest(req Request) string {
	data, _ := json.Marshal(req)
	sum := sha256.Sum256(append([]byte("codemcp/mac-helper/digest/v1\x00"), data...))
	return hex.EncodeToString(sum[:])
}

func newResponse(req Request, key []byte) Response {
	r := Response{Version: Version, State: StatusNotReady, Nonce: req.Nonce, RequestDigest: requestDigest(req)}
	r.MAC = signResponse(r, key)
	return r
}

func validResponse(resp Response, req Request, key []byte) bool {
	return len(key) == 32 && resp.Version == Version && resp.State == StatusNotReady &&
		resp.Nonce == req.Nonce && resp.RequestDigest == requestDigest(req) &&
		equalMAC(resp.MAC, signResponse(resp, key))
}

func writeFrame(w io.Writer, value any) error {
	return writeFrameLimit(w, value, MaxFrameBytes)
}

func writeFrameLimit(w io.Writer, value any, limit int) error {
	if limit < 1 || limit > MaxWorkerFrameBytes {
		return ErrProtocol
	}
	data, err := json.Marshal(value)
	if err != nil || len(data) == 0 || len(data) > limit {
		return ErrProtocol
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(data)))
	for _, part := range [][]byte{header[:], data} {
		for len(part) > 0 {
			n, err := w.Write(part)
			if err != nil {
				return err
			}
			if n <= 0 {
				return io.ErrShortWrite
			}
			part = part[n:]
		}
	}
	return nil
}

func readFrame(r io.Reader, dst any) error {
	return readFrameLimit(r, dst, MaxFrameBytes)
}

func readFrameLimit(r io.Reader, dst any, limit int) error {
	data, err := readFrameData(r, limit)
	if err != nil {
		return err
	}
	return strictJSON(data, dst)
}

func readFrameData(r io.Reader, limit int) ([]byte, error) {
	if limit < 1 || limit > MaxWorkerFrameBytes {
		return nil, ErrProtocol
	}
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	size := binary.BigEndian.Uint32(header[:])
	if size == 0 || size > uint32(limit) {
		return nil, ErrProtocol
	}
	data := make([]byte, size)
	if _, err := io.ReadFull(r, data); err != nil {
		return nil, err
	}
	return data, nil
}

func strictJSON(data []byte, dst any) error {
	var top map[string]json.RawMessage
	var fields []string
	switch dst.(type) {
	case *Request:
		fields = []string{"version", "operation", "scope", "nonce", "issued_at", "mac"}
	case *Response:
		fields = []string{"version", "state", "nonce", "request_digest", "mac"}
	case *WorkerRequest:
		return decodeWorkerFrame(data, dst)
	case *WorkerResponse:
		return decodeWorkerFrame(data, dst)
	default:
		return ErrProtocol
	}
	check := json.NewDecoder(bytes.NewReader(data))
	if err := scanJSON(check, 0); err != nil {
		return err
	}
	if _, err := check.Token(); err != io.EOF {
		return ErrProtocol
	}
	if err := json.Unmarshal(data, &top); err != nil || !exactFields(top, fields) {
		return ErrProtocol
	}
	if _, ok := dst.(*Request); ok {
		var scope map[string]json.RawMessage
		if json.Unmarshal(top["scope"], &scope) != nil || !exactFields(scope, []string{"workspace_id", "attempt_id", "workspace_root", "root", "worker_uid"}) {
			return ErrProtocol
		}
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return ErrProtocol
	}
	return nil
}

func exactFields(fields map[string]json.RawMessage, expected []string) bool {
	if len(fields) != len(expected) {
		return false
	}
	for _, key := range expected {
		value, ok := fields[key]
		if !ok || bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return false
		}
	}
	return true
}

func scanJSON(dec *json.Decoder, depth int) error {
	if depth > 8 {
		return ErrProtocol
	}
	t, err := dec.Token()
	if err != nil {
		return ErrProtocol
	}
	delim, ok := t.(json.Delim)
	if !ok {
		return nil
	}
	if delim != '{' && delim != '[' {
		return ErrProtocol
	}
	seen := make(map[string]bool)
	for dec.More() {
		if delim == '{' {
			name, err := dec.Token()
			key, ok := name.(string)
			key = foldJSONKey(key)
			if err != nil || !ok || seen[key] {
				return ErrProtocol
			}
			seen[key] = true
		}
		if err := scanJSON(dec, depth+1); err != nil {
			return err
		}
	}
	closing, err := dec.Token()
	if err != nil || closing != json.Delim('}') && delim == '{' || closing != json.Delim(']') && delim == '[' {
		return ErrProtocol
	}
	return nil
}

func foldJSONKey(key string) string {
	return strings.Map(func(r rune) rune {
		least := r
		for next := unicode.SimpleFold(r); next != r; next = unicode.SimpleFold(next) {
			if next < least {
				least = next
			}
		}
		return least
	}, key)
}
