package screenshot

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Screenshot returns an approved screenshot file URI, unlike ScreenCast which
// returns PipeWire stream descriptors. The GDBus helper keeps the request's
// session-bus connection alive until Request.Response arrives; separate
// "gdbus call" and "gdbus monitor" processes cannot receive directed signals.
const (
	portalObject        = "/org/freedesktop/portal/desktop"
	portalRequestPrefix = portalObject + "/request/"
	portalGIOHelper     = `import json
import sys

try:
    from gi.repository import Gio, GLib
except ImportError:
    print("PORTAL_UNAVAILABLE: GDBus Python bindings missing", file=sys.stderr)
    sys.exit(69)

try:
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
except GLib.Error:
    print("PORTAL_UNAVAILABLE: no D-Bus session", file=sys.stderr)
    sys.exit(69)

token = sys.argv[1]
expected = "/org/freedesktop/portal/desktop/request/" + bus.get_unique_name()[1:].replace(".", "_") + "/" + token
request_path = None
answer = None
loop = GLib.MainLoop()

def response_received(connection, sender, path, interface, member, parameters):
    global answer
    if path != expected and path != request_path:
        return
    status, results = parameters.unpack()
    uri = results.get("uri", "")
    if isinstance(uri, GLib.Variant):
        uri = uri.unpack()
    answer = {"handle": path, "status": int(status), "uri": str(uri)}
    if loop.is_running():
        loop.quit()

subscription = bus.signal_subscribe(
    "org.freedesktop.portal.Desktop", "org.freedesktop.portal.Request", "Response",
    None, None, Gio.DBusSignalFlags.NONE, response_received
)

try:
    request_path = bus.call_sync(
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.portal.Screenshot", "Screenshot",
        GLib.Variant("(sa{sv})", ("", {
            "handle_token": GLib.Variant("s", token),
            "interactive": GLib.Variant("b", True),
        })),
        GLib.VariantType("(o)"), Gio.DBusCallFlags.NONE, 5000, None
    ).unpack()[0]
except GLib.Error as exc:
    text = str(exc)
    if any(marker in text for marker in ("ServiceUnknown", "NameHasNoOwner", "UnknownMethod", "UnknownInterface")):
        print("PORTAL_UNAVAILABLE: screenshot service missing", file=sys.stderr)
        sys.exit(69)
    print("PORTAL_FAILED: screenshot request failed", file=sys.stderr)
    sys.exit(71)

if request_path != expected:
    print("PORTAL_FAILED: unexpected screenshot request handle", file=sys.stderr)
    sys.exit(71)

if answer is None:
    loop.run()
bus.signal_unsubscribe(subscription)
if answer is None or answer["handle"] != request_path:
    print("PORTAL_FAILED: response handle mismatch", file=sys.stderr)
    sys.exit(71)
print(json.dumps(answer))
`
)

var (
	portalHandlePattern = regexp.MustCompile(`^/org/freedesktop/portal/desktop/request/[A-Za-z0-9_]+/[A-Za-z0-9_]+$`)
	errPortalCancelled  = errors.New("screenshot: portal request cancelled by user")
)

// portalScreenshot submits one interactive portal request. ErrUnsupported is
// reserved for a missing portal/DBus helper *before* the user can approve or
// deny; a refusal, cancellation or malformed successful result never triggers
// compositor CLI fallback.
func portalScreenshot(ctx context.Context) ([]byte, error) {
	if !exists("python3") {
		return nil, ErrUnsupported
	}
	token, err := portalHandleToken()
	if err != nil {
		return nil, err
	}
	raw, err := execute(ctx, "python3", "-c", portalGIOHelper, token)
	if err != nil {
		if strings.Contains(err.Error(), "PORTAL_UNAVAILABLE:") {
			return nil, ErrUnsupported
		}
		return nil, fmt.Errorf("screenshot: GDBus portal request failed: %w", err)
	}
	result, err := parsePortalResult(raw, token)
	if err != nil {
		return nil, err
	}
	switch result.Status {
	case 0:
		return readPortalScreenshotURI(result.URI)
	case 1:
		return nil, errPortalCancelled
	default:
		return nil, fmt.Errorf("screenshot: portal denied or failed request (response %d)", result.Status)
	}
}

type portalResult struct {
	Handle string `json:"handle"`
	Status uint32 `json:"status"`
	URI    string `json:"uri"`
}

func portalHandleToken() (string, error) {
	var seed [16]byte
	if _, err := rand.Read(seed[:]); err != nil {
		return "", err
	}
	return "cm_" + hex.EncodeToString(seed[:]), nil
}

func parsePortalResult(raw []byte, token string) (portalResult, error) {
	var result portalResult
	if len(raw) == 0 || len(raw) > 8192 || json.Unmarshal(raw, &result) != nil ||
		!portalHandlePattern.MatchString(result.Handle) || token == "" ||
		!strings.HasSuffix(result.Handle, "/"+token) {
		return portalResult{}, errors.New("screenshot: invalid portal request response")
	}
	if result.Status == 0 && result.URI == "" {
		return portalResult{}, errors.New("screenshot: successful portal response has no URI")
	}
	return result, nil
}

// portalFilePath accepts only local file URIs in the current user's temporary
// storage or XDG document-portal mount. Neither arbitrary absolute paths nor
// encoded traversal may be used as a way to read unrelated private files.
func portalFilePath(raw string) (string, error) {
	if len(raw) > 8192 || strings.ContainsAny(raw, "\x00\r\n") {
		return "", errors.New("screenshot: invalid portal file URI")
	}
	uri, err := url.Parse(raw)
	if err != nil || uri == nil || uri.Scheme != "file" || uri.Host != "" || uri.Opaque != "" || uri.User != nil || uri.RawQuery != "" || uri.Fragment != "" {
		return "", errors.New("screenshot: portal returned a non-local file URI")
	}
	if strings.ContainsAny(uri.Path, "\\\x00") || !filepath.IsAbs(uri.Path) {
		return "", errors.New("screenshot: invalid portal file path")
	}
	for _, component := range strings.Split(uri.Path, "/") {
		if component == "." || component == ".." {
			return "", errors.New("screenshot: portal URI contains path traversal")
		}
	}
	// Encode a path separator or a NUL to evade normal segment validation is
	// prohibited even if url.Parse would decode it cleanly.
	escaped := strings.ToLower(uri.EscapedPath())
	if strings.Contains(escaped, "%2f") || strings.Contains(escaped, "%5c") || strings.Contains(escaped, "%00") {
		return "", errors.New("screenshot: portal URI contains encoded separators")
	}
	return uri.Path, nil
}

func portalApprovedRoots() []string {
	roots := []string{os.TempDir()}
	runtimeDir := os.Getenv("XDG_RUNTIME_DIR")
	if runtimeDir == "" {
		runtimeDir = filepath.Join("/run/user", strconv.Itoa(os.Getuid()))
	}
	if filepath.IsAbs(runtimeDir) {
		roots = append(roots, filepath.Join(runtimeDir, "doc"))
	}
	return roots
}

func readPortalScreenshotURI(raw string) ([]byte, error) {
	path, err := portalFilePath(raw)
	if err != nil {
		return nil, err
	}
	for _, allowed := range portalApprovedRoots() {
		if !filepath.IsAbs(allowed) {
			continue
		}
		rel, err := filepath.Rel(filepath.Clean(allowed), path)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			continue
		}
		root, err := os.OpenRoot(allowed)
		if err != nil {
			continue
		}
		data, readErr := readPortalRootFile(root, rel)
		_ = root.Close()
		return data, readErr
	}
	return nil, errors.New("screenshot: portal file is outside approved temporary storage")
}

func readPortalRootFile(root *os.Root, relative string) ([]byte, error) {
	// OpenRoot confines every lookup to the approved directory (also across
	// symlink races). Explicit Lstat checks reject symlinked path components.
	parts := strings.Split(filepath.ToSlash(relative), "/")
	for index := range parts {
		component := filepath.Join(parts[:index+1]...)
		info, err := root.Lstat(component)
		if err != nil {
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, errors.New("screenshot: portal path contains a symlink")
		}
		if index < len(parts)-1 && !info.IsDir() {
			return nil, errors.New("screenshot: invalid portal directory")
		}
	}
	file, err := root.Open(relative)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxBytes {
		return nil, errors.New("screenshot: portal screenshot is not a bounded regular file")
	}
	return io.ReadAll(io.LimitReader(file, maxBytes+1))
}
