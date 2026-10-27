package worker

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func launchFixture() (Config, LaunchRequest) {
	base := filepath.Join(os.TempDir(), "worker-launch-fixture")
	cfg := Config{BrokerUID: 1001, BrokerGID: 1001, ControllerUID: 1002, ControllerGID: 1002, StagingParent: filepath.Join(base, "staging"), LeaseDir: filepath.Join(base, "leases"), OperatorConfigRoots: []string{filepath.Join(base, "operator")}}
	workspace := filepath.Join(base, "workspace")
	req := LaunchRequest{Lease: RootLease{Request: Request{WorkspaceID: "ws_abc", AttemptID: "attempt", WorkspaceRoot: workspace, Root: filepath.Join(cfg.StagingParent, "root"), WorkerUID: 1003, WorkerGID: 1003}, File: FileIdentity{Device: 1, Inode: 2}}, ExecutionID: strings.Repeat("a", 32), Executable: filepath.Join(base, "echo"), Arguments: []string{"echo", "hello"}, Environment: []string{}, Directory: workspace}
	req.SupervisorID = strings.Repeat("c", 64)
	return cfg, req
}

func TestLaunchRequestDigestCoversRequest(t *testing.T) {
	cfg, req := launchFixture()
	scope, err := LaunchGrantScope(cfg, req)
	if err != nil || !validSignedGrantScope(scope) || scope.Operation != OperationLaunch || len(scope.CommandDigest) != 64 {
		t.Fatalf("scope=%+v err=%v", scope, err)
	}
	variations := []func(*LaunchRequest){
		func(r *LaunchRequest) { r.SupervisorID = strings.Repeat("d", 64) },
		func(r *LaunchRequest) { r.ExecutionID = strings.Repeat("b", 32) },
		func(r *LaunchRequest) { r.Executable = filepath.Join(filepath.Dir(req.Executable), "printf") },
		func(r *LaunchRequest) { r.Arguments[1] = "world" },
		func(r *LaunchRequest) { r.Environment = []string{"A="} },
		func(r *LaunchRequest) { r.Directory = filepath.Join(req.Directory, "sub") },
		func(r *LaunchRequest) { r.Lease.File.Inode++ },
		func(r *LaunchRequest) { r.Lease.Request.AttemptID = "next" },
	}
	for i, change := range variations {
		next := req
		next.Arguments = append([]string(nil), req.Arguments...)
		change(&next)
		digest, err := LaunchRequestDigest(next)
		if err != nil || digest == scope.CommandDigest {
			t.Errorf("mutation %d digest=%s err=%v", i, digest, err)
		}
	}
	if scope.CommandDigest != mustLaunchDigest(t, req) {
		t.Fatal("unstable digest")
	}
	for _, op := range []Operation{OperationProvision, OperationVerify, OperationRelease} {
		other := scope
		other.Operation = op
		if validSignedGrantScope(other) {
			t.Fatalf("legacy operation accepts digest: %s", op)
		}
		other.CommandDigest = ""
		if !validSignedGrantScope(other) {
			t.Fatalf("legacy operation rejected: %s", op)
		}
	}
	scope.CommandDigest = strings.ToUpper(scope.CommandDigest)
	if validSignedGrantScope(scope) {
		t.Fatal("uppercase digest accepted")
	}
}

func mustLaunchDigest(t *testing.T, r LaunchRequest) string {
	t.Helper()
	digest, err := LaunchRequestDigest(r)
	if err != nil {
		t.Fatal(err)
	}
	return digest
}

func TestLaunchRequestRejectsMalformedInputs(t *testing.T) {
	cfg, base := launchFixture()
	tests := map[string]func(*LaunchRequest){
		"execution id":           func(r *LaunchRequest) { r.ExecutionID = strings.Repeat("A", 32) },
		"relative exe":           func(r *LaunchRequest) { r.Executable = "echo" },
		"root exe":               func(r *LaunchRequest) { r.Executable = "/" },
		"noncanonical exe":       func(r *LaunchRequest) { r.Executable = "/usr/../bin/echo" },
		"missing argv":           func(r *LaunchRequest) { r.Arguments = nil },
		"empty argv0":            func(r *LaunchRequest) { r.Arguments = []string{""} },
		"nul argv":               func(r *LaunchRequest) { r.Arguments = []string{"echo\x00bad"} },
		"invalid utf8 argv":      func(r *LaunchRequest) { r.Arguments = []string{"echo", "\xff"} },
		"invalid utf8 env":       func(r *LaunchRequest) { r.Environment = []string{"A=\xff"} },
		"invalid utf8 scope":     func(r *LaunchRequest) { r.Lease.Request.AttemptID = "\xff" },
		"nil env":                func(r *LaunchRequest) { r.Environment = nil },
		"duplicate env":          func(r *LaunchRequest) { r.Environment = []string{"A=1", "A=2"} },
		"invalid env":            func(r *LaunchRequest) { r.Environment = []string{"1BAD=1"} },
		"nul env":                func(r *LaunchRequest) { r.Environment = []string{"A=ok\x00bad"} },
		"outside cwd":            func(r *LaunchRequest) { r.Directory = "/other" },
		"noncanonical cwd":       func(r *LaunchRequest) { r.Directory = "/work/project/../bad" },
		"missing lease identity": func(r *LaunchRequest) { r.Lease.File.Inode = 0 },
		"bad worker":             func(r *LaunchRequest) { r.Lease.Request.WorkerUID = cfg.ControllerUID },
		"too many args":          func(r *LaunchRequest) { r.Arguments = make([]string, maxLaunchArguments+1) },
		"too many env":           func(r *LaunchRequest) { r.Environment = make([]string, maxLaunchEnvironment+1) },
		"large arg":              func(r *LaunchRequest) { r.Arguments = []string{strings.Repeat("x", maxLaunchFieldBytes+1)} },
	}
	for name, mutate := range tests {
		t.Run(name, func(t *testing.T) {
			req := base
			mutate(&req)
			if _, err := LaunchGrantScope(cfg, req); err == nil {
				t.Fatal("accepted malformed request")
			}
		})
	}
}
