package web

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestBrowserProductionFetchesStayBehindCanonicalTransportOwner(t *testing.T) {
	root := webRepositoryRoot(t)
	frontend := filepath.Join(root, "desktop", "src")
	err := filepath.WalkDir(frontend, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || (!strings.HasSuffix(entry.Name(), ".ts") && !strings.HasSuffix(entry.Name(), ".tsx")) ||
			strings.Contains(entry.Name(), ".test.") {
			return nil
		}
		relative, err := filepath.Rel(frontend, path)
		if err != nil {
			return err
		}
		relative = filepath.ToSlash(relative)
		body, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		text := string(body)
		if !strings.Contains(text, "fetch(") {
			return nil
		}
		switch relative {
		case "lib/api.ts":
			return nil
		case "mini-app/api.ts":
			if strings.Count(text, `method: "POST"`) != 1 || !strings.Contains(text, `request("/api/auth"`) ||
				strings.Contains(text, `method: "DELETE"`) || strings.Contains(text, `method: "PUT"`) ||
				strings.Contains(text, `method: "PATCH"`) {
				t.Errorf("%s adds a Mini App mutation path; only session-auth POST plus read projections are allowed", relative)
			}
			return nil
		}
		// Asset loaders fetch model bytes, not CodeMCP control-plane data.
		// Keep this exemption deliberately narrow: a single fetch(src) in
		// known canvas model components. Other fetches still require the
		// canonical operation transport and will fail this test.
		if isCanvasModelAssetFetch(relative, text) {
			return nil
		}
		// This helper converts an in-memory data: URL into a downloadable
		// Blob. It cannot dispatch a CodeMCP backend operation.
		if relative == "lib/browser-utils.ts" &&
			strings.Count(text, "fetch(") == 1 &&
			strings.Contains(text, "fetch(dataUrl)") {
			return nil
		}
		if !strings.Contains(text, "adminRequestHeaders(") {
			t.Errorf("%s uses direct fetch without canonical browser operation headers", relative)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func isCanvasModelAssetFetch(relative, body string) bool {
	if !strings.HasPrefix(relative, "components/canvasui/") &&
		!strings.HasPrefix(relative, "components/ui/canvas-ui/") {
		return false
	}
	name := filepath.Base(relative)
	switch name {
	case "AsciiObject.tsx", "AsciiObjectWebGPU.tsx",
		"DitheredObject.tsx", "DitheredObjectWebGPU.tsx",
		"GlassObject.tsx", "GlassObjectWebGPU.tsx",
		"InkObject.tsx", "InkObjectWebGPU.tsx",
		"LiquidObject.tsx", "LiquidObjectWebGPU.tsx",
		"ParticleObject.tsx", "ParticleObjectWebGPU.tsx":
		return strings.Count(body, "fetch(") == 1 &&
			strings.Contains(body, "fetch(src)") &&
			strings.Contains(body, "response.arrayBuffer()")
	}
	return false
}

func webRepositoryRoot(t *testing.T) string {
	t.Helper()
	_, current, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve web interface test path")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(current), "..", "..", ".."))
}
