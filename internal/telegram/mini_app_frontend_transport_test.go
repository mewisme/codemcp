package telegram

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

// Kept alongside the embedded Mini App HTTP owner, independently of the
// Browser Admin interface/web package that is retired in later phases.
func TestMiniAppProductionFetchesStayReadOnlyExceptSessionAuthentication(t *testing.T) {
	_, source, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve Mini App security test")
	}
	root := filepath.Clean(filepath.Join(filepath.Dir(source), "..", ".."))
	miniApp := filepath.Join(root, "desktop", "src", "mini-app")
	apiSeen := false
	if err := filepath.WalkDir(miniApp, func(file string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || (!strings.HasSuffix(entry.Name(), ".ts") && !strings.HasSuffix(entry.Name(), ".tsx")) ||
			strings.Contains(entry.Name(), ".test.") {
			return nil
		}
		relative, err := filepath.Rel(miniApp, file)
		if err != nil {
			return err
		}
		relative = filepath.ToSlash(relative)
		body, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		text := string(body)
		if relative != "api.ts" {
			// Every Mini App network request must go through the dedicated
			// same-origin, credentialed, read-only transport.
			if strings.Contains(text, "fetch(") {
				t.Errorf("%s bypasses the Mini App canonical API transport", relative)
			}
			return nil
		}
		apiSeen = true
		if !strings.Contains(text, "fetch(path, { ...init, credentials: \"same-origin\" })") {
			t.Error("Mini App API requests do not enforce same-origin session credentials")
		}
		if strings.Count(text, `method: "POST"`) != 1 || !strings.Contains(text, `request("/api/auth"`) ||
			strings.Contains(text, `method: "DELETE"`) || strings.Contains(text, `method: "PUT"`) ||
			strings.Contains(text, `method: "PATCH"`) {
			t.Error("Mini App adds a mutation path; only session-auth POST plus read projections are allowed")
		}
		for _, forbidden := range []string{"@/lib/api\"", "@/lib/admin-http-client\"", "adminRequestHeaders(", "adminToken", "adminApi"} {
			if strings.Contains(text, forbidden) {
				t.Errorf("Mini App API imports or uses retired Browser Admin transport: %s", forbidden)
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if !apiSeen {
		t.Fatal("Mini App canonical api.ts was removed or moved without updating the security contract")
	}
}

func TestSurvivingDesktopAndMiniAppDoNotImportAdminBrowserModules(t *testing.T) {
	_, source, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate source root for transport boundary")
	}
	root := filepath.Clean(filepath.Join(filepath.Dir(source), "..", ".."))
	frontend := filepath.Join(root, "desktop", "src")
	// Desktop and Telegram Mini App now share desktop/src; the old src/desktop
	// subtree was removed by the source-ownership restructure.
	if err := filepath.WalkDir(frontend, func(file string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || (!strings.HasSuffix(entry.Name(), ".ts") && !strings.HasSuffix(entry.Name(), ".tsx")) {
			return nil
		}
		data, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		// A static import or re-export of the Browser Admin HTTP client
		// would force its initialization even on native/Mini App startup.
		expression := regexp.MustCompile(`(?:from\s*["']|import\s*\(["'])(@/[^"']+)`)
		for _, match := range expression.FindAllStringSubmatch(string(data), -1) {
			target := match[1]
			switch {
			case target == "@/lib/api", target == "@/lib/admin-http-client", target == "@/lib/operations",
				target == "@/lib/activity-stream", target == "@/lib/approval-stream",
				target == "@/lib/completion-stream", target == "@/lib/execution-stream",
				strings.HasPrefix(target, "@/features/"):
				t.Errorf("%s imports Browser Admin-only module %s", file, target)
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	dto, err := os.ReadFile(filepath.Join(frontend, "lib", "api-types.ts"))
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"adminToken", "adminApi", "sessionStorage", "localStorage", "fetch("} {
		if strings.Contains(string(dto), forbidden) {
			t.Errorf("transport-neutral DTOs contain Browser Admin runtime dependency %q", forbidden)
		}
	}
}
