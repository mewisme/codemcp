package macipc

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

func testScope() Scope {
	return Scope{WorkspaceID: "ws_example", AttemptID: "attempt_1", WorkspaceRoot: "/work/project", Root: "/private/worker/run", WorkerUID: 503}
}

func testKey() []byte { return bytes.Repeat([]byte{0xa5}, 32) }

func TestSignedProbeAlwaysNotReady(t *testing.T) {
	key := testKey()
	req, err := newRequest(testScope(), key)
	if err != nil || !validRequest(req, testScope(), key, time.Now()) {
		t.Fatalf("request: %v", err)
	}
	resp := newResponse(req, key)
	if !validResponse(resp, req, key) || resp.State != StatusNotReady {
		t.Fatal("not-ready response rejected")
	}
	resp.State = "READY"
	resp.MAC = signResponse(resp, key)
	if validResponse(resp, req, key) {
		t.Fatal("positive readiness without OS proof")
	}
	req.Operation = "worker.provision"
	req.MAC = signRequest(req, key)
	if validRequest(req, testScope(), key, time.Now()) {
		t.Fatal("mutating operations must be denied")
	}
}

func TestScopedHMACAndTimeWindow(t *testing.T) {
	key := testKey()
	req, _ := newRequest(testScope(), key)
	other := testScope()
	other.AttemptID = "another_attempt"
	if validRequest(req, other, key, time.Now()) {
		t.Fatal("wrong scope")
	}
	req.Scope = other
	if validRequest(req, other, key, time.Now()) {
		t.Fatal("forged scope")
	}
	req.Scope = testScope()
	req.MAC = signRequest(req, key)
	if validRequest(req, req.Scope, bytes.Repeat([]byte{1}, 32), time.Now()) {
		t.Fatal("wrong account key")
	}
	if validRequest(req, req.Scope, key, time.Now().Add(MaxNonceAge+2*time.Second)) {
		t.Fatal("expired grant")
	}
	req.IssuedAt = time.Now().Add(MaxClockSkew + 2*time.Second).Unix()
	req.MAC = signRequest(req, key)
	if validRequest(req, req.Scope, key, time.Now()) {
		t.Fatal("future grant")
	}
}

func TestStrictFraming(t *testing.T) {
	req, _ := newRequest(testScope(), testKey())
	var buf bytes.Buffer
	if err := writeFrame(&buf, req); err != nil {
		t.Fatal(err)
	}
	var got Request
	if err := readFrame(&buf, &got); err != nil || got != req {
		t.Fatalf("roundtrip: %v", err)
	}
	invalid := []string{
		`{"version":1,"version":1,"operation":"helper.probe","scope":{},"nonce":"n","issued_at":1,"mac":"m"}`,
		`{"Version":1,"operation":"helper.probe","scope":{},"nonce":"n","issued_at":1,"mac":"m"}`,
		`{"version":1,"operation":"helper.probe","scope":{"workspace_id":"x","workspace_id":"y","attempt_id":"a","workspace_root":"/a","root":"/b","worker_uid":3},"nonce":"n","issued_at":1,"mac":"m"}`,
		`{"version":1,"operation":"helper.probe","scope":{"workspace_id":"x","attempt_id":"a","workspace_root":"/a","root":"/b","worker_uid":3},"nonce":"n","issued_at":1,"mac":"m","extra":1}`,
		`{"version":1,"operation":"helper.probe","scope":{"workspace_id":null,"attempt_id":"a","workspace_root":"/a","root":"/b","worker_uid":3},"nonce":"n","issued_at":1,"mac":"m"}`,
	}
	for _, data := range invalid {
		if strictJSON([]byte(data), &got) == nil {
			t.Fatalf("accepted invalid JSON: %s", data)
		}
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], MaxFrameBytes+1)
	if !errors.Is(readFrame(bytes.NewReader(header[:]), &got), ErrProtocol) {
		t.Fatal("oversized frame accepted")
	}
	binary.BigEndian.PutUint32(header[:], 0)
	if !errors.Is(readFrame(bytes.NewReader(header[:]), &got), ErrProtocol) {
		t.Fatal("empty frame accepted")
	}
	binary.BigEndian.PutUint32(header[:], 7)
	if !errors.Is(readFrame(bytes.NewReader(header[:]), &got), io.EOF) {
		t.Fatal("truncated frame accepted")
	}
}

func TestResponseIsBoundToRequest(t *testing.T) {
	key := testKey()
	req, _ := newRequest(testScope(), key)
	resp := newResponse(req, key)
	resp.Nonce = strings.Repeat("a", 64)
	resp.MAC = signResponse(resp, key)
	if validResponse(resp, req, key) {
		t.Fatal("wrong nonce")
	}
	resp = newResponse(req, key)
	resp.RequestDigest = strings.Repeat("a", 64)
	resp.MAC = signResponse(resp, key)
	if validResponse(resp, req, key) {
		t.Fatal("wrong digest")
	}
	raw, err := json.Marshal(newResponse(req, key))
	if err != nil {
		t.Fatal(err)
	}
	var out Response
	if strictJSON(raw, &out) != nil {
		t.Fatal("valid response rejected")
	}
}

func TestScopePathAndConfigValidation(t *testing.T) {
	scope := testScope()
	if !validScope(scope) {
		t.Fatal("valid scope rejected")
	}
	scope.Root = scope.WorkspaceRoot + "/worker"
	if validScope(scope) {
		t.Fatal("worker root overlaps workspace")
	}
	scope = testScope()
	scope.Root = "/private/../root"
	if validScope(scope) {
		t.Fatal("noncanonical worker root")
	}
	cfg := Config{SocketPath: "/private/run/helper.sock", PlistPath: "/Library/LaunchDaemons/a.plist", HelperPath: "/usr/local/libexec/helper", ControllerKeyPath: "/Users/controller/.private/key", HelperKeyPath: "/private/var/db/helper/key", ReplayDir: "/private/var/db/codemcp-replay", Label: "org.codemcp.helper", ControllerUID: 502, WorkerUID: 503, SocketGID: 504, Scope: testScope()}
	if !validConfig(cfg) {
		t.Fatal("valid config rejected")
	}
	cfg.ControllerKeyPath = cfg.HelperKeyPath
	if validConfig(cfg) {
		t.Fatal("shared key path accepted")
	}
	cfg.ControllerKeyPath = "/Users/controller/.private/key"
	for _, replayDir := range []string{"", "/private/var/db/helper", "/private/var/db/helper/key", "/work", "/private/worker", "/private/run/helper.sock", "/private/var/db/../codemcp-replay"} {
		cfg.ReplayDir = replayDir
		if validConfig(cfg) {
			t.Fatalf("unsafe replay directory accepted: %q", replayDir)
		}
	}
}
