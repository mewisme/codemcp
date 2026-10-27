package windowsipc

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"strconv"
	"strings"
	"time"
)

const (
	WorkerProvisionOperation = "worker.provision"
	WorkerVerifyOperation    = "worker.verify"
	WorkerReleaseOperation   = "worker.release"
	MaxWorkerPayloadBytes    = 48 << 10
	MaxGrantLifetime         = 30 * time.Second
)

type WorkerOperationHandler func(context.Context, string, []byte) error

type OperationGrant struct {
	Version       int    `json:"version"`
	RequestDigest string `json:"request_digest"`
	PayloadDigest string `json:"payload_digest"`
	Nonce         string `json:"nonce"`
	IssuedAt      int64  `json:"issued_at"`
	ExpiresAt     int64  `json:"expires_at"`
	MAC           string `json:"mac"`
}

type WorkerRequest struct {
	Request Request         `json:"request"`
	Grant   OperationGrant  `json:"grant"`
	Payload json.RawMessage `json:"payload"`
}

func validWorkerOperation(operation string) bool {
	switch operation {
	case WorkerProvisionOperation, WorkerVerifyOperation, WorkerReleaseOperation:
		return true
	default:
		return false
	}
}

func validWorkerPayload(raw []byte) bool {
	if len(raw) < 2 || len(raw) > MaxWorkerPayloadBytes || !json.Valid(raw) {
		return false
	}
	if bytes.TrimSpace(raw)[0] != '{' {
		return false
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if checkJSONValue(decoder, 0) != nil {
		return false
	}
	_, err := decoder.Token()
	return err == io.EOF
}

func checkJSONValue(d *json.Decoder, depth int) error {
	if depth > 32 {
		return ErrInvalid
	}
	token, err := d.Token()
	if err != nil {
		return ErrInvalid
	}
	delim, ok := token.(json.Delim)
	if !ok {
		return nil
	}
	if delim != '{' && delim != '[' {
		return ErrInvalid
	}
	seen := make(map[string]struct{})
	for d.More() {
		if delim == '{' {
			key, err := d.Token()
			if err != nil {
				return ErrInvalid
			}
			field, ok := key.(string)
			if !ok {
				return ErrInvalid
			}
			field = strings.ToLower(field)
			if _, found := seen[field]; found {
				return ErrInvalid
			}
			seen[field] = struct{}{}
		}
		if err := checkJSONValue(d, depth+1); err != nil {
			return err
		}
	}
	end, err := d.Token()
	if err != nil || delim == '{' && end != json.Delim('}') || delim == '[' && end != json.Delim(']') {
		return ErrInvalid
	}
	return nil
}

func workerPayloadDigest(payload []byte) string {
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func workerRequestDigest(req WorkerRequest) string {
	data, _ := json.Marshal(struct {
		Request Request         `json:"request"`
		Payload json.RawMessage `json:"payload"`
	}{req.Request, req.Payload})
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func grantMAC(grant OperationGrant, key []byte) []byte {
	return appendMACFields(key, "codemcp/windowsipc/worker-grant/v1", strconv.Itoa(grant.Version), grant.RequestDigest, grant.PayloadDigest, grant.Nonce, strconv.FormatInt(grant.IssuedAt, 10), strconv.FormatInt(grant.ExpiresAt, 10))
}

func NewWorkerRequest(cfg Config, operation string, payload []byte) (WorkerRequest, error) {
	if !validWorkerOperation(operation) || !validWorkerPayload(payload) {
		return WorkerRequest{}, ErrInvalid
	}
	req, err := NewRequest(cfg, InspectOperation)
	if err != nil {
		return WorkerRequest{}, err
	}
	req.Operation = operation
	req.MAC = hex.EncodeToString(requestMAC(req, cfg.Key))
	return WorkerRequest{Request: req, Payload: append(json.RawMessage(nil), payload...)}, nil
}

// IssueOperationGrant must run only within the independently authorized grant issuer.
func IssueOperationGrant(grantKey []byte, req WorkerRequest, lifetime time.Duration) (OperationGrant, error) {
	if len(grantKey) != 32 || lifetime < time.Second || lifetime > MaxGrantLifetime || !validWorkerOperation(req.Request.Operation) || !validWorkerPayload(req.Payload) || !validHex(req.Request.Nonce, 16) || !validHex(req.Request.MAC, 32) {
		return OperationGrant{}, ErrInvalid
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return OperationGrant{}, ErrDenied
	}
	now := time.Now().Unix()
	expiry := now + int64((lifetime+time.Second-1)/time.Second)
	grant := OperationGrant{Version: Version, RequestDigest: workerRequestDigest(req), PayloadDigest: workerPayloadDigest(req.Payload), Nonce: hex.EncodeToString(nonce[:]), IssuedAt: now, ExpiresAt: expiry}
	grant.MAC = hex.EncodeToString(grantMAC(grant, grantKey))
	return grant, nil
}

func verifyWorkerRequest(req WorkerRequest, cfg Config, now time.Time) error {
	if err := verifyWorkerTransportRequest(req, cfg); err != nil {
		return err
	}
	g := req.Grant
	current := now.Unix()
	if g.IssuedAt < current-int64(MaxGrantLifetime/time.Second) || g.IssuedAt > current+2 ||
		g.ExpiresAt <= g.IssuedAt || g.ExpiresAt > g.IssuedAt+int64(MaxGrantLifetime/time.Second) || current >= g.ExpiresAt {
		return ErrDenied
	}
	if len(cfg.WorkerGrantKey) != 32 || hmac.Equal(cfg.WorkerGrantKey, cfg.Key) {
		return ErrDenied
	}
	grantTag, _ := hex.DecodeString(g.MAC)
	if !hmac.Equal(grantTag, grantMAC(g, cfg.WorkerGrantKey)) {
		return ErrDenied
	}
	return nil
}

func verifyWorkerTransportRequest(req WorkerRequest, cfg Config) error {
	r := req.Request
	if len(cfg.Key) != 32 || !validWorkerOperation(r.Operation) || r.Version != Version || !validHex(r.Nonce, 16) || !validHex(r.MAC, 32) ||
		r.ServiceName != cfg.ServiceName || r.PipeName != cfg.PipeName || r.WorkerSID != cfg.WorkerSID ||
		r.ControllerSID != cfg.ControllerSID || r.BrokerSID != cfg.BrokerSID || r.BrokerImageSHA256 != cfg.BrokerImageSHA256 ||
		!validHex(r.BrokerImageSHA256, 32) || !validScope(r.Scope) || r.Scope != cfg.Scope || !validWorkerPayload(req.Payload) {
		return ErrDenied
	}
	tag, _ := hex.DecodeString(r.MAC)
	if !hmac.Equal(tag, requestMAC(r, cfg.Key)) {
		return ErrDenied
	}
	g := req.Grant
	if g.Version != Version || !validHex(g.RequestDigest, 32) || g.RequestDigest != workerRequestDigest(req) ||
		!validHex(g.PayloadDigest, 32) || g.PayloadDigest != workerPayloadDigest(req.Payload) ||
		!validHex(g.Nonce, 16) || !validHex(g.MAC, 32) {
		return ErrDenied
	}
	return nil
}

func decodeWorkerRequest(data []byte) (WorkerRequest, error) {
	var req WorkerRequest
	if len(data) == 0 || len(data) > MaxWorkerFrameBytes ||
		exactObject(data, "request", "grant", "payload") != nil {
		return req, ErrInvalid
	}
	var parts map[string]json.RawMessage
	if json.Unmarshal(data, &parts) != nil || !validWorkerPayload(parts["payload"]) ||
		exactObject(parts["grant"], "version", "request_digest", "payload_digest", "nonce", "issued_at", "expires_at", "mac") != nil {
		return req, ErrInvalid
	}
	r, err := decodeRequest(parts["request"])
	if err != nil || json.Unmarshal(parts["grant"], &req.Grant) != nil {
		return WorkerRequest{}, ErrInvalid
	}
	req.Request = r
	req.Payload = append(req.Payload, parts["payload"]...)
	return req, nil
}

func newWorkerReceipt(req WorkerRequest, key []byte) (Receipt, error) {
	if !validWorkerOperation(req.Request.Operation) {
		return Receipt{}, ErrDenied
	}
	out, err := newReceipt(req.Request, key)
	if err != nil {
		return out, err
	}
	out.State = "APPLIED"
	out.RequestDigest = workerRequestDigest(req)
	out.ResponseDigest = responseDigest(out)
	out.MAC = hex.EncodeToString(receiptMAC(out, key))
	return out, nil
}

func VerifyWorkerReceipt(receipt Receipt, req WorkerRequest, key []byte) error {
	if len(key) != 32 || !validWorkerOperation(req.Request.Operation) ||
		receipt.Version != Version || receipt.Operation != req.Request.Operation ||
		receipt.RequestNonce != req.Request.Nonce || receipt.State != "APPLIED" ||
		!validHex(receipt.BrokerNonce, 16) || receipt.BrokerNonce == req.Request.Nonce ||
		!validHex(receipt.RequestDigest, 32) || receipt.RequestDigest != workerRequestDigest(req) ||
		!validHex(receipt.ResponseDigest, 32) || receipt.ResponseDigest != responseDigest(receipt) ||
		!validHex(receipt.MAC, 32) {
		return ErrDenied
	}
	tag, _ := hex.DecodeString(receipt.MAC)
	if !hmac.Equal(tag, receiptMAC(receipt, key)) {
		return ErrDenied
	}
	return nil
}

func executeWorkerOperation(ctx context.Context, cfg Config, req WorkerRequest, now time.Time, consume func(Request) error, handler WorkerOperationHandler) (Receipt, error) {
	if ctx == nil || ctx.Err() != nil || consume == nil || handler == nil || verifyWorkerRequest(req, cfg, now) != nil {
		return Receipt{}, ErrDenied
	}
	if consume(req.Request) != nil || ctx.Err() != nil {
		return Receipt{}, ErrDenied
	}
	if handler(ctx, req.Request.Operation, append([]byte(nil), req.Payload...)) != nil || ctx.Err() != nil {
		return Receipt{}, ErrDenied
	}
	return newWorkerReceipt(req, cfg.Key)
}
