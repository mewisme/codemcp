//go:build !linux

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"testing"
)

func TestUnsupportedHelperDiagnosticsReportNotReady(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	var out bytes.Buffer
	if err := diagnoseHelper(context.Background(), &out); err != nil {
		t.Fatal(err)
	}
	var report struct {
		NativeWorkerReady bool   `json:"native_worker_ready"`
		HelperInstalled   bool   `json:"helper_installed"`
		Reason            string `json:"reason"`
	}
	if err := json.Unmarshal(out.Bytes(), &report); err != nil {
		t.Fatal(err)
	}
	if report.NativeWorkerReady || report.HelperInstalled || report.Reason != "privileged_worker_helper_unimplemented_for_platform" {
		t.Fatalf("unsupported helper reported readiness: %+v", report)
	}
}
