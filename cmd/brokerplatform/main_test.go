package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"runtime"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/platform"
)

func TestPlatformDiagnosticNeverPromotesReadOnlyEvidenceToNativeReady(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux flags synthetic fixture")
	}
	args := []string{"--inspect", "--broker", "31001", "--controller", "31002", "--worker", "31003",
		"--storage-root", "/run/codemcp/broker", "--key-path", "/run/codemcp/broker/key", "--database-path", "/run/codemcp/broker/vault.db"}
	var out bytes.Buffer
	called := 0
	inspect := func(cfg platform.Config) (platform.Report, error) {
		called++
		if cfg.LinuxStorage.BrokerUID != 31001 || cfg.LinuxStorage.ControllerUID != 31002 || cfg.LinuxStorage.WorkerUID != 31003 {
			t.Fatalf("wrong identity configuration: %+v", cfg)
		}
		return platform.Report{Platform: "linux", PrincipalsVerified: true, ServiceVerified: true,
			EndpointVerified: true, WorkerReady: true}, nil
	}
	if err := run(context.Background(), args, &out, inspect); !errors.Is(err, errInspectionUnavailable) || called != 1 {
		t.Fatalf("read-only report incorrectly granted readiness: %v", err)
	}
	var report platformDiagnostic
	if err := json.Unmarshal(out.Bytes(), &report); err != nil || report.NativeWorkerReady || report.Blocker == "" {
		t.Fatalf("unsafe diagnostic: %s %v", out.String(), err)
	}
	for _, modified := range [][]string{
		args[1:], append(append([]string(nil), args...), "--serve"),
		append(append([]string(nil), args...), "--worker", "31001"),
	} {
		out.Reset()
		if err := run(context.Background(), modified, &out, inspect); err == nil || out.Len() != 0 {
			t.Fatalf("invalid diagnostic accepted: %v %s", modified, out.String())
		}
	}
}
