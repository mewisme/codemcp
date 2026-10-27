package winprovision

import (
	"errors"
	"strings"
	"testing"
)

func TestUninstallRetainsPopulatedCredentialAndReplayDirectories(t *testing.T) {
	b := newTestBackend(t)
	resources, _ := (Proposal{Operation: Install}).resources()
	for _, r := range resources {
		b.states[r.Name] = Observation{Exists: true, SafeAncestors: true, Managed: true, OwnerVerified: true,
			DescriptorVerified: true, IdentityVerified: true, ImageVerified: true, PolicyMatched: true, Stopped: true}
	}
	cfg := testConfig(t, b, Uninstall)
	result, err := Run(t.Context(), Proposal{Operation: Uninstall}, cfg)
	if err != nil || len(result.Retained) != 4 || len(result.Changes) != 2 {
		t.Fatalf("uninstall lost retention: %+v %v", result, err)
	}
	for _, r := range resources {
		if r.Kind != ProtectedDirectory {
			continue
		}
		if !b.states[r.Name].Exists {
			t.Fatal("credential directory was removed")
		}
		for _, mutation := range b.mutations {
			if strings.Contains(mutation, r.Name) {
				t.Fatalf("retained directory was mutated: %s", mutation)
			}
		}
	}
	retained := 0
	for _, event := range result.Events {
		if event.Action == "retain" {
			retained++
		}
	}
	if retained != 4 {
		t.Fatalf("retention audit missing: %+v", result.Events)
	}
}

func TestUninstallDoesNotAdoptAnUnsealedCredentialDirectory(t *testing.T) {
	b := newTestBackend(t)
	resources, _ := (Proposal{Operation: Install}).resources()
	for _, r := range resources {
		b.states[r.Name] = Observation{Exists: true, SafeAncestors: true, Managed: true, OwnerVerified: true,
			DescriptorVerified: true, IdentityVerified: true, ImageVerified: true, PolicyMatched: true, Stopped: true}
	}
	state := b.states[resources[0].Name]
	state.Managed = false
	b.states[resources[0].Name] = state
	if _, err := Run(t.Context(), Proposal{Operation: Uninstall}, testConfig(t, b, Uninstall)); !errors.Is(err, ErrUnsafe) || len(b.mutations) != 0 {
		t.Fatalf("unsealed credential storage was adopted: %v %v", err, b.mutations)
	}
}
