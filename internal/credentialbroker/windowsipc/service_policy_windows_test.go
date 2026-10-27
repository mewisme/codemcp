//go:build windows

package windowsipc

import (
	"context"
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

func TestPublicPolicyDescriptorAllowsOnlyMetadataReads(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		descriptor string
		valid      bool
	}{
		{"O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;WD)", true},
		{"O:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;WD)", true},
		{"O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;WD)", false},
		{"O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GW;;;WD)", false},
		{"O:BAD:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;WD)", false},
		{"O:WDD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;WD)", false},
		{"O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;WD)(A;;GA;;;BU)", false},
	} {
		sd, err := windows.SecurityDescriptorFromString(tc.descriptor)
		if err != nil {
			t.Fatal(err)
		}
		if (VerifyPublicPolicyDescriptor(sd) == nil) != tc.valid {
			t.Fatalf("unexpected policy descriptor admission: %s", tc.descriptor)
		}
	}
}

func TestPolicyServiceRejectsInvalidModeBeforeFilesystemAccess(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if !errors.Is(ServeServicePolicy(ctx, ServicePolicyPath), ErrDenied) {
		t.Fatal("cancelled service entered bootstrap")
	}
	if !errors.Is(ServeServicePolicy(t.Context(), `C:\untrusted\policy.json`), ErrDenied) {
		t.Fatal("foreign policy path accepted")
	}
	if !errors.Is(ServeWorkerHelperPolicy(ctx, WorkerHelperPolicyPath), ErrDenied) ||
		!errors.Is(ServeWorkerHelperPolicy(t.Context(), ServicePolicyPath), ErrDenied) ||
		!errors.Is(ServeServicePolicy(t.Context(), WorkerHelperPolicyPath), ErrDenied) {
		t.Fatal("helper and broker policy roles were exchanged")
	}
	if _, _, err := readServicePolicy(`C:\untrusted\policy.json`); !errors.Is(err, ErrDenied) {
		t.Fatal("policy reader accepted an unregistered path")
	}
	if !errors.Is(RunService(ctx, Config{}), ErrDenied) {
		t.Fatal("cancelled SCM runtime entered dispatcher")
	}
}

func TestPublicServiceImageDescriptorGrantsOnlyReadAndExecute(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		descriptor string
		valid      bool
	}{
		{"O:SYD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGX;;;WD)", true},
		{"O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;WD)", true},
		{"O:SYD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;WD)", false},
		{"O:SYD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;WD)", false},
		{"O:WDD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGX;;;WD)", false},
	} {
		sd, err := windows.SecurityDescriptorFromString(tc.descriptor)
		if err != nil {
			t.Fatal(err)
		}
		if (VerifyPublicExecutableDescriptor(sd) == nil) != tc.valid {
			t.Fatalf("unsafe image permissions: %s", tc.descriptor)
		}
	}
}
