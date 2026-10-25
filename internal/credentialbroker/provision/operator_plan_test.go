package provision

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
)

func operatorPreviewFixture() OperatorPreviewRequest {
	root := "/var/lib/codemcp/operator-preview/broker"
	return OperatorPreviewRequest{
		Operation: Install, Platform: operatorHostPlatform(), InspectionAcknowledged: true,
		Principals: OperatorPrincipals{
			Broker:     ExpectedPrincipal{Account: "cm_broker", UID: 31001, GID: 31001},
			Controller: ExpectedPrincipal{Account: "cm_controller", UID: 31002, GID: 31002},
			Worker:     ExpectedPrincipal{Account: "cm_worker", UID: 31003, GID: 31003},
		},
		Runtime: OperatorRuntimePaths{
			Broker: "/run/codemcp/operator-preview/broker", Controller: "/run/codemcp/operator-preview/controller",
			Worker: "/run/codemcp/operator-preview/worker",
		},
		Storage: Config{
			StorageRoot: root, KeyPath: root + "/master.key", DatabasePath: root + "/vault.sqlite",
			BrokerUID: 31001, ControllerUID: 31002, WorkerUID: 31003,
		},
		OperatorConfigRoots: []string{"/home/fictional-operator/.cm", "/home/fictional-operator/.config/cm"},
	}
}

func TestOperatorPreviewOperationsRetainProtectedData(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, operation := range []Operation{Install, Repair, Uninstall} {
		t.Run(string(operation), func(t *testing.T) {
			req := operatorPreviewFixture()
			req.Operation = operation
			beforeUID, beforeEUID := os.Getuid(), os.Geteuid()
			first, err := PreviewOperatorProvisioning(req)
			if err != nil {
				t.Fatal(err)
			}
			second, err := PreviewOperatorProvisioning(req)
			if err != nil || !reflect.DeepEqual(first, second) {
				t.Fatalf("preview unstable: err=%v", err)
			}
			b1, err := json.Marshal(first)
			if err != nil {
				t.Fatal(err)
			}
			b2, err := json.Marshal(second)
			if err != nil || string(b1) != string(b2) {
				t.Fatalf("JSON preview unstable: err=%v", err)
			}
			if os.Getuid() != beforeUID || os.Geteuid() != beforeEUID {
				t.Fatal("preview changed process identity")
			}
			if !first.ReadOnly || !first.OperatorReviewRequired || first.Operation != operation ||
				first.Platform != req.Platform || first.Principals != req.Principals ||
				len(first.OwnedDirectories) != 4 || len(first.ProtectedArtifacts) != 4 ||
				len(first.Actions) != 12 {
				t.Fatalf("incomplete preview: %+v", first)
			}
			for _, directory := range first.OwnedDirectories {
				if directory.Mode != "0700" || directory.Owner.UID <= 0 || directory.Owner.GID <= 0 {
					t.Fatalf("unprotected directory: %+v", directory)
				}
			}
			for _, artifact := range first.ProtectedArtifacts {
				if artifact.Owner != req.Principals.Broker || !strings.HasPrefix(artifact.Retention, "retain_") ||
					(artifact.Kind == "master_key" && artifact.Mode != "0400") ||
					(artifact.Kind != "master_key" && artifact.Mode != "0600") {
					t.Fatalf("unsafe protected artifact: %+v", artifact)
				}
			}
			for _, action := range first.Actions {
				if action.Automatic || action.Target == "" || action.Review == "" ||
					!strings.HasPrefix(string(action.Kind), "review_") &&
						action.Kind != ActionPreserveArtifact ||
					strings.Contains(action.Review, "delete") || strings.Contains(action.Review, "rekey") &&
					!strings.Contains(action.Review, "never_rekey") {
					t.Fatalf("action not review-only: %+v", action)
				}
			}
			if operation == Uninstall && !strings.Contains(first.Actions[0].Review, "preserve_all_data_and_accounts") {
				t.Fatalf("uninstall lost retention: %+v", first.Actions[0])
			}
		})
	}
}

func TestOperatorPreviewRejectsUntrustedPrincipals(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	tests := []struct {
		name string
		edit func(*OperatorPreviewRequest)
	}{
		{"root_uid", func(r *OperatorPreviewRequest) { r.Principals.Broker.UID = 0; r.Storage.BrokerUID = 0 }},
		{"root_gid", func(r *OperatorPreviewRequest) { r.Principals.Broker.GID = 0 }},
		{"uid_out_of_linux_range", func(r *OperatorPreviewRequest) {
			uid := uint64(^uint32(0))
			r.Principals.Broker.UID = int(uid)
			r.Storage.BrokerUID = r.Principals.Broker.UID
		}},
		{"gid_out_of_linux_range", func(r *OperatorPreviewRequest) {
			gid := uint64(^uint32(0))
			r.Principals.Broker.GID = int(gid)
		}},
		{"shared_uid", func(r *OperatorPreviewRequest) {
			r.Principals.Worker.UID = r.Principals.Controller.UID
			r.Storage.WorkerUID = r.Storage.ControllerUID
		}},
		{"shared_gid", func(r *OperatorPreviewRequest) { r.Principals.Worker.GID = r.Principals.Broker.GID }},
		{"shared_account", func(r *OperatorPreviewRequest) { r.Principals.Worker.Account = r.Principals.Broker.Account }},
		{"name_collision_root", func(r *OperatorPreviewRequest) { r.Principals.Broker.Account = "root" }},
		{"name_collision_nobody", func(r *OperatorPreviewRequest) { r.Principals.Worker.Account = "nobody" }},
		{"invalid_account", func(r *OperatorPreviewRequest) { r.Principals.Broker.Account = "../../operator" }},
		{"empty_account", func(r *OperatorPreviewRequest) { r.Principals.Broker.Account = "" }},
		{"non_linux_sid", func(r *OperatorPreviewRequest) { r.Principals.Broker.SID = "S-1-5-18" }},
		{"unmatched_config", func(r *OperatorPreviewRequest) { r.Storage.BrokerUID++ }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := operatorPreviewFixture()
			tt.edit(&req)
			if result, err := PreviewOperatorProvisioning(req); !errors.Is(err, ErrIdentity) || !reflect.DeepEqual(result, OperatorPreview{}) {
				t.Fatalf("bad identity accepted: result=%+v err=%v", result, err)
			}
		})
	}
}

func TestOperatorPreviewRejectsUntrustedPaths(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	tests := []struct {
		name string
		edit func(*OperatorPreviewRequest)
	}{
		{"relative_runtime", func(r *OperatorPreviewRequest) { r.Runtime.Worker = "worker" }},
		{"runtime_traversal", func(r *OperatorPreviewRequest) { r.Runtime.Broker += "/../controller" }},
		{"runtime_double_separator", func(r *OperatorPreviewRequest) { r.Runtime.Broker += "//child" }},
		{"runtime_trailing_separator", func(r *OperatorPreviewRequest) { r.Runtime.Worker += "/" }},
		{"foreign_run_root", func(r *OperatorPreviewRequest) { r.Runtime.Worker = "/run/user/1000/workers" }},
		{"user_home_storage", func(r *OperatorPreviewRequest) { r.Storage.StorageRoot = "/home/operator/.cm/broker" }},
		{"runtime_nested", func(r *OperatorPreviewRequest) { r.Runtime.Worker = r.Runtime.Controller + "/worker" }},
		{"runtime_equal", func(r *OperatorPreviewRequest) { r.Runtime.Worker = r.Runtime.Controller }},
		{"key_equals_database", func(r *OperatorPreviewRequest) { r.Storage.KeyPath = r.Storage.DatabasePath }},
		{"key_sidecar", func(r *OperatorPreviewRequest) { r.Storage.KeyPath = r.Storage.DatabasePath + "-wal" }},
		{"database_sidecar", func(r *OperatorPreviewRequest) { r.Storage.DatabasePath += "-shm" }},
		{"key_traversal", func(r *OperatorPreviewRequest) { r.Storage.KeyPath += "/../master.key" }},
		{"key_different_parent", func(r *OperatorPreviewRequest) { r.Storage.KeyPath = "/var/lib/codemcp/operator-preview/master.key" }},
		{"key_windows_path", func(r *OperatorPreviewRequest) { r.Storage.KeyPath = "C:\\keys\\master.key" }},
		{"operator_root_overlap", func(r *OperatorPreviewRequest) { r.OperatorConfigRoots[0] = r.Runtime.Worker }},
		{"operator_parent_overlap", func(r *OperatorPreviewRequest) { r.OperatorConfigRoots[0] = "/run/codemcp" }},
		{"operator_filesystem_root_overlap", func(r *OperatorPreviewRequest) { r.OperatorConfigRoots[0] = "/" }},
		{"operator_root_equals_key", func(r *OperatorPreviewRequest) { r.OperatorConfigRoots[0] = r.Storage.KeyPath }},
		{"operator_root_traversal", func(r *OperatorPreviewRequest) { r.OperatorConfigRoots[0] += "/../.cm" }},
		{"no_operator_roots", func(r *OperatorPreviewRequest) { r.OperatorConfigRoots = nil }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := operatorPreviewFixture()
			tt.edit(&req)
			if result, err := PreviewOperatorProvisioning(req); !errors.Is(err, ErrUnsafePath) ||
				!reflect.DeepEqual(result, OperatorPreview{}) {
				t.Fatalf("unsafe path accepted: result=%+v err=%v", result, err)
			}
		})
	}
}

func TestOperatorPreviewRejectsUnsupportedPlatformAndUnacknowledgedRequest(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	req.InspectionAcknowledged = false
	if _, err := PreviewOperatorProvisioning(req); !errors.Is(err, ErrInspectionAcknowledgementRequired) {
		t.Fatalf("missing acknowledgement: %v", err)
	}
	req.InspectionAcknowledged = true
	for _, platform := range []OperatorPlatform{PlatformWindows, PlatformDarwin, ""} {
		req.Platform = platform
		if _, err := PreviewOperatorProvisioning(req); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("unproven %q platform: %v", platform, err)
		}
	}
	req.Platform = operatorHostPlatform()
	req.Operation = "reset"
	if _, err := PreviewOperatorProvisioning(req); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("unsafe operation accepted: %v", err)
	}
}
