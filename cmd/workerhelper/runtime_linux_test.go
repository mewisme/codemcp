//go:build linux

package main

import (
	"strings"
	"testing"
)

func TestWorkerHelperProcessPrivilegeAttestation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	mask := uint64(0xcb)
	valid := "Uid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\n" +
		"CapEff:\t00000000000000cb\nCapPrm:\t00000000000000cb\n" +
		"CapBnd:\t00000000000000cb\nCapAmb:\t0000000000000000\n" +
		"CapInh:\t0000000000000000\nNoNewPrivs:\t1\n"
	if !verifyRootHelperStatus([]byte(valid), mask) {
		t.Fatal("correctly restricted root helper rejected")
	}
	for _, mutate := range []func(string) string{
		func(s string) string {
			return strings.Replace(s, "CapEff:\t00000000000000cb", "CapEff:\t00000000000000c9", 1)
		},
		func(s string) string { return strings.Replace(s, "0\t0\t0\t0", "0\t0\t1000\t0", 1) },
		func(s string) string { return strings.Replace(s, "Groups:\t", "Groups:\t1001", 1) },
		func(s string) string {
			return strings.Replace(s, "CapEff:\t00000000000000cb", "CapEff:\t00000000000000cf", 1)
		},
		func(s string) string {
			return strings.Replace(s, "CapPrm:\t00000000000000cb", "CapPrm:\t00000000000000c1", 1)
		},
		func(s string) string {
			return strings.Replace(s, "CapBnd:\t00000000000000cb", "CapBnd:\t00000000000000c1", 1)
		},
		func(s string) string {
			return strings.Replace(s, "CapAmb:\t0000000000000000", "CapAmb:\t0000000000000008", 1)
		},
		func(s string) string {
			return strings.Replace(s, "CapInh:\t0000000000000000", "CapInh:\t0000000000000008", 1)
		},
		func(s string) string { return strings.Replace(s, "NoNewPrivs:\t1", "NoNewPrivs:\t0", 1) },
		func(s string) string { return s + "CapEff:\t00000000000000cb\n" },
		func(s string) string { return strings.Replace(s, "CapBnd:\t00000000000000cb\n", "", 1) },
	} {
		bad := mutate(valid)
		if verifyRootHelperStatus([]byte(bad), mask) {
			t.Fatalf("untrusted runtime status accepted: %q", bad)
		}
	}
}
