package worker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func syntheticWorkerConfig() (Config, Request) {
	base := filepath.Join(os.TempDir(), "synthetic-worker-test")
	cfg := Config{
		BrokerUID: 1001, BrokerGID: 1001, ControllerUID: 1002, ControllerGID: 1002,
		StagingParent:       filepath.Join(base, "staging"),
		OperatorConfigRoots: []string{filepath.Join(base, "operator-config"), filepath.Join(base, "other-config")},
	}
	req := Request{
		WorkspaceID: "ws-synthetic", AttemptID: "attempt-synthetic",
		WorkspaceRoot: filepath.Join(base, "workspace"), Root: filepath.Join(cfg.StagingParent, "agent-private"),
		WorkerUID: 1003, WorkerGID: 1003,
	}
	return cfg, req
}

func TestWorkerPathContractRejectsOperatorAndWorkspaceOverlap(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	if err := validateConfigPaths(cfg); err != nil {
		t.Fatal(err)
	}
	if err := validateRequest(cfg, req); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		edit func(*Config, *Request)
		want error
	}{
		{"root_under_config", func(c *Config, r *Request) { r.Root = filepath.Join(c.OperatorConfigRoots[0], "worker") }, ErrUnsafePath},
		{"workspace_is_config_parent", func(c *Config, r *Request) { r.WorkspaceRoot = filepath.Dir(c.OperatorConfigRoots[0]) }, ErrUnsafePath},
		{"workspace_contains_staging", func(c *Config, r *Request) { r.WorkspaceRoot = filepath.Dir(c.StagingParent) }, ErrUnsafePath},
		{"noncanonical_root", func(_ *Config, r *Request) { r.Root += string(filepath.Separator) + ".." }, ErrUnsafePath},
		{"foreign_staging_root", func(_ *Config, r *Request) { r.Root = filepath.Join(filepath.Dir(r.Root), "..", "other") }, ErrUnsafePath},
		{"root_uid", func(_ *Config, r *Request) { r.WorkerUID = 0 }, ErrIdentity},
		{"broker_uid", func(c *Config, r *Request) { r.WorkerUID = c.BrokerUID }, ErrIdentity},
		{"controller_gid", func(c *Config, r *Request) { r.WorkerGID = c.ControllerGID }, ErrIdentity},
		{"no_workspace", func(_ *Config, r *Request) { r.WorkspaceID = "" }, ErrUnsafePath},
		{"no_attempt", func(_ *Config, r *Request) { r.AttemptID = "" }, ErrUnsafePath},
	} {
		t.Run(tc.name, func(t *testing.T) {
			copyCfg, copyReq := cfg, req
			tc.edit(&copyCfg, &copyReq)
			if err := validateRequest(copyCfg, copyReq); !errors.Is(err, tc.want) {
				t.Fatalf("request accepted or returned wrong error: %v", err)
			}
		})
	}
}

func TestWorkerServiceRejectsUnknownProtectedRoots(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, _ := syntheticWorkerConfig()
	for _, tc := range []struct {
		name string
		edit func(*Config)
	}{
		{"missing_roots", func(c *Config) { c.OperatorConfigRoots = nil }},
		{"duplicate_roots", func(c *Config) { c.OperatorConfigRoots[1] = c.OperatorConfigRoots[0] }},
		{"stage_inside_operator", func(c *Config) { c.StagingParent = filepath.Join(c.OperatorConfigRoots[0], "tmp") }},
		{"operator_inside_stage", func(c *Config) { c.OperatorConfigRoots[0] = filepath.Join(c.StagingParent, "credentials") }},
		{"relative_operator_root", func(c *Config) { c.OperatorConfigRoots[0] = "relative-config" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			copyCfg := cfg
			copyCfg.OperatorConfigRoots = append([]string(nil), cfg.OperatorConfigRoots...)
			tc.edit(&copyCfg)
			if err := validateConfigPaths(copyCfg); !errors.Is(err, ErrUnsafePath) {
				t.Fatalf("unsafe config allowed: %v", err)
			}
		})
	}
}

func syntheticAccessReport(cfg Config, req Request) (RootLease, AccessReport) {
	lease := RootLease{Request: req, File: FileIdentity{Device: 25, Inode: 123}}
	report := AccessReport{
		WorkerUID: req.WorkerUID, WorkerGID: req.WorkerGID,
		File: lease.File, WorkspaceRoot: req.WorkspaceRoot, WorkspaceAccessible: true,
	}
	for _, path := range expectedDirectories(req.Root) {
		report.Directories = append(report.Directories, DirectoryEvidence{
			Path: path, UID: req.WorkerUID, GID: req.WorkerGID, Mode: 0700, Directory: true,
		})
	}
	for _, path := range cfg.OperatorConfigRoots {
		report.OperatorRoots = append(report.OperatorRoots, DeniedPathEvidence{
			Path: path, DeniedRead: true, DeniedWrite: true, DeniedTraverse: true,
		})
	}
	return lease, report
}

func TestWorkerAccessEvidenceMustBeExactAndDenied(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	lease, valid := syntheticAccessReport(cfg, req)
	if err := validateAccessReport(cfg, lease, valid); err != nil {
		t.Fatalf("synthetic complete attestation rejected: %v", err)
	}
	for _, tc := range []struct {
		name string
		edit func(*AccessReport)
	}{
		{"wrong_worker", func(r *AccessReport) { r.WorkerUID++ }},
		{"wrong_inode", func(r *AccessReport) { r.File.Inode++ }},
		{"wrong_workspace", func(r *AccessReport) { r.WorkspaceRoot = filepath.Dir(r.WorkspaceRoot) }},
		{"workspace_denied", func(r *AccessReport) { r.WorkspaceAccessible = false }},
		{"missing_private_dir", func(r *AccessReport) { r.Directories = r.Directories[:len(r.Directories)-1] }},
		{"symlinked_dir", func(r *AccessReport) { r.Directories[1].Symlink = true }},
		{"bad_mode", func(r *AccessReport) { r.Directories[1].Mode = 0750 }},
		{"foreign_owner", func(r *AccessReport) { r.Directories[1].UID++ }},
		{"duplicate_private_dir", func(r *AccessReport) { r.Directories[1] = r.Directories[0] }},
		{"missing_operator_root", func(r *AccessReport) { r.OperatorRoots = r.OperatorRoots[:1] }},
		{"operator_readable", func(r *AccessReport) { r.OperatorRoots[0].DeniedRead = false }},
		{"operator_writable", func(r *AccessReport) { r.OperatorRoots[0].DeniedWrite = false }},
		{"operator_traversable", func(r *AccessReport) { r.OperatorRoots[0].DeniedTraverse = false }},
		{"duplicate_operator_root", func(r *AccessReport) { r.OperatorRoots[1] = r.OperatorRoots[0] }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			report := valid
			report.Directories = append([]DirectoryEvidence(nil), valid.Directories...)
			report.OperatorRoots = append([]DeniedPathEvidence(nil), valid.OperatorRoots...)
			tc.edit(&report)
			if err := validateAccessReport(cfg, lease, report); !errors.Is(err, ErrAccess) {
				t.Fatalf("unsafe worker access attestation accepted: %v", err)
			}
		})
	}
}

func TestNilWorkerServiceCannotAuthorizeResources(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	var svc *Service
	cfg, req := syntheticWorkerConfig()
	_ = cfg
	if err := svc.ProvisionWorkerResources(t.Context(), req); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("nil service accepted provisioning: %v", err)
	}
	if err := svc.VerifyWorkerResources(t.Context(), req); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("nil service accepted access verification: %v", err)
	}
	if err := svc.ReleaseWorkerResources(t.Context(), req); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("nil service accepted cleanup: %v", err)
	}
}

func TestWorkerServiceRejectsNilContextBeforeGrantOrAuthority(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	svc := &Service{config: cfg, grants: panicWorkerGrant{}, authority: panicWorkerAuthority{}, leases: make(map[string]leaseState)}
	var absentContext context.Context
	for _, tc := range []struct {
		name string
		call func() error
	}{
		{"provision", func() error { return svc.ProvisionWorkerResources(absentContext, req) }},
		{"verify", func() error { return svc.VerifyWorkerResources(absentContext, req) }},
		{"release", func() error { return svc.ReleaseWorkerResources(absentContext, req) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.call(); !errors.Is(err, ErrGrant) {
				t.Fatalf("nil context should deny without calling authority: %v", err)
			}
		})
	}
}

type panicWorkerGrant struct{}

func (panicWorkerGrant) AuthorizeWorkerGrant(_ context.Context, _ GrantScope) error {
	panic("grant called for nil context")
}

type panicWorkerAuthority struct{}

func (panicWorkerAuthority) ProvisionRoot(_ context.Context, _ RootLease) error {
	panic("provision called for nil context")
}

func (panicWorkerAuthority) InspectWorkerAccess(_ context.Context, _ RootLease, _ []string) (AccessReport, error) {
	panic("inspect called for nil context")
}

func (panicWorkerAuthority) ReleaseRoot(_ context.Context, _ RootLease) error {
	panic("release called for nil context")
}
