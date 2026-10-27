//go:build linux || darwin

package macipc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
	"go.mewis.me/codemcp/internal/testutil"
)

func workerPolicyFixture() Config {
	cfg := policyFixture()
	cfg.Worker = &WorkerPolicy{Config: worker.Config{BrokerUID: cfg.ControllerUID, BrokerGID: cfg.SocketGID,
		ControllerUID: 501, ControllerGID: 501, StagingParent: "/private/var/codemcp-workers", LeaseDir: "/private/var/db/codemcp-worker-leases",
		OperatorConfigRoots: []string{"/Users/operator/.cm"}}, WorkerGID: 505,
		GrantKeyPath: "/private/var/db/codemcp-root-grant-key/worker.key", GrantNonceDir: "/private/var/db/codemcp-root-grants",
		WorkspaceRoots: []string{"/Users/operator/project"}}
	return cfg
}

type protocolWorkerAuthority struct {
	calls  int
	report worker.AccessReport
}

func (a *protocolWorkerAuthority) ProvisionRoot(context.Context, worker.RootLease) error {
	a.calls++
	return nil
}
func (a *protocolWorkerAuthority) ReleaseRoot(context.Context, worker.RootLease) error {
	a.calls++
	return nil
}
func (a *protocolWorkerAuthority) InspectWorkerAccess(context.Context, worker.RootLease, []string) (worker.AccessReport, error) {
	a.calls++
	return a.report, nil
}

func workerProtocolFixture(t *testing.T) (Config, worker.RootLease, []byte, []byte, string, *worker.HMACGrantAuthority) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Getuid() == 0 {
		t.Skip("broker replay fixture requires a nonroot principal")
	}
	cfg := workerPolicyFixture()
	cfg.ControllerUID = uint32(os.Getuid())
	cfg.SocketGID = uint32(os.Getgid())
	cfg.WorkerUID = cfg.ControllerUID + 200
	cfg.Scope.WorkerUID = cfg.WorkerUID
	cfg.Worker.Config.BrokerUID = cfg.ControllerUID
	cfg.Worker.Config.BrokerGID = cfg.SocketGID
	cfg.Worker.Config.ControllerUID = cfg.ControllerUID + 100
	cfg.Worker.Config.ControllerGID = cfg.SocketGID + 100
	cfg.Worker.WorkerGID = cfg.SocketGID + 200
	lease := worker.RootLease{Request: worker.Request{WorkspaceID: "ws-worker", AttemptID: "attempt-worker", WorkspaceRoot: cfg.Worker.WorkspaceRoots[0],
		Root: filepath.Join(cfg.Worker.Config.StagingParent, "worker-one"), WorkerUID: cfg.WorkerUID, WorkerGID: cfg.Worker.WorkerGID}, File: worker.FileIdentity{Device: 11, Inode: 22}}
	transport := testKey()
	grantKey := bytes.Repeat([]byte{0x42}, 32)
	dir, err := testutil.MkdirTemp("mac-worker-grant-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = testutil.RemoveAll(dir) })
	store, err := credentialbroker.NewDurableOperationNonceStore(dir, os.Getuid())
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := worker.NewHMACGrantAuthority(grantKey, cfg.Worker.Config.BrokerUID, cfg.Worker.Config.ControllerUID, store)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(verifier.Close)
	return cfg, lease, transport, grantKey, dir, verifier
}

func signedWorkerRequest(t *testing.T, cfg Config, lease worker.RootLease, op worker.Operation, transport, grantKey []byte) WorkerRequest {
	t.Helper()
	scope, err := workerScope(cfg, lease, op)
	if err != nil {
		t.Fatal(err)
	}
	grant, err := worker.NewSignedWorkerGrant(scope, grantKey)
	if err != nil {
		t.Fatal(err)
	}
	req, err := newWorkerRequest(cfg, lease, grant, transport)
	if err != nil {
		t.Fatal(err)
	}
	return req
}

func completeWorkerReport(cfg Config, lease worker.RootLease) worker.AccessReport {
	r := worker.AccessReport{WorkerUID: lease.Request.WorkerUID, WorkerGID: lease.Request.WorkerGID, File: lease.File, WorkspaceRoot: lease.Request.WorkspaceRoot, WorkspaceAccessible: true}
	for _, name := range []string{"", "home", "home/.cm", "home/.config", "home/.local", "home/.local/share", "home/.local/state", "home/.cache", "run", "tmp", "home/AppData", "home/AppData/Roaming", "home/AppData/Local"} {
		r.Directories = append(r.Directories, worker.DirectoryEvidence{Path: filepath.Join(lease.Request.Root, name), UID: lease.Request.WorkerUID, GID: lease.Request.WorkerGID, Mode: 0700, Directory: true})
	}
	for _, path := range cfg.Worker.Config.OperatorConfigRoots {
		r.OperatorRoots = append(r.OperatorRoots, worker.DeniedPathEvidence{Path: path, DeniedRead: true, DeniedWrite: true, DeniedTraverse: true})
	}
	return r
}

func TestWorkerProtocolRequiresIndependentGrantAndPersistsReplay(t *testing.T) {
	cfg, lease, transport, key, dir, grants := workerProtocolFixture(t)
	a := &protocolWorkerAuthority{report: completeWorkerReport(cfg, lease)}
	spent := map[string]bool{}
	consume := func(nonce string) error {
		if spent[nonce] {
			return ErrAuth
		}
		spent[nonce] = true
		return nil
	}
	req := signedWorkerRequest(t, cfg, lease, worker.OperationProvision, transport, key)
	reply, err := executeWorkerRequest(t.Context(), cfg, req, transport, grants, a, consume)
	if err != nil || a.calls != 1 || !validWorkerResponse(cfg, reply, req, transport) || reply.State != WorkerApplied {
		t.Fatalf("scoped operation failed: %+v %v", reply, err)
	}
	if _, err := executeWorkerRequest(t.Context(), cfg, req, transport, grants, a, consume); err == nil || a.calls != 1 {
		t.Fatal("replayed grant repeated worker mutation")
	}
	store, err := credentialbroker.NewDurableOperationNonceStore(dir, os.Getuid())
	if err != nil {
		t.Fatal(err)
	}
	reopened, err := worker.NewHMACGrantAuthority(key, cfg.Worker.Config.BrokerUID, cfg.Worker.Config.ControllerUID, store)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	freshTransport, err := newWorkerRequest(cfg, lease, req.Grant, transport)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := executeWorkerRequest(t.Context(), cfg, freshTransport, transport, reopened, a, consume); err == nil || a.calls != 1 {
		t.Fatal("restart revived consumed grant")
	}
	wrong := signedWorkerRequest(t, cfg, lease, worker.OperationRelease, transport, transport)
	if _, err := executeWorkerRequest(t.Context(), cfg, wrong, transport, grants, a, consume); err == nil || a.calls != 1 {
		t.Fatal("transport key manufactured independent worker authority")
	}
	verify := signedWorkerRequest(t, cfg, lease, worker.OperationVerify, transport, key)
	response, err := executeWorkerRequest(t.Context(), cfg, verify, transport, grants, a, consume)
	if err != nil || !validWorkerResponse(cfg, response, verify, transport) {
		t.Fatalf("access report refused: %v", err)
	}
	response.AccessReport.OperatorRoots[0].DeniedRead = false
	response.MAC = signWorkerResponse(response, transport)
	if validWorkerResponse(cfg, response, verify, transport) {
		t.Fatal("signed but incomplete access evidence accepted")
	}
}

func TestWorkerProtocolBindsScopeInodeGrantAndReceipt(t *testing.T) {
	cfg, lease, transport, key, _, grants := workerProtocolFixture(t)
	req := signedWorkerRequest(t, cfg, lease, worker.OperationRelease, transport, key)
	for name, edit := range map[string]func(*WorkerRequest){
		"inode": func(r *WorkerRequest) { r.Lease.File.Inode++ }, "attempt": func(r *WorkerRequest) { r.Lease.Request.AttemptID = "other" },
		"grant": func(r *WorkerRequest) { r.Grant.MAC = strings.Repeat("0", 64) }, "scope": func(r *WorkerRequest) { r.Request.Scope.Root += "-other" },
		"launch": func(r *WorkerRequest) { r.Request.Operation = string(worker.OperationLaunch) }, "expiry": func(r *WorkerRequest) { r.Request.IssuedAt = time.Now().Add(-MaxNonceAge - time.Second).Unix() },
	} {
		t.Run(name, func(t *testing.T) {
			bad := req
			edit(&bad)
			a := &protocolWorkerAuthority{}
			if _, err := executeWorkerRequest(t.Context(), cfg, bad, transport, grants, a, func(string) error { return nil }); err == nil || a.calls != 0 {
				t.Fatal("tampered worker request reached authority")
			}
		})
	}
	other := lease
	other.Request.WorkspaceRoot = "/Users/operator/unlisted"
	if _, err := workerScope(cfg, other, worker.OperationRelease); err == nil {
		t.Fatal("unlisted workspace admitted")
	}
	other = lease
	other.Request.WorkerGID++
	if _, err := workerScope(cfg, other, worker.OperationRelease); err == nil {
		t.Fatal("worker group drift admitted")
	}
	a := &protocolWorkerAuthority{}
	reply, err := executeWorkerRequest(t.Context(), cfg, req, transport, grants, a, func(string) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	reply.State = "READY"
	reply.MAC = signWorkerResponse(reply, transport)
	if validWorkerResponse(cfg, reply, req, transport) {
		t.Fatal("operation receipt granted native readiness")
	}
}

func TestWorkerPolicyRejectsAliasedKeysAndMutableScope(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := workerPolicyFixture()
	if !validConfig(cfg) {
		t.Fatal("valid worker policy refused")
	}
	body, _ := json.Marshal(cfg)
	decoded, err := decodeInstalledPolicy(body)
	if err != nil || decoded.Worker == nil {
		t.Fatal(err)
	}
	copy := cloneConfig(cfg)
	cfg.Worker.WorkspaceRoots[0] = "/changed"
	cfg.Worker.Config.OperatorConfigRoots[0] = "/changed"
	if copy.Worker.WorkspaceRoots[0] == cfg.Worker.WorkspaceRoots[0] || copy.Worker.Config.OperatorConfigRoots[0] == cfg.Worker.Config.OperatorConfigRoots[0] {
		t.Fatal("service policy retained mutable caller slices")
	}
	for name, edit := range map[string]func(*Config){
		"same key": func(c *Config) { c.Worker.GrantKeyPath = c.HelperKeyPath }, "same replay": func(c *Config) { c.Worker.GrantNonceDir = c.ReplayDir },
		"worker as broker": func(c *Config) { c.Worker.Config.BrokerUID = c.WorkerUID }, "worker group": func(c *Config) { c.Worker.WorkerGID = c.SocketGID },
		"protected workspace": func(c *Config) { c.Worker.WorkspaceRoots[0] = c.Worker.Config.LeaseDir }, "empty list": func(c *Config) { c.Worker.WorkspaceRoots = nil },
	} {
		t.Run(name, func(t *testing.T) {
			bad := workerPolicyFixture()
			edit(&bad)
			if validConfig(bad) {
				t.Fatal("unsafe worker policy accepted")
			}
		})
	}
	alias := bytes.Replace(body, []byte(`"StagingParent":`), []byte(`"ſtagingParent":"/other","StagingParent":`), 1)
	if _, err := decodeInstalledPolicy(alias); err == nil {
		t.Fatal("Unicode field alias replaced worker scope")
	}
}

func TestWorkerFramesRejectMalformedBoundsAndDuplicateFields(t *testing.T) {
	cfg, lease, transport, key, _, _ := workerProtocolFixture(t)
	req := signedWorkerRequest(t, cfg, lease, worker.OperationVerify, transport, key)
	var wire bytes.Buffer
	if err := writeFrameLimit(&wire, req, MaxWorkerFrameBytes); err != nil {
		t.Fatal(err)
	}
	var decoded WorkerRequest
	if err := readFrameLimit(&wire, &decoded, MaxWorkerFrameBytes); err != nil || decoded != req {
		t.Fatalf("worker frame changed: %v", err)
	}
	body, _ := json.Marshal(req)
	for _, bad := range [][]byte{[]byte("null"), append(body, []byte("{}")...), bytes.Replace(body, []byte(`"request":`), []byte(`"request":{},"request":`), 1), bytes.Replace(body, []byte(`"version":1`), []byte(`"version":1,"Version":1`), 1)} {
		if strictJSON(bad, &decoded) == nil {
			t.Fatal("ambiguous worker frame accepted")
		}
	}
	if err := writeFrameLimit(&wire, req, -1); !errors.Is(err, ErrProtocol) {
		t.Fatal("unbounded writer accepted")
	}
}
