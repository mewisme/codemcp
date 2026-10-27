package windowsipc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func workerFixture() Config {
	cfg := fixture()
	cfg.WorkerGrantKey = bytes.Repeat([]byte{0x91}, 32)
	return cfg
}

func workerRequestFixture(t *testing.T) (Config, WorkerRequest) {
	t.Helper()
	cfg := workerFixture()
	payload := []byte(`{"request":{"workspace_id":"ws1","attempt_id":"attempt1"},"grants":[{"id":"one"},{"id":"two"}]}`)
	if !validWorkerPayload(payload) {
		t.Fatal("worker payload rejected")
	}
	req, err := NewWorkerRequest(cfg, WorkerProvisionOperation, payload)
	if err != nil {
		t.Fatalf("worker request rejected: %v", err)
	}
	req.Grant, err = IssueOperationGrant(cfg.WorkerGrantKey, req, 20*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	return cfg, req
}

func TestWorkerOperationRequiresIndependentGrant(t *testing.T) {
	cfg, req := workerRequestFixture(t)
	if err := verifyWorkerRequest(req, cfg, time.Now()); err != nil {
		t.Fatalf("authorized worker request was rejected: %v", err)
	}
	var frame bytes.Buffer
	if err := writeFrameLimit(&frame, req, MaxWorkerFrameBytes); err != nil {
		t.Fatal(err)
	}
	payload, err := readFrameLimit(&frame, MaxWorkerFrameBytes)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := decodeWorkerRequest(payload)
	if err != nil || verifyWorkerRequest(decoded, cfg, time.Now()) != nil {
		t.Fatalf("worker frame failed authorization: %v", err)
	}
	receipt, err := newWorkerReceipt(req, cfg.Key)
	if err != nil || VerifyWorkerReceipt(receipt, req, cfg.Key) != nil {
		t.Fatalf("operation receipt not verified: %v", err)
	}
	if receipt.State != "APPLIED" || receipt.State == "READY" {
		t.Fatal("worker operation misreported readiness")
	}
	inspectReceipt, err := newReceipt(req.Request, cfg.Key)
	if err != nil || !errors.Is(VerifyWorkerReceipt(inspectReceipt, req, cfg.Key), ErrDenied) {
		t.Fatal("status-only acknowledgement accepted as operation completion")
	}
	cfg.WorkerGrantKey = nil
	if !errors.Is(verifyWorkerRequest(req, cfg, time.Now()), ErrDenied) {
		t.Fatal("transport signing alone authorized worker operation")
	}
	cfg.WorkerGrantKey = bytes.Clone(cfg.Key)
	if !errors.Is(verifyWorkerRequest(req, cfg, time.Now()), ErrDenied) {
		t.Fatal("reusing transport key as operation-grant key was accepted")
	}
}

func TestWorkerOperationRejectsTamperingAndCrossScopeGrants(t *testing.T) {
	cfg, base := workerRequestFixture(t)
	cases := map[string]func(*WorkerRequest){
		"operation":            func(r *WorkerRequest) { r.Request.Operation = WorkerReleaseOperation },
		"worker SID":           func(r *WorkerRequest) { r.Request.WorkerSID = cfg.ControllerSID },
		"controller SID":       func(r *WorkerRequest) { r.Request.ControllerSID = cfg.WorkerSID },
		"scope":                func(r *WorkerRequest) { r.Request.Scope.Name = "other" },
		"request nonce":        func(r *WorkerRequest) { r.Request.Nonce = strings.Repeat("0", 32) },
		"request MAC":          func(r *WorkerRequest) { r.Request.MAC = strings.Repeat("0", 64) },
		"payload":              func(r *WorkerRequest) { r.Payload = []byte(`{"request":{},"grants":[]}`) },
		"grant request digest": func(r *WorkerRequest) { r.Grant.RequestDigest = strings.Repeat("0", 64) },
		"grant payload digest": func(r *WorkerRequest) { r.Grant.PayloadDigest = strings.Repeat("0", 64) },
		"grant MAC":            func(r *WorkerRequest) { r.Grant.MAC = strings.Repeat("0", 64) },
		"grant nonce":          func(r *WorkerRequest) { r.Grant.Nonce = strings.Repeat("0", 32) },
		"grant lifetime":       func(r *WorkerRequest) { r.Grant.ExpiresAt = r.Grant.IssuedAt + 60 },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			req := base
			mutate(&req)
			if !errors.Is(verifyWorkerRequest(req, cfg, time.Now()), ErrDenied) {
				t.Fatal("modified worker operation was authorized")
			}
		})
	}
	if !errors.Is(verifyWorkerRequest(base, cfg, time.Now().Add(31*time.Second)), ErrDenied) {
		t.Fatal("expired grant accepted")
	}
	if !errors.Is(verifyWorkerRequest(base, cfg, time.Now().Add(-10*time.Second)), ErrDenied) {
		t.Fatal("not-yet-issued grant accepted")
	}
	other, err := NewWorkerRequest(cfg, WorkerProvisionOperation, base.Payload)
	if err != nil {
		t.Fatal(err)
	}
	other.Grant = base.Grant
	if !errors.Is(verifyWorkerRequest(other, cfg, time.Now()), ErrDenied) {
		t.Fatal("grant reused for another nonce")
	}
	cfg.WorkerGrantKey = bytes.Repeat([]byte{3}, 32)
	if !errors.Is(verifyWorkerRequest(base, cfg, time.Now()), ErrDenied) {
		t.Fatal("incorrect grant signing authority authorized operation")
	}
}

func TestWorkerGrantBoundsAndWireStrictness(t *testing.T) {
	cfg, base := workerRequestFixture(t)
	for _, op := range []string{InspectOperation, "credential.read", "worker.start", "worker.other"} {
		if _, err := NewWorkerRequest(cfg, op, base.Payload); !errors.Is(err, ErrInvalid) {
			t.Fatalf("unapproved operation %q accepted", op)
		}
	}
	for _, payload := range [][]byte{
		[]byte("[]"), []byte("null"), []byte(`{"a":1,"a":2}`),
		[]byte(`{"X":1,"x":2}`), []byte(`{"nested":{"A":1,"a":2}}`),
		bytes.Repeat([]byte("x"), MaxWorkerPayloadBytes+1),
	} {
		if _, err := NewWorkerRequest(cfg, WorkerVerifyOperation, payload); !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid worker payload accepted: %q", payload[:min(len(payload), 80)])
		}
	}
	if _, err := IssueOperationGrant(cfg.WorkerGrantKey, base, time.Millisecond); !errors.Is(err, ErrInvalid) {
		t.Fatal("sub-second grant accepted")
	}
	if _, err := IssueOperationGrant(cfg.WorkerGrantKey, base, time.Minute); !errors.Is(err, ErrInvalid) {
		t.Fatal("unbounded grant lifetime accepted")
	}
	valid, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string][]byte{
		"extra":                 bytes.Replace(valid, []byte(`"request":`), []byte(`"extra":1,"request":`), 1),
		"duplicate":             bytes.Replace(valid, []byte(`"grant":`), []byte(`"grant":{},"grant":`), 1),
		"unknown grant field":   bytes.Replace(valid, []byte(`"issued_at":`), []byte(`"unexpected":1,"issued_at":`), 1),
		"duplicate payload":     bytes.Replace(valid, []byte(`"request":{"workspace_id":"ws1"`), []byte(`"request":{"workspace_id":"ws1","workspace_id":"ws1"`), 1),
		"unknown request field": bytes.Replace(valid, []byte(`"service_name":`), []byte(`"extra":1,"service_name":`), 1),
		"trailing":              append(bytes.Clone(valid), []byte("{}")...),
	}
	for name, frame := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := decodeWorkerRequest(frame); !errors.Is(err, ErrInvalid) {
				t.Fatal("ambiguous worker JSON accepted")
			}
		})
	}
	var huge bytes.Buffer
	if err := writeFrameLimit(&huge, bytes.Repeat([]byte("a"), MaxWorkerFrameBytes), MaxWorkerFrameBytes); !errors.Is(err, ErrInvalid) {
		t.Fatal("oversize frame written")
	}
}

func TestWorkerGrantReceiptRequiresAppliedOperation(t *testing.T) {
	cfg, req := workerRequestFixture(t)
	receipt, _ := newWorkerReceipt(req, cfg.Key)
	for name, mutate := range map[string]func(*Receipt){
		"READY":            func(r *Receipt) { r.State = "READY" },
		"ACKNOWLEDGED":     func(r *Receipt) { r.State = "ACKNOWLEDGED" },
		"forged operation": func(r *Receipt) { r.Operation = WorkerVerifyOperation },
		"forged digest":    func(r *Receipt) { r.RequestDigest = strings.Repeat("0", 64) },
		"forged mac":       func(r *Receipt) { r.MAC = strings.Repeat("0", 64) },
	} {
		t.Run(name, func(t *testing.T) {
			altered := receipt
			mutate(&altered)
			if !errors.Is(VerifyWorkerReceipt(altered, req, cfg.Key), ErrDenied) {
				t.Fatal("unverified operation receipt accepted")
			}
		})
	}
}

func TestWorkerExecutionFailsClosedAndConsumesBeforeSideEffect(t *testing.T) {
	cfg, req := workerRequestFixture(t)
	seen := map[string]bool{}
	consumed := 0
	invoked := 0
	consume := func(r Request) error {
		if seen[r.Nonce] {
			return ErrDenied
		}
		seen[r.Nonce] = true
		consumed++
		return nil
	}
	handler := func(ctx context.Context, operation string, payload []byte) error {
		if operation != WorkerProvisionOperation || !bytes.Equal(payload, req.Payload) {
			t.Fatal("handler received a different authorized operation")
		}
		invoked++
		return nil
	}
	bad := req
	bad.Grant.MAC = strings.Repeat("0", 64)
	if _, err := executeWorkerOperation(context.Background(), cfg, bad, time.Now(), consume, handler); !errors.Is(err, ErrDenied) || consumed != 0 || invoked != 0 {
		t.Fatal("invalid grant reached replay journal or handler")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := executeWorkerOperation(ctx, cfg, req, time.Now(), consume, handler); !errors.Is(err, ErrDenied) || consumed != 0 {
		t.Fatal("cancelled request consumed a grant")
	}
	receipt, err := executeWorkerOperation(context.Background(), cfg, req, time.Now(), consume, handler)
	if err != nil || VerifyWorkerReceipt(receipt, req, cfg.Key) != nil || consumed != 1 || invoked != 1 {
		t.Fatalf("authorized operation not executed exactly once: %v", err)
	}
	if _, err := executeWorkerOperation(context.Background(), cfg, req, time.Now(), consume, handler); !errors.Is(err, ErrDenied) || invoked != 1 {
		t.Fatal("replayed request executed")
	}
	second, err := NewWorkerRequest(cfg, WorkerReleaseOperation, []byte(`{"request":{"workspace_id":"ws1"}}`))
	if err != nil {
		t.Fatal(err)
	}
	second.Grant, err = IssueOperationGrant(cfg.WorkerGrantKey, second, 15*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if receipt, err := executeWorkerOperation(context.Background(), cfg, second, time.Now(), consume, func(context.Context, string, []byte) error { return ErrDenied }); !errors.Is(err, ErrDenied) || receipt.State != "" || consumed != 2 {
		t.Fatal("failed worker side effect emitted completion or skipped nonce consumption")
	}
}
