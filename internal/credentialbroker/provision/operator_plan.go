package provision

import (
	"errors"
	"path/filepath"
	"strings"
)

type OperatorPlatform string

const (
	PlatformLinux   OperatorPlatform = "linux"
	PlatformWSL     OperatorPlatform = "wsl"
	PlatformWindows OperatorPlatform = "windows"
	PlatformDarwin  OperatorPlatform = "darwin"
)

type ExpectedPrincipal struct {
	Account string `json:"account"`
	UID     int    `json:"uid"`
	GID     int    `json:"gid"`
	SID     string `json:"sid,omitempty"`
}

type OperatorPrincipals struct {
	Broker     ExpectedPrincipal `json:"broker"`
	Controller ExpectedPrincipal `json:"controller"`
	Worker     ExpectedPrincipal `json:"worker"`
}

type OperatorRuntimePaths struct {
	Broker     string `json:"broker"`
	Controller string `json:"controller"`
	Worker     string `json:"worker"`
}

type OperatorSocketAccess struct {
	Path  string `json:"path"`
	Group string `json:"group"`
	GID   int    `json:"gid"`
}

type OperatorSocketReview struct {
	Path          string `json:"path"`
	Directory     string `json:"directory"`
	Group         string `json:"group"`
	GID           int    `json:"gid"`
	DirectoryMode string `json:"directory_mode"`
	EndpointMode  string `json:"endpoint_mode"`
}

// OperatorPreviewRequest is a proposal from trusted configuration, not an
// authority to create accounts, modify permissions, or access credentials.
type OperatorPreviewRequest struct {
	Operation              Operation
	Platform               OperatorPlatform
	InspectionAcknowledged bool
	Principals             OperatorPrincipals
	Runtime                OperatorRuntimePaths
	SocketAccess           *OperatorSocketAccess
	Storage                Config
	OperatorConfigRoots    []string
	BrokerService          LinuxBrokerServicePolicy
	WorkerHelper           *LinuxWorkerHelperPolicy
}

type OperatorActionKind string

const (
	ActionReviewService    OperatorActionKind = "review_service_lifecycle"
	ActionReviewPrincipal  OperatorActionKind = "review_dedicated_principal"
	ActionReviewDirectory  OperatorActionKind = "review_owned_directory"
	ActionPreserveArtifact OperatorActionKind = "preserve_protected_artifact"
)

type OperatorDirectory struct {
	Path     string            `json:"path"`
	Owner    ExpectedPrincipal `json:"owner"`
	Mode     string            `json:"mode"`
	Group    string            `json:"group,omitempty"`
	GroupGID int               `json:"group_gid,omitempty"`
}

type OperatorArtifact struct {
	Kind      string            `json:"kind"`
	Path      string            `json:"path"`
	Owner     ExpectedPrincipal `json:"owner"`
	Mode      string            `json:"mode"`
	Retention string            `json:"retention"`
}

type OperatorAction struct {
	Kind      OperatorActionKind `json:"kind"`
	Target    string             `json:"target"`
	Review    string             `json:"review"`
	Automatic bool               `json:"automatic"`
}

// OperatorPreview describes expected resources, not their observed state.
// Even a successful preview cannot establish broker or worker readiness.
type OperatorPreview struct {
	Operation              Operation             `json:"operation"`
	Platform               OperatorPlatform      `json:"platform"`
	ReadOnly               bool                  `json:"read_only"`
	OperatorReviewRequired bool                  `json:"operator_review_required"`
	Principals             OperatorPrincipals    `json:"expected_principals"`
	SocketAccess           *OperatorSocketReview `json:"socket_access,omitempty"`
	OwnedDirectories       []OperatorDirectory   `json:"owned_directories"`
	ProtectedArtifacts     []OperatorArtifact    `json:"protected_artifacts"`
	Actions                []OperatorAction      `json:"review_actions"`
}

// PreviewOperatorProvisioning performs no privileged action, filesystem
// mutation, credential read, key generation, or authorization.
func PreviewOperatorProvisioning(req OperatorPreviewRequest) (OperatorPreview, error) {
	if !req.InspectionAcknowledged {
		return OperatorPreview{}, ErrInspectionAcknowledgementRequired
	}
	if req.Operation != Install && req.Operation != Repair && req.Operation != Uninstall {
		return OperatorPreview{}, ErrUnsupported
	}
	if req.Platform != operatorHostPlatform() {
		return OperatorPreview{}, ErrUnsupported
	}
	return planOperatorProvisioning(req)
}

func planOperatorProvisioning(req OperatorPreviewRequest) (OperatorPreview, error) {
	cfg := req.Storage
	p := req.Principals
	principals := []ExpectedPrincipal{p.Broker, p.Controller, p.Worker}
	names := make(map[string]bool, len(principals))
	uids := make(map[int]bool, len(principals))
	gids := make(map[int]bool, len(principals))
	for _, principal := range principals {
		if !validServiceAccount(principal.Account) || principal.UID <= 0 || principal.GID <= 0 ||
			uint64(principal.UID) >= uint64(^uint32(0)) || uint64(principal.GID) >= uint64(^uint32(0)) ||
			principal.SID != "" || names[principal.Account] || uids[principal.UID] || gids[principal.GID] {
			return OperatorPreview{}, ErrIdentity
		}
		names[principal.Account], uids[principal.UID], gids[principal.GID] = true, true, true
	}
	if cfg.BrokerUID != p.Broker.UID || cfg.ControllerUID != p.Controller.UID || cfg.WorkerUID != p.Worker.UID {
		return OperatorPreview{}, ErrIdentity
	}

	dirs := []OperatorDirectory{
		{Path: req.Runtime.Broker, Owner: p.Broker, Mode: "0700"},
		{Path: req.Runtime.Controller, Owner: p.Controller, Mode: "0700"},
		{Path: req.Runtime.Worker, Owner: p.Worker, Mode: "0700"},
		{Path: cfg.StorageRoot, Owner: p.Broker, Mode: "0700"},
	}
	var socket *OperatorSocketReview
	if access := req.SocketAccess; access != nil {
		if !validServiceAccount(access.Group) || access.Group == p.Broker.Account ||
			access.Group == p.Controller.Account || access.Group == p.Worker.Account ||
			access.GID <= 0 || uint64(access.GID) >= uint64(^uint32(0)) || gids[access.GID] {
			return OperatorPreview{}, ErrIdentity
		}
		if !canonicalOperatorPath(access.Path) || len(access.Path) > 100 ||
			!strings.HasPrefix(access.Path, "/run/codemcp/") ||
			filepath.Base(access.Path) == "." || filepath.Dir(access.Path) == "/run/codemcp" {
			return OperatorPreview{}, ErrUnsafePath
		}
		socket = &OperatorSocketReview{
			Path: access.Path, Directory: filepath.Dir(access.Path), Group: access.Group,
			GID: access.GID, DirectoryMode: "02710", EndpointMode: "0660",
		}
	}
	for i, dir := range dirs {
		base := "/run/codemcp/"
		if i == len(dirs)-1 {
			base = "/var/lib/codemcp/"
		}
		if !canonicalOperatorPath(dir.Path) || !strings.HasPrefix(dir.Path, base) {
			return OperatorPreview{}, ErrUnsafePath
		}
	}
	if !canonicalOperatorPath(cfg.KeyPath) || !canonicalOperatorPath(cfg.DatabasePath) ||
		filepath.Dir(cfg.KeyPath) != cfg.StorageRoot || filepath.Dir(cfg.DatabasePath) != cfg.StorageRoot ||
		cfg.KeyPath == cfg.DatabasePath || cfg.KeyPath == cfg.DatabasePath+"-wal" ||
		cfg.KeyPath == cfg.DatabasePath+"-shm" ||
		strings.HasSuffix(cfg.DatabasePath, "-wal") || strings.HasSuffix(cfg.DatabasePath, "-shm") {
		return OperatorPreview{}, ErrUnsafePath
	}
	if len(req.OperatorConfigRoots) == 0 {
		return OperatorPreview{}, ErrUnsafePath
	}
	ownedPaths := []string{dirs[0].Path, dirs[1].Path, dirs[2].Path, dirs[3].Path}
	if socket != nil {
		ownedPaths = append(ownedPaths, socket.Directory)
		for _, dir := range dirs {
			if pathsOverlap(socket.Path, dir.Path) {
				return OperatorPreview{}, ErrUnsafePath
			}
		}
		dirs = append(dirs, OperatorDirectory{
			Path: socket.Directory, Owner: p.Broker, Mode: socket.DirectoryMode,
			Group: socket.Group, GroupGID: socket.GID,
		})
	}
	for i, path := range ownedPaths {
		for _, other := range ownedPaths[i+1:] {
			if pathsOverlap(path, other) {
				return OperatorPreview{}, ErrUnsafePath
			}
		}
	}
	legacyChecked := []string{dirs[0].Path, dirs[1].Path, dirs[2].Path, dirs[3].Path,
		cfg.KeyPath, cfg.DatabasePath, cfg.DatabasePath + "-wal", cfg.DatabasePath + "-shm"}
	checked := append([]string{}, legacyChecked...)
	if socket != nil {
		checked = append(checked, socket.Directory, socket.Path)
	}
	for _, protected := range req.OperatorConfigRoots {
		if !canonicalOperatorPath(protected) {
			return OperatorPreview{}, ErrUnsafePath
		}
		for _, path := range checked {
			if pathsOverlap(protected, path) {
				return OperatorPreview{}, ErrUnsafePath
			}
		}
	}
	var socketPaths []string
	if socket != nil {
		socketPaths = []string{socket.Directory, socket.Path}
	}
	if err := inspectOperatorPathAliases(legacyChecked, req.OperatorConfigRoots, socketPaths...); err != nil {
		return OperatorPreview{}, err
	}
	artifacts := []OperatorArtifact{
		{Kind: "master_key", Path: cfg.KeyPath, Owner: p.Broker, Mode: "0400", Retention: "retain_existing_never_rekey"},
		{Kind: "sqlite_database", Path: cfg.DatabasePath, Owner: p.Broker, Mode: "0600", Retention: "retain_existing_never_reset"},
		{Kind: "sqlite_wal", Path: cfg.DatabasePath + "-wal", Owner: p.Broker, Mode: "0600", Retention: "retain_if_present"},
		{Kind: "sqlite_shm", Path: cfg.DatabasePath + "-shm", Owner: p.Broker, Mode: "0600", Retention: "retain_if_present"},
	}
	lifecycle := "review_manual_install_without_activation"
	switch req.Operation {
	case Repair:
		lifecycle = "review_manual_repair_without_reset"
	case Uninstall:
		lifecycle = "review_manual_service_shutdown_preserve_all_data_and_accounts"
	}
	actions := []OperatorAction{{Kind: ActionReviewService, Target: "credential_broker", Review: lifecycle}}
	for _, principal := range principals {
		actions = append(actions, OperatorAction{Kind: ActionReviewPrincipal, Target: principal.Account, Review: "verify_exclusive_os_identity_no_same_user_fallback"})
	}
	for _, dir := range dirs {
		review := "verify_dedicated_owner_private_mode_no_recursive_repair"
		if dir.Group != "" {
			review = "verify_broker_owned_setgid_group_traverse_only_controller_membership_worker_exclusion_no_recursive_repair"
		}
		actions = append(actions, OperatorAction{Kind: ActionReviewDirectory, Target: dir.Path, Review: review})
	}
	if socket != nil {
		actions = append(actions, OperatorAction{Kind: ActionReviewPrincipal, Target: socket.Group, Review: "verify_non_primary_socket_group_controller_only_worker_excluded"})
		actions = append(actions, OperatorAction{Kind: ActionReviewDirectory, Target: socket.Path, Review: "verify_existing_broker_owned_unix_socket_0660_no_replace"})
	}
	for _, artifact := range artifacts {
		actions = append(actions, OperatorAction{Kind: ActionPreserveArtifact, Target: artifact.Path, Review: artifact.Retention})
	}
	return OperatorPreview{
		Operation: req.Operation, Platform: req.Platform, ReadOnly: true, OperatorReviewRequired: true,
		Principals: p, SocketAccess: socket, OwnedDirectories: dirs, ProtectedArtifacts: artifacts, Actions: actions,
	}, nil
}

func validServiceAccount(account string) bool {
	if account == "" || account == "root" || account == "nobody" || account == "daemon" || len(account) > 32 {
		return false
	}
	for i := 0; i < len(account); i++ {
		c := account[i]
		if i == 0 && !((c >= 'a' && c <= 'z') || c == '_') {
			return false
		}
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func canonicalOperatorPath(path string) bool {
	return path != "" && filepath.IsAbs(path) && path == filepath.Clean(path) &&
		!strings.ContainsAny(path, "\x00\\:") && !strings.Contains(path, "//")
}

func pathsOverlap(a, b string) bool {
	if a == "/" || b == "/" {
		return true
	}
	return a == b || strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

var errOperatorAlias = errors.New("credential broker provisioning: path aliases or existing links are unsafe")
