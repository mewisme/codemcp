package tools

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"strings"
	"testing"
)

func TestScreenshotImageEncoding(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 255, A: 255})
	var pngBuffer bytes.Buffer
	if err := png.Encode(&pngBuffer, img); err != nil {
		t.Fatal(err)
	}
	actual, mime, err := screenshotEncode(pngBuffer.Bytes(), "auto", 85)
	if err != nil || mime != "image/png" || !bytes.Equal(actual, pngBuffer.Bytes()) {
		t.Fatalf("auto PNG selection: mime=%q error=%v", mime, err)
	}
	actual, mime, err = screenshotEncode(pngBuffer.Bytes(), "jpeg", 75)
	if err != nil || mime != "image/jpeg" || !bytes.HasPrefix(actual, []byte{0xff, 0xd8}) {
		t.Fatalf("JPEG selection: mime=%q error=%v", mime, err)
	}
	if _, _, err := screenshotEncode(pngBuffer.Bytes(), "gif", 85); err == nil {
		t.Fatal("unsupported screenshot format accepted")
	}
}

func TestScreenshotInlinePNGPreservedBetweenFourAndTenMiB(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 1600, 1024))
	seed := uint32(29)
	for i := 0; i < len(img.Pix); i += 4 {
		seed ^= seed << 13
		seed ^= seed >> 17
		seed ^= seed << 5
		img.Pix[i], img.Pix[i+1], img.Pix[i+2], img.Pix[i+3] = byte(seed), byte(seed>>8), byte(seed>>16), 255
	}
	var original bytes.Buffer
	if err := png.Encode(&original, img); err != nil {
		t.Fatal(err)
	}
	if original.Len() <= 4<<20 || original.Len() >= screenshotMaxInlineBytes {
		t.Fatalf("test PNG must fit between old and new inline limits: %d bytes", original.Len())
	}
	for _, format := range []string{"auto", "png"} {
		encoded, mime, err := screenshotEncodeWithLimits(original.Bytes(), format, 85, 0, 0)
		if err != nil || mime != "image/png" || !bytes.Equal(encoded, original.Bytes()) {
			t.Fatalf("format=%s should preserve the original PNG: mime=%s err=%v", format, mime, err)
		}
	}
}

func TestTelegramScreenshotPublishesLosslessPNGWhileInlineCanCompress(t *testing.T) {
	// Generate a screenshot just above the 10 MiB MCP inline budget. Its pixels
	// must survive Telegram delivery without JPEG conversion or downscaling.
	imageData := image.NewRGBA(image.Rect(0, 0, 2560, 1600))
	seed := uint32(7)
	for i := 0; i < len(imageData.Pix); i += 4 {
		seed ^= seed << 13
		seed ^= seed >> 17
		seed ^= seed << 5
		imageData.Pix[i], imageData.Pix[i+1], imageData.Pix[i+2], imageData.Pix[i+3] = byte(seed), byte(seed>>8), byte(seed>>16), 255
	}
	var original bytes.Buffer
	if err := png.Encode(&original, imageData); err != nil {
		t.Fatal(err)
	}
	if original.Len() <= screenshotMaxInlineBytes {
		t.Fatalf("test PNG is not larger than inline cap: %d", original.Len())
	}
	if _, _, err := screenshotEncodeWithLimits(original.Bytes(), "png", 85, 0, 0); err == nil {
		t.Fatal("explicit PNG over the MCP 10 MiB limit must fail without silent downscaling")
	}
	inline, mime, err := screenshotEncodeWithLimits(original.Bytes(), "auto", 85, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if mime != "image/jpeg" || len(inline) > screenshotMaxInlineBytes {
		t.Fatalf("inline format=%s length=%d", mime, len(inline))
	}
	called := false
	err = publishOriginalScreenshot(t.Context(), func(_ context.Context, workspaceID, target string, data []byte, contentType string) error {
		called = true
		if workspaceID != "ws_capture" || target != "screen" || contentType != "image/png" || !bytes.Equal(data, original.Bytes()) {
			t.Fatalf("lossless asset mismatch: workspace=%s target=%s mime=%s length=%d", workspaceID, target, contentType, len(data))
		}
		return nil
	}, "ws_capture", "screen", original.Bytes())
	if err != nil || !called {
		t.Fatalf("asset upload was not called: %v", err)
	}
}

func TestScreenshotImageResizingPreservesAspectRatio(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 12, 6))
	var original bytes.Buffer
	if err := png.Encode(&original, img); err != nil {
		t.Fatal(err)
	}
	encoded, mime, err := screenshotEncodeWithLimits(original.Bytes(), "png", 85, 6, 0)
	if err != nil || mime != "image/png" {
		t.Fatalf("resize PNG: mime=%q err=%v", mime, err)
	}
	config, err := png.DecodeConfig(bytes.NewReader(encoded))
	if err != nil || config.Width != 6 || config.Height != 3 {
		t.Fatalf("dimensions=%dx%d, err=%v", config.Width, config.Height, err)
	}
	encoded, mime, err = screenshotEncodeWithLimits(original.Bytes(), "jpeg", 85, 0, 2)
	if err != nil || mime != "image/jpeg" {
		t.Fatalf("resize JPEG: mime=%q err=%v", mime, err)
	}
	jpegConfig, err := jpeg.DecodeConfig(bytes.NewReader(encoded))
	if err != nil || jpegConfig.Width != 4 || jpegConfig.Height != 2 {
		t.Fatalf("dimensions=%dx%d, err=%v", jpegConfig.Width, jpegConfig.Height, err)
	}
}

func TestScreenshotRequestValidation(t *testing.T) {
	cases := []struct {
		name   string
		target string
		args   map[string]any
		valid  bool
	}{
		{"screen", "screen", map[string]any{}, true},
		{"window missing ID", "window", map[string]any{}, false},
		{"monitor ID", "monitor", map[string]any{"target_id": "1"}, true},
		{"region missing", "region", map[string]any{}, false},
		{"region zero width", "region", map[string]any{"region": map[string]any{"x": 0, "y": 0, "width": 0, "height": 10}}, false},
		{"region valid", "region", map[string]any{"region": map[string]any{"x": -5, "y": 2, "width": 10, "height": 20}}, true},
		{"invalid cursor", "screen", map[string]any{"include_cursor": "yes"}, false},
		{"unexpected region", "screen", map[string]any{"region": map[string]any{}}, false},
		{"raise window", "window", map[string]any{"target_id": "123", "raise_window": true}, true},
		{"raise wrong target", "screen", map[string]any{"raise_window": true}, false},
		{"raise invalid boolean", "window", map[string]any{"target_id": "123", "raise_window": "yes"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := screenshotRequest(tc.args, tc.target)
			if (err == nil) != tc.valid {
				t.Fatalf("valid=%v err=%v", tc.valid, err)
			}
		})
	}
}

func TestScreenshotRaiseWindowArgument(t *testing.T) {
	req, err := screenshotRequest(map[string]any{"target_id": "123", "raise_window": true}, "window")
	if err != nil || !req.RaiseWindow {
		t.Fatalf("raise window request %#v error=%v", req, err)
	}
}

func TestScreenshotApprovalCannotBeReplayed(t *testing.T) {
	var guard screenshotApprovalUses
	if !guard.claim("req_one") || guard.claim("req_one") {
		t.Fatal("screenshot approval replay was accepted")
	}
	if !guard.claim("req_two") {
		t.Fatal("independent approval rejected")
	}
}

func TestScreenshotApprovalRequiresExactSessionBinding(t *testing.T) {
	a := MCPSessionFingerprint("session-A")
	if !screenshotApprovalSessionMatches(a, "session-A") {
		t.Fatal("matching MCP screenshot approval denied")
	}
	if screenshotApprovalSessionMatches(a, "session-B") ||
		screenshotApprovalSessionMatches(a, "") ||
		screenshotApprovalSessionMatches("", "session-A") {
		t.Fatal("cross-session or sessionless approval binding accepted")
	}
	if !screenshotApprovalSessionMatches("", "") {
		t.Fatal("local sessionless approval should match local context")
	}
}

func TestScreenshotRegistrationAndPreflight(t *testing.T) {
	registry := NewRegistry()
	RegisterScreenshotTools(registry, &Runtime{})
	schema, ok := registry.Schema("screenshot")
	if !ok || schema.Approval == nil || !schema.Approval.Inline {
		t.Fatal("missing screenshot inline approval metadata")
	}
	scoped, err := registry.WorkspaceScoped("screenshot")
	if err != nil || !scoped {
		t.Fatalf("workspace scope: %v %v", scoped, err)
	}
	if len(registry.ListSchemas()) != 1 {
		t.Fatal("expected exactly one tool")
	}
	if !strings.Contains(string(schema.InputSchema), "\"webview\"") || !strings.Contains(string(schema.InputSchema), "\"element\"") ||
		!strings.Contains(string(schema.InputSchema), "\"full_page\"") ||
		!strings.Contains(string(schema.InputSchema), "\"max_width\"") {
		t.Fatal("screenshot schema missing browser and resize options")
	}
	result, err := registry.Call(context.Background(), "screenshot", map[string]any{"workspace_id": "ws_invalid", "action": "capture"})
	if err != nil || !result.IsError {
		t.Fatalf("expected access preflight denial: %+v %v", result, err)
	}
}

func TestScreenshotBrowserNeedsTrustedOwnedAgent(t *testing.T) {
	runtime := &Runtime{}
	if _, err := screenshotBrowserTargets(context.Background(), runtime, "ws_test", "webview"); err == nil {
		t.Fatal("browser targets exposed without an attached owned browser manager")
	}
	if _, err := screenshotCaptureBrowser(context.Background(), runtime, "ws_test", "element", map[string]any{
		"agent_id": "agent_0123456789abcdef", "selector": "body",
	}); err == nil {
		t.Fatal("untrusted browser target captured without provider and controller")
	}
}
