//go:build linux || darwin

package worker

import "testing"

func TestUnixPrincipalReadinessRejectsMissingAccountsAndAdditionalGroups(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if knownUnixPrincipal(0, 0) || knownUnixPrincipal(^uint32(0), ^uint32(0)) {
		t.Fatal("root or an absent OS principal was considered ready")
	}
	if !dedicatedUnixGroups(123, nil) || !dedicatedUnixGroups(123, []int{123}) {
		t.Fatal("private broker group set rejected")
	}
	for _, groups := range [][]int{{123, 456}, {0}, {-1}, {456}} {
		if dedicatedUnixGroups(123, groups) {
			t.Fatalf("inherited foreign group accepted: %v", groups)
		}
	}
}
