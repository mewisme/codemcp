package telegram

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// Prevent the Go release pipeline from accidentally rebuilding a retired
// Browser Admin entrypoint when constructing the embedded Mini App.
func TestEmbeddedFrontendBuildHasNoBrowserAdminEntrypoint(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("could not locate embedded Mini App package")
	}
	root := filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
	for _, relative := range []string{
		"desktop/index.html",
		"desktop/vite.admin-web.config.ts",
		"desktop/src/App.tsx",
		"desktop/src/router.tsx",
		"desktop/src/lib/admin-http-client.ts",
		"desktop/src/lib/admin-navigation.ts",
		"desktop/src/lib/api.ts",
		"desktop/src/features",
		"desktop/e2e/admin.spec.ts",
	} {
		if _, err := os.Stat(filepath.Join(root, relative)); !os.IsNotExist(err) {
			t.Errorf("retired Browser Admin source/entrypoint %q still exists: %v", relative, err)
		}
	}

	for _, relative := range []string{
		"desktop/src/index.html",
		"desktop/src/main.tsx",
		"desktop/mini-app.html",
		"desktop/vite.config.ts",
		"desktop/vite.mini-app.config.ts",
		"desktop/src/lib/api-types.ts",
		"internal/telegram/mini_app_web_embed.go",
	} {
		if _, err := os.Stat(filepath.Join(root, relative)); err != nil {
			t.Errorf("surviving native/Mini App source %q is missing: %v", relative, err)
		}
	}

	// The source-root entry now belongs to native Desktop, not retired Browser Admin.
	// Keep checking its actual bootstrap identity rather than forbidding src/main.tsx.
	for _, entry := range []struct {
		path      string
		required  []string
		forbidden []string
	}{
		{"desktop/src/main.tsx", []string{"DesktopApp", "desktopRuntimeClient", "data-codemcp-desktop-root"}, []string{"AdminApp", "admin-http-client"}},
		{"desktop/src/index.html", []string{"desktop-root", "/main.tsx"}, []string{"admin-root", "mini-app-root"}},
	} {
		source, err := os.ReadFile(filepath.Join(root, entry.path))
		if err != nil {
			t.Fatal(err)
		}
		for _, fragment := range entry.required {
			if !strings.Contains(string(source), fragment) {
				t.Errorf("%s lost native Desktop bootstrap marker %q", entry.path, fragment)
			}
		}
		for _, fragment := range entry.forbidden {
			if strings.Contains(string(source), fragment) {
				t.Errorf("%s contains retired frontend marker %q", entry.path, fragment)
			}
		}
	}

	data, err := os.ReadFile(filepath.Join(root, "desktop/package.json"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		Scripts map[string]string `json:"scripts"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"build:admin", "dev:admin"} {
		if _, ok := manifest.Scripts[name]; ok {
			t.Errorf("Browser Admin build command %q survived", name)
		}
	}
	embedded := manifest.Scripts["build:embedded"]
	if !strings.Contains(embedded, "vite.mini-app.config.ts") ||
		strings.Contains(embedded, "admin") || strings.Contains(embedded, "vite build &&") {
		t.Errorf("Go embedded frontend build must produce only Telegram Mini App: %q", embedded)
	}
	for _, check := range []struct {
		file      string
		forbidden []string
		required  []string
	}{
		{"desktop/playwright.config.ts", []string{"adminURL", "admin-desktop", "admin-mobile", "admin-tablet", "vite.admin-web"}, []string{"mini-mobile", "mini-desktop"}},
		{"desktop/tsconfig.node.json", []string{"vite.admin-web.config.ts"}, []string{"vite.mini-app.config.ts"}},
		{"scripts/dev/install-local.mjs", []string{"internal/interface/web/dist"}, []string{"internal/telegram/mini-app-dist/mini-app.html"}},
		{".github/workflows/release.yml", []string{"internal/interface/web/dist"}, []string{"internal/telegram/mini-app-dist"}},
		{".github/workflows/ci.yml", []string{"internal/interface/web/dist"}, []string{"internal/telegram/mini-app-dist"}},
		{"Makefile", []string{"dev:admin"}, []string{"build:embedded", "dev:mini-app"}},
	} {
		source, err := os.ReadFile(filepath.Join(root, check.file))
		if err != nil {
			t.Fatal(err)
		}
		for _, fragment := range check.forbidden {
			if strings.Contains(string(source), fragment) {
				t.Errorf("%s still refers to Browser Admin build %q", check.file, fragment)
			}
		}
		for _, fragment := range check.required {
			if !strings.Contains(string(source), fragment) {
				t.Errorf("%s lost required retained frontend build reference %q", check.file, fragment)
			}
		}
	}
}
