package capability

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRetiredBrowserAdminNoLongerHasCapabilityBindings(t *testing.T) {
	if _, ok := Lookup(ID("oauth.callback.complete")); ok {
		t.Fatal("HTTP OAuth callback was retained as an active protocol capability")
	}
	manual, ok := Lookup(UpstreamAuthComplete)
	if !ok || manual.Audience != AudienceOperator || manual.Authorization != AuthorizationOperator {
		t.Fatalf("Go manual OAuth completion lost operator boundary: %#v", manual)
	}
	if SurfaceActive(SurfaceBrowser) {
		t.Fatal("removed Admin Browser advertised as an active product surface")
	}
	for _, surface := range ProductSurfaces {
		if surface == SurfaceBrowser || surface == SurfaceAdminAPI {
			t.Fatalf("retired Admin surface %q was retained", surface)
		}
	}
	for _, operation := range All() {
		if _, ok := operation.Surface(SurfaceBrowser); ok {
			t.Fatalf("retired Browser product contract retained by %q", operation.ID)
		}
		if _, ok := operation.Surface(SurfaceAdminAPI); ok {
			t.Fatalf("retired Admin HTTP transport retained by %q", operation.ID)
		}
	}
	_, testFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate repository")
	}
	repositoryRoot := filepath.Clean(filepath.Join(filepath.Dir(testFile), "..", ".."))
	for _, relative := range []string{"internal/interface/admin/api.go", "internal/interface/admin/oauth.go", "internal/interface/web/embed.go"} {
		if _, err := os.Stat(filepath.Join(repositoryRoot, relative)); !os.IsNotExist(err) {
			t.Fatalf("retired Admin Go source %s is still present: %v", relative, err)
		}
	}
	appSource, err := os.ReadFile(filepath.Join(repositoryRoot, "internal/app/app.go"))
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"internal/interface/admin", "internal/interface/web", "AdminHandler()", "/oauth/callback/", "/api/activity/"} {
		if strings.Contains(string(appSource), forbidden) {
			t.Fatalf("application still mounts legacy Admin HTTP entry point %q", forbidden)
		}
	}
}
