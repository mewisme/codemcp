package worker

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func sidWorkerConfig() (Config, Request) {
	cfg, req := syntheticWorkerConfig()
	cfg.BrokerUID, cfg.BrokerGID, cfg.ControllerUID, cfg.ControllerGID = 0, 0, 0, 0
	cfg.BrokerSID = "S-1-5-80-1-2-3-4-5"
	cfg.ControllerSID = "S-1-5-21-10-20-30-1001"
	cfg.HelperSID = "S-1-5-80-5-4-3-2-1"
	req.WorkerUID, req.WorkerGID = 0, 0
	req.WorkerSID = "S-1-5-21-10-20-30-1002"
	return cfg, req
}

func TestSIDResourcePrincipalsRejectMixedAndPrivilegedIdentities(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := sidWorkerConfig()
	if err := ValidateResourceRequest(cfg, req); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*Config, *Request){
		"numeric broker": func(c *Config, _ *Request) { c.BrokerUID = 1001 }, "numeric worker": func(_ *Config, r *Request) { r.WorkerUID = 1002 },
		"numeric group": func(_ *Config, r *Request) { r.WorkerGID = 1002 }, "shared helper": func(c *Config, r *Request) { r.WorkerSID = c.HelperSID },
		"shared broker": func(c *Config, r *Request) { r.WorkerSID = c.BrokerSID }, "shared controller": func(c *Config, r *Request) { r.WorkerSID = c.ControllerSID },
		"system": func(_ *Config, r *Request) { r.WorkerSID = "S-1-5-18" }, "administrator": func(_ *Config, r *Request) { r.WorkerSID = "S-1-5-21-10-20-30-500" },
		"alias": func(_ *Config, r *Request) { r.WorkerSID = "S-1-5-21-010-20-30-1002" }, "missing helper": func(c *Config, _ *Request) { c.HelperSID = "" },
		"malformed service": func(c *Config, _ *Request) { c.BrokerSID = "S-1-5-80-1-2-3-4" },
	} {
		t.Run(name, func(t *testing.T) {
			c, r := cfg, req
			change(&c, &r)
			if err := ValidateResourceRequest(c, r); !errors.Is(err, ErrIdentity) {
				t.Fatalf("unsafe identity accepted: %v", err)
			}
		})
	}
}

func TestSIDGrantAndAccessEvidenceNeverUseSyntheticUnixModes(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := sidWorkerConfig()
	lease := RootLease{Request: req, File: FileIdentity{Device: 1, Inode: 2, Created: 3}}
	scope, err := ResourceGrantScope(cfg, lease, OperationVerify)
	if err != nil || scope.WorkerSID != req.WorkerSID || scope.HelperSID != cfg.HelperSID || scope.BrokerUID != 0 {
		t.Fatalf("SID scope lost identity: %+v %v", scope, err)
	}
	key := bytes.Repeat([]byte{0x47}, 32)
	grant, err := NewSignedWorkerGrant(scope, key)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := MarshalWorkerOperation(OperationVerify, req, grant)
	if err != nil || !bytes.Contains(payload, []byte(req.WorkerSID)) {
		t.Fatalf("wire payload lost SID: %s %v", payload, err)
	}
	wrong := req
	wrong.WorkerSID = "S-1-5-21-10-20-30-1003"
	if _, err := MarshalWorkerOperation(OperationVerify, wrong, grant); err == nil {
		t.Fatal("SID grant rebound to another worker")
	}
	a := newHMACGrantAuthority(key, 0, 0, acceptingScopeNonces{})
	defer a.Close()
	if a.AuthorizeWorkerGrant(WithSignedWorkerGrant(t.Context(), grant), scope) == nil {
		t.Fatal("Unix verifier accepted a SID grant without its own identity binding")
	}
	report := AccessReport{WorkerSID: req.WorkerSID, File: lease.File, WorkspaceRoot: req.WorkspaceRoot, WorkspaceAccessible: true}
	for _, path := range expectedDirectories(req.Root) {
		report.Directories = append(report.Directories, DirectoryEvidence{Path: path, OwnerSID: cfg.HelperSID, ACLVerified: true, Directory: true})
	}
	for _, path := range cfg.OperatorConfigRoots {
		report.OperatorRoots = append(report.OperatorRoots, DeniedPathEvidence{Path: path, DeniedRead: true, DeniedWrite: true, DeniedTraverse: true})
	}
	if err := ValidateResourceAccess(cfg, lease, report); err != nil {
		t.Fatal(err)
	}
	report.Directories[0].Mode = 0700
	if ValidateResourceAccess(cfg, lease, report) == nil {
		t.Fatal("numeric Unix mode substituted for ACL proof")
	}
	report.Directories[0].Mode = 0
	report.Directories[0].ACLVerified = false
	if ValidateResourceAccess(cfg, lease, report) == nil {
		t.Fatal("unchecked ACL accepted")
	}
}

func TestUnixResourceJSONAndConfigurationIdentityRemainStable(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	legacy := struct {
		BrokerUID, BrokerGID, ControllerUID, ControllerGID uint32
		StagingParent, LeaseDir                            string
		OperatorConfigRoots                                []string
	}{cfg.BrokerUID, cfg.BrokerGID, cfg.ControllerUID, cfg.ControllerGID, cfg.StagingParent, cfg.LeaseDir, cfg.OperatorConfigRoots}
	old, _ := json.Marshal(legacy)
	current, _ := json.Marshal(cfg)
	if !bytes.Equal(old, current) {
		t.Fatalf("unrelated SID fields changed Unix configuration: %s", current)
	}
	sum := sha256.Sum256(old)
	if leaseConfigID(cfg) != hex.EncodeToString(sum[:]) {
		t.Fatal("SID fields invalidated existing Unix lease identity")
	}
	lease := RootLease{Request: req, File: FileIdentity{Device: 1, Inode: 2}}
	body, _ := json.Marshal(lease)
	for _, name := range []string{"SID", "Created"} {
		if bytes.Contains(body, []byte(name)) {
			t.Fatal("Unix lease wire representation changed")
		}
	}
}

func TestSIDLeasesRejectPathAliasesAndDuplicatePhysicalRoots(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := sidWorkerConfig()
	lease := RootLease{Request: req, File: FileIdentity{Device: 1, Inode: 2, Created: 3}}
	j := leaseJournal{Version: 1, ConfigID: leaseConfigID(cfg), Records: map[string]leaseRecord{}}
	if err := j.reserve(lease); err != nil {
		t.Fatal(err)
	}
	alias := lease
	alias.Request.Root = strings.TrimSuffix(req.Root, filepath.Base(req.Root)) + strings.ToUpper(filepath.Base(req.Root))
	alias.Request.AttemptID = "other"
	if j.reserve(alias) == nil {
		t.Fatal("case alias acquired an independent lease")
	}
	alias.Request.Root = req.Root + "-other"
	if j.reserve(alias) == nil {
		t.Fatal("same physical root acquired an independent lease")
	}
	alias.File.Created++
	if err := j.reserve(alias); err != nil {
		t.Fatal("new physical root rejected")
	}
}
