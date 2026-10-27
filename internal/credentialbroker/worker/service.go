package worker

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
)

var (
	ErrUnsupported   = errors.New("protected worker: independent OS service/ACL enforcement unavailable")
	ErrUnprovisioned = errors.New("protected worker: independent provisioning authority is not configured")
	ErrIdentity      = errors.New("protected worker: distinct broker, controller and worker principals required")
	ErrGrant         = errors.New("protected worker: authenticated operation-scoped grant required")
	ErrUnsafePath    = errors.New("protected worker: resource path crosses a protected boundary")
	ErrAccess        = errors.New("protected worker: worker access cannot be independently verified")
	ErrLease         = errors.New("protected worker: missing or mismatched resource lease")
)

type Operation string

const (
	OperationProvision Operation = "worker.provision"
	OperationVerify    Operation = "worker.verify"
	OperationRelease   Operation = "worker.release"
	OperationLaunch    Operation = "worker.launch"
)

// Config is supplied by the authenticated protected service, never by a worker process.
// LeaseDir must already exist as a private broker-owned directory, separate from worker roots.
type Config struct {
	BrokerSID           string `json:",omitempty"`
	ControllerSID       string `json:",omitempty"`
	HelperSID           string `json:",omitempty"`
	BrokerUID           uint32
	BrokerGID           uint32
	ControllerUID       uint32
	ControllerGID       uint32
	StagingParent       string
	LeaseDir            string
	OperatorConfigRoots []string
}

type Request struct {
	WorkerSID     string `json:",omitempty"`
	WorkspaceID   string
	AttemptID     string
	WorkspaceRoot string
	Root          string
	WorkerUID     uint32
	WorkerGID     uint32
}

// GrantScope must be authenticated by the service's real controller peer and
// bound to this exact operation; caller-supplied strings are not grants.
type GrantScope struct {
	BrokerSID     string `json:",omitempty"`
	ControllerSID string `json:",omitempty"`
	HelperSID     string `json:",omitempty"`
	WorkerSID     string `json:",omitempty"`
	Operation     Operation
	CommandDigest string `json:"command_digest,omitempty"`
	BrokerUID     uint32
	ControllerUID uint32
	WorkspaceID   string
	AttemptID     string
	WorkspaceRoot string
	Root          string
	WorkerUID     uint32
	WorkerGID     uint32
}

type GrantAuthority interface {
	AuthorizeWorkerGrant(context.Context, GrantScope) error
}

type FileIdentity struct {
	Device  uint64
	Inode   uint64
	Created uint64 `json:",omitempty"`
}

type RootLease struct {
	Request Request
	File    FileIdentity
}

// OSAuthority must be an independently provisioned privileged helper/service.
// Its access report must come from kernel checks executed as the specified
// worker UID/GID with no inherited supplementary groups, not mode-bit guesses.
// Destructive operations must pin and recheck RootLease.File at the OS boundary.
// A permissive in-process callback cannot establish this security boundary.
type OSAuthority interface {
	ProvisionRoot(context.Context, RootLease) error
	InspectWorkerAccess(context.Context, RootLease, []string) (AccessReport, error)
	ReleaseRoot(context.Context, RootLease) error
}

type DirectoryEvidence struct {
	OwnerSID    string `json:",omitempty"`
	ACLVerified bool   `json:",omitempty"`
	Path        string
	UID         uint32
	GID         uint32
	Mode        uint32
	Directory   bool
	Symlink     bool
}

type DeniedPathEvidence struct {
	Path           string
	DeniedRead     bool
	DeniedWrite    bool
	DeniedTraverse bool
}

type AccessReport struct {
	WorkerSID           string `json:",omitempty"`
	WorkerUID           uint32
	WorkerGID           uint32
	File                FileIdentity
	WorkspaceRoot       string
	WorkspaceAccessible bool
	Directories         []DirectoryEvidence
	OperatorRoots       []DeniedPathEvidence
}

type Service struct {
	config    Config
	grants    GrantAuthority
	authority OSAuthority
	mu        sync.Mutex
	store     leaseStore
}

func NewService(cfg Config, grants GrantAuthority, authority OSAuthority) (*Service, error) {
	if err := validateConfigPaths(cfg); err != nil {
		return nil, err
	}
	if err := verifyServiceIdentity(cfg); err != nil {
		return nil, err
	}
	if grants == nil || authority == nil {
		return nil, ErrUnprovisioned
	}
	copyConfig := cfg
	copyConfig.OperatorConfigRoots = append([]string(nil), cfg.OperatorConfigRoots...)
	store, err := newLeaseStore(copyConfig)
	if err != nil {
		return nil, err
	}
	return &Service{config: copyConfig, grants: grants, authority: authority, store: store}, nil
}

func (s *Service) authorize(ctx context.Context, req Request, operation Operation) error {
	if s == nil || s.authority == nil || s.grants == nil {
		return ErrUnprovisioned
	}
	if ctx == nil {
		return ErrGrant
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := verifyServiceIdentity(s.config); err != nil {
		return err
	}
	if err := validateRequest(s.config, req); err != nil {
		return err
	}
	scope := requestGrantScope(s.config, req, operation)
	if err := s.grants.AuthorizeWorkerGrant(ctx, scope); err != nil {
		return errors.Join(ErrGrant, err)
	}
	return ctx.Err()
}

func (s *Service) ProvisionWorkerResources(ctx context.Context, req Request) error {
	if err := s.authorize(ctx, req, OperationProvision); err != nil {
		return err
	}
	if err := s.authorize(ctx, req, OperationVerify); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var lease RootLease
	if err := s.withLeases(func(ledger *leaseJournal, save func() error) error {
		if err := verifyStagingBoundary(s.config); err != nil {
			return err
		}
		file, err := inspectControllerResourceRoot(req.Root, s.config, req)
		if err != nil {
			return err
		}
		lease = RootLease{Request: req, File: file}
		if err := ledger.reserve(lease); err != nil {
			return err
		}
		return save()
	}); err != nil {
		return err
	}
	if err := s.authority.ProvisionRoot(ctx, lease); err != nil {
		return err
	}
	if err := s.verifyLease(ctx, lease); err != nil {
		return err
	}
	return s.withLeases(func(ledger *leaseJournal, save func() error) error {
		record, ok := ledger.Records[req.Root]
		if !ok || record.Lease != lease || record.State != "pending" {
			return ErrLease
		}
		ledger.ready(req.Root)
		return save()
	})
}

func (s *Service) VerifyWorkerResources(ctx context.Context, req Request) error {
	if err := s.authorize(ctx, req, OperationVerify); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var lease RootLease
	if err := s.withLeases(func(ledger *leaseJournal, _ func() error) error {
		active, err := ledger.active(req)
		if err != nil {
			return err
		}
		lease = active
		return nil
	}); err != nil {
		return err
	}
	if err := s.verifyLease(ctx, lease); err != nil {
		return err
	}
	return s.withLeases(func(ledger *leaseJournal, save func() error) error {
		record, ok := ledger.Records[req.Root]
		if !ok || record.Lease != lease || (record.State != "pending" && record.State != "ready") {
			return ErrLease
		}
		ledger.ready(req.Root)
		return save()
	})
}

func (s *Service) verifyLease(ctx context.Context, lease RootLease) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := verifyStagingBoundary(s.config); err != nil {
		return err
	}
	actual, err := inspectWorkerResourceRoot(lease.Request.Root, s.config, lease.Request)
	if err != nil || actual != lease.File {
		return errors.Join(ErrAccess, err)
	}
	report, err := s.authority.InspectWorkerAccess(ctx, lease, append([]string(nil), s.config.OperatorConfigRoots...))
	if err != nil {
		return errors.Join(ErrAccess, err)
	}
	if err := validateAccessReport(s.config, lease, report); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	actual, err = inspectWorkerResourceRoot(lease.Request.Root, s.config, lease.Request)
	if err != nil || actual != lease.File {
		return errors.Join(ErrAccess, err)
	}
	return nil
}

func (s *Service) ReleaseWorkerResources(ctx context.Context, req Request) error {
	if err := s.authorize(ctx, req, OperationRelease); err != nil {
		return err
	}
	return s.releaseLeasedRoot(ctx, req)
}

func (s *Service) releaseLeasedRoot(ctx context.Context, req Request) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var lease RootLease
	var parent FileIdentity
	released := false
	if err := s.withLeases(func(ledger *leaseJournal, save func() error) error {
		record, ok := ledger.Records[req.Root]
		if !ok || record.Lease.Request != req || ctx.Err() != nil {
			return ErrLease
		}
		lease = record.Lease
		if err := verifyStagingBoundary(s.config); err != nil {
			return err
		}
		switch record.State {
		case "pending", "ready":
		case "releasing", "released":
			parent = record.ReleaseParent
			if err := requireReleasedRootAbsent(req.Root, s.config, parent); err == nil {
				if record.State == "released" {
					released = true
					return nil
				}
				return nil
			} else if record.State == "released" {
				return err
			}
		default:
			return ErrLease
		}
		file, actualParent, err := inspectReleaseRoot(req.Root, s.config, req)
		if err != nil {
			return err
		}
		if err := matchLeaseFile(lease, file); err != nil {
			return err
		}
		if record.State == "releasing" {
			if parent != actualParent {
				return ErrLease
			}
			return nil
		}
		parent = actualParent
		if err := ledger.beginRelease(lease, parent); err != nil {
			return err
		}
		return save()
	}); err != nil {
		return err
	}
	if released {
		return ctx.Err()
	}
	if err := s.authority.ReleaseRoot(ctx, lease); err != nil {
		return err
	}
	return s.withLeases(func(ledger *leaseJournal, save func() error) error {
		record, ok := ledger.Records[req.Root]
		if !ok || record.Lease != lease || record.ReleaseParent != parent ||
			(record.State != "releasing" && record.State != "released") {
			return ErrLease
		}
		if err := requireReleasedRootAbsent(req.Root, s.config, parent); err != nil {
			return err
		}
		if record.State == "released" {
			return ctx.Err()
		}
		ledger.released(req.Root)
		if err := save(); err != nil {
			return err
		}
		return ctx.Err()
	})
}

func (s *Service) withLeases(fn func(*leaseJournal, func() error) error) error {
	if s.store == nil {
		return ErrUnprovisioned
	}
	return s.store.withLocked(fn)
}

func validateConfigPaths(cfg Config) error {
	if !canonicalPath(cfg.StagingParent) || cfg.StagingParent == string(filepath.Separator) ||
		len(cfg.OperatorConfigRoots) == 0 {
		return ErrUnsafePath
	}
	if cfg.LeaseDir != "" && (!canonicalPath(cfg.LeaseDir) || cfg.LeaseDir == string(filepath.Separator) ||
		pathsOverlap(cfg.LeaseDir, cfg.StagingParent)) {
		return ErrUnsafePath
	}
	seen := make(map[string]bool, len(cfg.OperatorConfigRoots))
	for _, forbidden := range cfg.OperatorConfigRoots {
		if !canonicalPath(forbidden) || forbidden == string(filepath.Separator) ||
			seen[forbidden] || pathsOverlap(forbidden, cfg.StagingParent) ||
			(cfg.LeaseDir != "" && pathsOverlap(forbidden, cfg.LeaseDir)) {
			return ErrUnsafePath
		}
		seen[forbidden] = true
	}
	return nil
}

func validateRequest(cfg Config, req Request) error {
	if strings.TrimSpace(req.WorkspaceID) == "" || strings.TrimSpace(req.AttemptID) == "" ||
		len(req.WorkspaceID) > 128 || len(req.AttemptID) > 128 ||
		!canonicalPath(req.Root) || !canonicalPath(req.WorkspaceRoot) ||
		req.Root == string(filepath.Separator) || req.WorkspaceRoot == string(filepath.Separator) ||
		filepath.Dir(req.Root) != cfg.StagingParent || pathsOverlap(req.Root, req.WorkspaceRoot) ||
		pathsOverlap(cfg.StagingParent, req.WorkspaceRoot) ||
		(cfg.LeaseDir != "" && pathsOverlap(cfg.LeaseDir, req.WorkspaceRoot)) {
		return ErrUnsafePath
	}
	for _, forbidden := range cfg.OperatorConfigRoots {
		if pathsOverlap(req.Root, forbidden) || pathsOverlap(req.WorkspaceRoot, forbidden) {
			return ErrUnsafePath
		}
	}
	return validateResourcePrincipals(cfg, req)
}

func canonicalPath(path string) bool {
	return path != "" && filepath.IsAbs(path) && filepath.Clean(path) == path &&
		!strings.ContainsRune(path, 0)
}

func pathsOverlap(a, b string) bool {
	rel, err := filepath.Rel(a, b)
	if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return true
	}
	rel, err = filepath.Rel(b, a)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func expectedDirectories(root string) []string {
	subdirs := []string{"", "home", "home/.cm", "home/.config", "home/.local", "home/.local/share",
		"home/.local/state", "home/.cache", "run", "tmp", "home/AppData", "home/AppData/Roaming",
		"home/AppData/Local"}
	paths := make([]string, 0, len(subdirs))
	for _, path := range subdirs {
		paths = append(paths, filepath.Join(root, filepath.FromSlash(path)))
	}
	return paths
}

func validateAccessReport(cfg Config, lease RootLease, report AccessReport) error {
	req := lease.Request
	if validateResourcePrincipals(cfg, req) != nil {
		return ErrAccess
	}
	if report.WorkerUID != req.WorkerUID || report.WorkerGID != req.WorkerGID || report.WorkerSID != req.WorkerSID ||
		report.File != lease.File || report.WorkspaceRoot != req.WorkspaceRoot || !report.WorkspaceAccessible {
		return ErrAccess
	}
	expected := expectedDirectories(req.Root)
	if len(report.Directories) != len(expected) || len(report.OperatorRoots) != len(cfg.OperatorConfigRoots) {
		return ErrAccess
	}
	seen := make(map[string]bool, len(expected))
	for _, item := range report.Directories {
		if !containsPath(expected, item.Path) || seen[item.Path] || !item.Directory || item.Symlink || !validDirectoryPrincipal(cfg, req, item) {
			return fmt.Errorf("%w: private worker directory is not independently attested", ErrAccess)
		}
		seen[item.Path] = true
	}
	seen = make(map[string]bool, len(cfg.OperatorConfigRoots))
	for _, item := range report.OperatorRoots {
		if !containsPath(cfg.OperatorConfigRoots, item.Path) || seen[item.Path] ||
			!item.DeniedRead || !item.DeniedWrite || !item.DeniedTraverse {
			return ErrAccess
		}
		seen[item.Path] = true
	}
	return nil
}

func containsPath(paths []string, path string) bool {
	for _, candidate := range paths {
		if candidate == path {
			return true
		}
	}
	return false
}
