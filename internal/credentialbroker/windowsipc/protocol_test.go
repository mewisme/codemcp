package windowsipc

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"testing"
)

func fixture() Config {
	return Config{
		ServiceName:       "codemcp-test-broker",
		PipeName:          `\\.\pipe\codemcp-test`,
		BrokerSID:         "S-1-5-18",
		BrokerImageSHA256: "4f2a3b1c5d6e7f8090abcdef0123456789abcdef0123456789abcdef01234567",
		ControllerSID:     "S-1-5-21-10-20-30-40",
		WorkerSID:         "S-1-5-21-10-20-30-41",
		Key:               bytes.Repeat([]byte{42}, 32),
		Scope:             Scope{Domain: "workspace", Account: "tenant1", Name: "inspect"},
	}
}

func TestSignedOperationAndReceipt(t *testing.T) {
	cfg := fixture()
	req, err := NewRequest(cfg, "scope.inspect")
	if err != nil || verifyRequest(req, cfg) != nil {
		t.Fatalf("cannot sign valid request: %v", err)
	}
	var buf bytes.Buffer
	if err := writeFrame(&buf, req); err != nil {
		t.Fatal(err)
	}
	data, err := readFrame(&buf)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := decodeRequest(data)
	if err != nil || parsed != req {
		t.Fatalf("decoded request differs: %v", err)
	}
	reply, err := newReceipt(req, cfg.Key)
	if err != nil || VerifyReceipt(reply, req, cfg.Key) != nil {
		t.Fatalf("invalid receipt: %v", err)
	}
	if reply.BrokerNonce == req.Nonce || reply.RequestDigest != requestDigest(req) {
		t.Fatal("receipt did not bind independent broker nonce and request digest")
	}
	var receiptFrame bytes.Buffer
	if err := writeFrame(&receiptFrame, reply); err != nil {
		t.Fatal(err)
	}
	data, err = readFrame(&receiptFrame)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := decodeReceipt(data)
	if err != nil || VerifyReceipt(decoded, req, cfg.Key) != nil {
		t.Fatalf("receipt frame invalid: %v", err)
	}
}

func TestSignedOperationRejectsTampering(t *testing.T) {
	cfg := fixture()
	req, err := NewRequest(cfg, "scope.inspect")
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(*Request){
		"wrong version":    func(r *Request) { r.Version++ },
		"wrong operation":  func(r *Request) { r.Operation = "scope.other" },
		"wrong service":    func(r *Request) { r.ServiceName = "another-service" },
		"wrong pipe":       func(r *Request) { r.PipeName = `\\.\pipe\other` },
		"wrong worker":     func(r *Request) { r.WorkerSID = cfg.ControllerSID },
		"wrong controller": func(r *Request) { r.ControllerSID = cfg.WorkerSID },
		"wrong broker":     func(r *Request) { r.BrokerSID = cfg.WorkerSID },
		"wrong image pin": func(r *Request) {
			r.BrokerImageSHA256 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
		},
		"wrong scope":   func(r *Request) { r.Scope.Name = "other" },
		"wrong nonce":   func(r *Request) { r.Nonce = "00000000000000000000000000000000" },
		"wrong mac":     func(r *Request) { r.MAC = "0000000000000000000000000000000000000000000000000000000000000000" },
		"uppercase mac": func(r *Request) { r.MAC = "ABCDEF0000000000000000000000000000000000000000000000000000000000" },
	}
	for label, mutate := range cases {
		t.Run(label, func(t *testing.T) {
			changed := req
			mutate(&changed)
			if !errors.Is(verifyRequest(changed, cfg), ErrDenied) {
				t.Fatal("tampered request authorized")
			}
		})
	}
	other := cfg
	other.Key = bytes.Repeat([]byte{1}, 32)
	if !errors.Is(verifyRequest(req, other), ErrDenied) {
		t.Fatal("wrong key authorized")
	}
}

func TestReceiptRejectsTampering(t *testing.T) {
	cfg := fixture()
	req, _ := NewRequest(cfg, "scope.inspect")
	reply, _ := newReceipt(req, cfg.Key)
	cases := map[string]func(*Receipt){
		"version":         func(r *Receipt) { r.Version = 2 },
		"operation":       func(r *Receipt) { r.Operation = "scope.other" },
		"nonce":           func(r *Receipt) { r.RequestNonce = "00000000000000000000000000000000" },
		"broker nonce":    func(r *Receipt) { r.BrokerNonce = req.Nonce },
		"state":           func(r *Receipt) { r.State = "READY" },
		"digest":          func(r *Receipt) { r.RequestDigest = "wrong" },
		"response digest": func(r *Receipt) { r.ResponseDigest = "wrong" },
		"mac":             func(r *Receipt) { r.MAC = "0000000000000000000000000000000000000000000000000000000000000000" },
	}
	for label, mutate := range cases {
		t.Run(label, func(t *testing.T) {
			bad := reply
			mutate(&bad)
			if !errors.Is(VerifyReceipt(bad, req, cfg.Key), ErrDenied) {
				t.Fatal("tampered receipt accepted")
			}
		})
	}
	other, _ := NewRequest(cfg, "scope.inspect")
	if !errors.Is(VerifyReceipt(reply, other, cfg.Key), ErrDenied) {
		t.Fatal("receipt accepted for another request")
	}
}

func TestStrictFramesAndBounds(t *testing.T) {
	cfg := fixture()
	req, _ := NewRequest(cfg, "scope.inspect")
	valid, _ := json.Marshal(req)
	var object map[string]json.RawMessage
	_ = json.Unmarshal(valid, &object)
	scope := string(object["scope"])
	for name, data := range map[string][]byte{
		"duplicate":       bytes.Replace(valid, []byte(`"version":1`), []byte(`"version":1,"version":1`), 1),
		"extra":           bytes.Replace(valid, []byte(`"version":1`), []byte(`"version":1,"extra":1`), 1),
		"duplicate scope": bytes.Replace(valid, []byte(scope), []byte(`{"domain":"workspace","domain":"workspace","account":"tenant1","name":"inspect"}`), 1),
		"null":            bytes.Replace(valid, []byte(`"operation":"scope.inspect"`), []byte(`"operation":null`), 1),
		"array":           []byte(`[]`),
		"trailing":        append(append([]byte{}, valid...), []byte(`{}`)...),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := decodeRequest(data); !errors.Is(err, ErrInvalid) {
				t.Fatalf("bad frame accepted: %v", err)
			}
		})
	}
	var oversized bytes.Buffer
	_ = binary.Write(&oversized, binary.BigEndian, uint32(MaxFrameBytes+1))
	if _, err := readFrame(&oversized); !errors.Is(err, ErrInvalid) {
		t.Fatalf("oversized frame accepted: %v", err)
	}
	if err := writeFrame(&bytes.Buffer{}, bytes.Repeat([]byte("x"), MaxFrameBytes)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("oversized write accepted: %v", err)
	}
	if _, err := readFrame(bytes.NewReader([]byte{0, 0, 0, 4, 'x'})); err == nil {
		t.Fatal("truncated frame accepted")
	}
}

func TestSigningNeedsExactKeyAndScope(t *testing.T) {
	cfg := fixture()
	cfg.Key = []byte("short")
	if _, err := NewRequest(cfg, "scope.inspect"); !errors.Is(err, ErrInvalid) {
		t.Fatal("short key accepted")
	}
	cfg = fixture()
	cfg.Scope = Scope{}
	if _, err := NewRequest(cfg, "scope.inspect"); !errors.Is(err, ErrInvalid) {
		t.Fatal("empty scope accepted")
	}
	cfg = fixture()
	cfg.BrokerImageSHA256 = ""
	if _, err := NewRequest(cfg, InspectOperation); !errors.Is(err, ErrInvalid) {
		t.Fatal("missing executable digest accepted")
	}
	cfg = fixture()
	if _, err := NewRequest(cfg, "a very bad operation"); !errors.Is(err, ErrInvalid) {
		t.Fatal("invalid operation accepted")
	}
	for _, name := range []string{"scope.grant", "credential.read", "worker.authorize", "scope.revoke"} {
		if _, err := NewRequest(cfg, name); !errors.Is(err, ErrInvalid) {
			t.Fatalf("unapproved operation %q could be signed", name)
		}
		req, _ := NewRequest(cfg, InspectOperation)
		req.Operation = name
		req.MAC = hex.EncodeToString(requestMAC(req, cfg.Key))
		if !errors.Is(verifyRequest(req, cfg), ErrDenied) {
			t.Fatalf("validly signed unapproved operation %q authorized", name)
		}
	}
}
