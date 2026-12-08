package desktoptransport

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/integrations/codegraph"
	"go.mewis.me/codemcp/internal/integrations/rtk"
)

func fixtureZip(t *testing.T, entry string, content []byte) ([]byte, string) {
	t.Helper()
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	header := &zip.FileHeader{Name: entry, Method: zip.Deflate}
	header.SetMode(0o755)
	file, err := writer.CreateHeader(header)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(buffer.Bytes())
	return buffer.Bytes(), hex.EncodeToString(sum[:])
}

func archiveClient(archive []byte, downloads *atomic.Int32) *http.Client {
	return &http.Client{Transport: roundTripFunction(func(request *http.Request) (*http.Response, error) {
		downloads.Add(1)
		return &http.Response{
			StatusCode: http.StatusOK, Header: http.Header{}, Request: request,
			ContentLength: int64(len(archive)), Body: io.NopCloser(bytes.NewReader(archive)),
		}, nil
	})}
}

func TestDesktopManagedInstallThroughGoOwnerActivatesAndVerifiesLocalReleaseFixture(t *testing.T) {
	harness := newIntegrationActionHarness(t)
	t.Setenv("PATH", t.TempDir())
	cfg := config.Default()
	cfg.Tunnel.Enabled = false
	cfg.Integrations.RTK.Enabled = true
	cfg.Integrations.CodeGraph.Enabled = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	rtkEntry := "rtk"
	if runtime.GOOS == "windows" {
		rtkEntry = "rtk.exe"
	}
	rtkArchive, rtkSum := fixtureZip(t, rtkEntry, []byte("fixture-rtk-binary"))
	defer rtk.ReplacePlatformForTesting(runtime.GOOS, runtime.GOARCH, rtk.Platform{
		Executable: rtkEntry,
		Portable:   rtk.Portable{URL: "https://fixture.invalid/rtk.zip", SHA256: rtkSum, Archive: "zip", Entrypoint: rtkEntry},
	})()
	graphArchive, graphSum := fixtureZip(t, "bin/codegraph", []byte("fixture-codegraph-binary"))
	defer codegraph.ReplaceAssetForTesting(runtime.GOOS, runtime.GOARCH, codegraph.Asset{
		Target: "fixture", URL: "https://fixture.invalid/codegraph.zip", SHA256: graphSum, Archive: "zip", Entrypoint: "bin/codegraph",
	})()
	var rtkDownloads, graphDownloads atomic.Int32
	rtkRoot := filepath.Join(t.TempDir(), "rtk-assets")
	graphRoot := filepath.Join(t.TempDir(), "codegraph-assets")
	if err := application.BindRTKOperations(harness.dispatcher, &application.RTKService{
		LoadConfig: config.Load, SetField: application.SetConfigField, ManagedRoot: rtkRoot,
		HTTPClient: archiveClient(rtkArchive, &rtkDownloads),
	}); err != nil {
		t.Fatal(err)
	}
	if err := application.BindCodeGraphOperations(harness.dispatcher, &application.CodeGraphService{
		LoadConfig: config.Load, ManagedRoot: graphRoot, HTTPClient: archiveClient(graphArchive, &graphDownloads),
	}); err != nil {
		t.Fatal(err)
	}

	// Nothing is installed before the explicit, confirmed install.
	var before rtk.Status
	body, err := harness.call(capability.IntegrationRTKStatus, map[string]any{}, false)
	if err != nil || json.Unmarshal(body, &before) != nil || before.Verified || before.ManagedInstalled {
		t.Fatalf("RTK reported an executable before installation: %s err=%v", body, err)
	}
	if _, err := harness.call(capability.IntegrationRTKInstall, map[string]any{}, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed RTK install: %v", err)
	}
	if rtkDownloads.Load() != 0 || graphDownloads.Load() != 0 {
		t.Fatal("unconfirmed install downloaded an asset")
	}

	body, err = harness.call(capability.IntegrationRTKInstall, map[string]any{}, true)
	if err != nil {
		t.Fatalf("confirmed RTK install failed: %v", err)
	}
	var installed rtk.InstallResult
	if err := json.Unmarshal(body, &installed); err != nil || !installed.Installed || !installed.Status.Verified ||
		!installed.Status.ManagedInstalled || installed.Path == "" || !strings.HasPrefix(installed.Path, rtkRoot) {
		t.Fatalf("RTK install result: %s err=%v", body, err)
	}
	if data, err := os.ReadFile(installed.Path); err != nil || string(data) != "fixture-rtk-binary" {
		t.Fatalf("installed RTK executable was not persisted: %v", err)
	}
	var after rtk.Status
	body, err = harness.call(capability.IntegrationRTKStatus, map[string]any{}, false)
	if err != nil || json.Unmarshal(body, &after) != nil || !after.Verified || !after.ManagedInstalled || after.Source != rtk.SourceManaged {
		t.Fatalf("RTK status readback after install: %s err=%v", body, err)
	}
	body, err = harness.call(capability.IntegrationRTKInstall, map[string]any{}, true)
	if err != nil {
		t.Fatal(err)
	}
	var repeated rtk.InstallResult
	if err := json.Unmarshal(body, &repeated); err != nil || repeated.Installed || !repeated.AlreadyInstalled || rtkDownloads.Load() != 1 {
		t.Fatalf("repeat RTK install must reuse the verified asset: %s downloads=%d", body, rtkDownloads.Load())
	}

	if _, err := harness.call(capability.IntegrationCodeGraphInstall, map[string]any{}, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed CodeGraph install: %v", err)
	}
	body, err = harness.call(capability.IntegrationCodeGraphInstall, map[string]any{}, true)
	if err != nil {
		t.Fatalf("confirmed CodeGraph install failed: %v", err)
	}
	var graph codegraph.InstallResult
	if err := json.Unmarshal(body, &graph); err != nil || !graph.Installed || !graph.Status.ManagedInstalled ||
		!graph.Status.Resolution.Verified || graph.Status.Resolution.Source != codegraph.ExecutableManaged ||
		!strings.HasPrefix(graph.Path, graphRoot) {
		t.Fatalf("CodeGraph install result: %s err=%v", body, err)
	}
	if data, err := os.ReadFile(graph.Path); err != nil || string(data) != "fixture-codegraph-binary" {
		t.Fatalf("installed CodeGraph executable was not persisted: %v", err)
	}
	var graphStatus codegraph.Status
	body, err = harness.call(capability.IntegrationCodeGraphStatus, map[string]any{}, false)
	if err != nil || json.Unmarshal(body, &graphStatus) != nil || !graphStatus.ManagedInstalled || !graphStatus.Resolution.Verified {
		t.Fatalf("CodeGraph status readback after install: %s err=%v", body, err)
	}
	if graphDownloads.Load() != 1 {
		t.Fatalf("CodeGraph downloads=%d", graphDownloads.Load())
	}
}
