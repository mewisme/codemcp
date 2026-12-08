package application

import (
	"testing"

	updatepkg "go.mewis.me/codemcp/internal/update"
)

func TestUpdateInspectionProjectsOnlyBoundedVersionsAndKnownStatus(t *testing.T) {
	got, err := projectUpdateInspection(updatepkg.CheckResult{Current: "1.0.0", Latest: "1.1.0", Status: updatepkg.StatusAvailable})
	if err != nil || got.Current != "1.0.0" || got.Latest != "1.1.0" || got.Status != updatepkg.StatusAvailable {
		t.Fatalf("unexpected projection: %+v %v", got, err)
	}
	for name, result := range map[string]updatepkg.CheckResult{
		"control characters": {Current: "1.0.0\n", Latest: "1.1.0", Status: updatepkg.StatusAvailable},
		"markup":             {Current: "1.0.0", Latest: "<b>1</b>", Status: updatepkg.StatusAvailable},
		"empty":              {Current: "", Latest: "1.1.0", Status: updatepkg.StatusAvailable},
		"unknown status":     {Current: "1.0.0", Latest: "1.1.0", Status: "mystery"},
	} {
		if _, err := projectUpdateInspection(result); err == nil {
			t.Fatalf("%s was accepted", name)
		}
	}
}
