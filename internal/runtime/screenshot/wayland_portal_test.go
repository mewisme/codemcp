package screenshot

import (
	"encoding/json"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestPortalResultParser(t *testing.T) {
	token := "cm_abc123"
	handle := portalRequestPrefix + "1_225/" + token
	for _, status := range []uint32{0, 1, 2} {
		raw, _ := json.Marshal(portalResult{Handle: handle, Status: status, URI: "file:///tmp/capture%20file.png"})
		got, err := parsePortalResult(raw, token)
		if err != nil || got.Status != status || got.URI != "file:///tmp/capture%20file.png" || got.Handle != handle {
			t.Fatalf("response status %d: got=%+v err=%v", status, got, err)
		}
	}
	bad := []string{
		`{}`,
		`[]`,
		`{"handle":"/org/freedesktop/portal/desktop/request/1_225/other","status":0,"uri":"file:///tmp/test.png"}`,
		`{"handle":"/org/freedesktop/portal/desktop/request/1_225/cm_abc123/extra","status":0,"uri":"file:///tmp/test.png"}`,
		`{"handle":"/org/freedesktop/portal/desktop/request/1_225/cm_abc123","status":0}`,
		`{"handle":"/org/freedesktop/portal/desktop/request/1_225/cm_abc123","status":-1}`,
		strings.Repeat("x", 8193),
	}
	for _, raw := range bad {
		if _, err := parsePortalResult([]byte(raw), token); err == nil {
			t.Errorf("accepted invalid portal result: %q", raw)
		}
	}
}

func TestPortalUsesPersistentGDBusConnection(t *testing.T) {
	if !strings.Contains(portalGIOHelper, "bus.signal_subscribe") ||
		!strings.Contains(portalGIOHelper, "bus.call_sync") ||
		!strings.Contains(portalGIOHelper, "interactive") ||
		!strings.Contains(portalGIOHelper, "GLib.Variant(\"b\", True)") {
		t.Fatal("portal helper must subscribe before an interactive Screenshot request")
	}
	if strings.Index(portalGIOHelper, "bus.signal_subscribe") > strings.Index(portalGIOHelper, "bus.call_sync") {
		t.Fatal("response handler must be installed before the screenshot method call")
	}
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}
	script := "import sys; compile(sys.argv[1], '<portal>', 'exec')"
	if output, err := exec.Command(python, "-c", script, portalGIOHelper).CombinedOutput(); err != nil {
		t.Fatalf("portal helper invalid Python: %v: %s", err, output)
	}
}

func TestPortalFileURIValidation(t *testing.T) {
	good := []string{
		"file:///tmp/Screenshot-1.png",
		"file:///run/user/1000/doc/abcd/Screenshot%20Two.png",
	}
	for _, raw := range good {
		if _, err := portalFilePath(raw); err != nil {
			t.Errorf("rejected ordinary local portal URI %q: %v", raw, err)
		}
	}
	bad := []string{
		"https://example.org/file.png",
		"file://attacker.example/tmp/capture.png",
		"file://localhost/tmp/capture.png",
		"file:relative.png",
		"file:///tmp/../etc/passwd",
		"file:///tmp/%2e%2e/etc/passwd",
		"file:///tmp/%2E%2E/etc/passwd",
		"file:///tmp/directory%2f..%2fsecret.png",
		"file:///tmp/capture%00.png",
		"file:///tmp/capture%5c..%5cpasswd",
		"file:///tmp/capture.png?query=yes",
		"file:///tmp/capture.png#fragment",
		"file:///tmp/file\\name.png",
		"file:///tmp/image.png\x00",
	}
	for _, raw := range bad {
		if path, err := portalFilePath(raw); err == nil {
			t.Errorf("accepted unsafe URI %q as %q", raw, path)
		}
	}
}

func TestReadPortalScreenshotRestrictsStorage(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	runtime := t.TempDir()
	t.Setenv("XDG_RUNTIME_DIR", runtime)
	img := []byte("test png bytes are validated by Capture")

	approved := filepath.Join(tmp, "Screen shot.png")
	if err := os.WriteFile(approved, img, 0600); err != nil {
		t.Fatal(err)
	}
	data, err := readPortalScreenshotURI((&url.URL{Scheme: "file", Path: approved}).String())
	if err != nil || string(data) != string(img) {
		t.Fatalf("approved temporary image: got=%q err=%v", data, err)
	}
	docDir := filepath.Join(runtime, "doc", "generated")
	if err := os.MkdirAll(docDir, 0700); err != nil {
		t.Fatal(err)
	}
	doc := filepath.Join(docDir, "Screenshot.png")
	if err := os.WriteFile(doc, img, 0600); err != nil {
		t.Fatal(err)
	}
	if data, err := readPortalScreenshotURI((&url.URL{Scheme: "file", Path: doc}).String()); err != nil || string(data) != string(img) {
		t.Fatalf("approved document portal image: got=%q err=%v", data, err)
	}
	outside := filepath.Join(runtime, "private.png")
	if err := os.WriteFile(outside, img, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readPortalScreenshotURI((&url.URL{Scheme: "file", Path: outside}).String()); err == nil {
		t.Fatal("accepted a non-document file in the runtime directory")
	}
	if err := os.Symlink(outside, filepath.Join(tmp, "linked.png")); err != nil {
		t.Fatal(err)
	}
	if _, err := readPortalScreenshotURI((&url.URL{Scheme: "file", Path: filepath.Join(tmp, "linked.png")}).String()); err == nil {
		t.Fatal("accepted symlink to unapproved file")
	}
	if err := os.Symlink(docDir, filepath.Join(tmp, "dir-link")); err != nil {
		t.Fatal(err)
	}
	if _, err := readPortalScreenshotURI((&url.URL{Scheme: "file", Path: filepath.Join(tmp, "dir-link", "Screenshot.png")}).String()); err == nil {
		t.Fatal("accepted a symlinked directory")
	}
	if _, err := readPortalScreenshotURI((&url.URL{Scheme: "file", Path: tmp}).String()); err == nil {
		t.Fatal("accepted a directory as an image")
	}
	if _, err := readPortalScreenshotURI((&url.URL{Scheme: "file", Path: filepath.Join(tmp, "missing.png")}).String()); err == nil {
		t.Fatal("accepted a nonexistent screenshot")
	}
}
