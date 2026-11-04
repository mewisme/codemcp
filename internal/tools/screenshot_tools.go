package tools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"reflect"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/runtime/screenshot"
)

// screenshotMaxInlineBytes bounds only the image payload returned to MCP clients.
// Other transports such as Telegram Assets use their own independent limits.
const screenshotMaxInlineBytes = 10 * 1024 * 1024

// RegisterScreenshotTools installs the single workspace-scoped screenshot endpoint.
func RegisterScreenshotTools(registry *Registry, runtime *Runtime) {
	var approvalUses screenshotApprovalUses
	registry.MustRegister("screenshot", Schema{
		Name: "screenshot", Title: "Screenshot", Description: "List or capture screen, monitor, window, region, CodeMCP-managed Desktop WebView2 or Chromium tab, or CSS element. Webview supports full_page. Window capture supports optional raise_window. Captures require approval. Images are bounded PNG/JPEG. Approved captures are also delivered to authorized Telegram Assets topics when Telegram topics are connected and enabled.",
		Approval:    inlineApprovalMetadata(),
		Capability:  toolCapability(CapabilityDomainCapture),
		Annotations: map[string]any{"readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": true},
		InputSchema: json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"},"action":{"type":"string","enum":["list_targets","capture"]},"target":{"type":"string","enum":["screen","monitor","window","region","webview","element"]},"target_id":{"type":"string"},"agent_id":{"type":"string"},"selector":{"type":"string","maxLength":4096},"full_page":{"type":"boolean"},"region":{"type":"object","properties":{"x":{"type":"integer"},"y":{"type":"integer"},"width":{"type":"integer"},"height":{"type":"integer"}},"required":["x","y","width","height"],"additionalProperties":false},"include_cursor":{"type":"boolean"},"raise_window":{"type":"boolean"},"format":{"type":"string","enum":["auto","png","jpeg"]},"quality":{"type":"integer","minimum":1,"maximum":100},"max_width":{"type":"integer","minimum":1,"maximum":8192},"max_height":{"type":"integer","minimum":1,"maximum":8192}},"required":["workspace_id","action"],"additionalProperties":false}`),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		if _, err = runtime.ResolveWorkspaceAccess(ctx, workspaceID); err != nil {
			return ErrorResult(err), nil
		}
		action, err := requiredString(args, "action")
		if err != nil {
			return ErrorResult(err), nil
		}
		target := "screen"
		if value, exists := args["target"]; exists {
			var ok bool
			target, ok = value.(string)
			if !ok {
				return ErrorResult(fmt.Errorf("target must be a string")), nil
			}
		}
		switch target {
		case "screen", "monitor", "window", "region", "webview", "element":
		default:
			return ErrorResult(fmt.Errorf("unsupported screenshot target %q", target)), nil
		}
		if action != "capture" && action != "list_targets" {
			return ErrorResult(fmt.Errorf("unsupported screenshot action %q", action)), nil
		}
		browserTarget := target == "webview" || target == "element"
		if browserTarget && action == "list_targets" {
			targets, err := screenshotBrowserTargets(ctx, runtime, workspaceID, target)
			if err != nil {
				return ErrorResult(err), nil
			}
			return JSONResult(targets), nil
		}
		if action == "list_targets" && target != "window" {
			targets, err := screenshot.List(ctx, target)
			if err != nil {
				return ErrorResult(err), nil
			}
			return JSONResult(targets), nil
		}
		// A direct Registry.Call must never bypass runtime-owned approval enforcement.
		requestID := strings.TrimSpace(ApprovalRequestID(ctx))
		if runtime.Approvals == nil || requestID == "" {
			return Result{}, controlguard.New(controlguard.CodeExternalAccess, "Screenshot access requires approval to read visible screen content or window titles; approved captures may also be sent to the connected Telegram Assets topic", true, nil)
		}
		approved, ok := runtime.Approvals.Get(requestID)
		if !ok || approved.Status != approval.StatusConsumed || approved.TargetTool != "screenshot" || approved.WorkspaceID != workspaceID {
			return ErrorResult(fmt.Errorf("screenshot capture requires a consumed approval")), nil
		}
		// A sessionless local approval must never be replayed by an MCP
		// client carrying a different session identity (or vice versa).
		if !screenshotApprovalSessionMatches(approved.SessionHash, MCPSessionID(ctx)) {
			return ErrorResult(fmt.Errorf("screenshot approval belongs to a different session")), nil
		}
		var approvedArgs map[string]any
		if err := json.Unmarshal(approved.Arguments, &approvedArgs); err != nil {
			return ErrorResult(fmt.Errorf("invalid approved screenshot arguments")), nil
		}
		approvedAction, _ := approvedArgs["action"].(string)
		if approvedAction != action {
			return ErrorResult(fmt.Errorf("approval does not authorize this screenshot action")), nil
		}
		currentJSON, err := json.Marshal(args)
		if err != nil {
			return ErrorResult(err), nil
		}
		var currentArgs map[string]any
		if err := json.Unmarshal(currentJSON, &currentArgs); err != nil {
			return ErrorResult(err), nil
		}
		if !reflect.DeepEqual(approvedArgs, currentArgs) {
			return ErrorResult(fmt.Errorf("approval arguments do not match screenshot request")), nil
		}
		if !approvalUses.claim(requestID) {
			return ErrorResult(fmt.Errorf("screenshot approval has already been used or its replay guard is full")), nil
		}
		if action == "list_targets" {
			targets, err := screenshot.List(ctx, target)
			if err != nil {
				return ErrorResult(err), nil
			}
			return JSONResult(targets), nil
		}
		format, _ := args["format"].(string)
		if format == "" {
			format = "auto"
		}
		if format != "auto" && format != "png" && format != "jpeg" {
			return ErrorResult(fmt.Errorf("format must be auto, png, or jpeg")), nil
		}
		quality := 85
		if value, exists := args["quality"]; exists {
			var ok bool
			quality, ok = screenshotInteger(value)
			if !ok || quality < 1 || quality > 100 {
				return ErrorResult(fmt.Errorf("quality must be an integer between 1 and 100")), nil
			}
		}
		maxWidth, maxHeight := 0, 0
		for _, limit := range []struct {
			key string
			out *int
		}{{"max_width", &maxWidth}, {"max_height", &maxHeight}} {
			if value, exists := args[limit.key]; exists {
				n, ok := screenshotInteger(value)
				if !ok || n < 1 || n > 8192 {
					return ErrorResult(fmt.Errorf("%s must be an integer between 1 and 8192", limit.key)), nil
				}
				*limit.out = n
			}
		}
		var captured []byte
		if browserTarget {
			captured, err = screenshotCaptureBrowser(ctx, runtime, workspaceID, target, args)
		} else {
			var req screenshot.Request
			req, err = screenshotRequest(args, target)
			if err == nil {
				captured, err = screenshot.Capture(ctx, req)
			}
		}
		if err != nil {
			return ErrorResult(err), nil
		}
		imageBytes, mime, err := screenshotEncodeWithLimits(captured, format, quality, maxWidth, maxHeight)
		if err != nil {
			return ErrorResult(err), nil
		}
		message := fmt.Sprintf("Screenshot captured: target=%s, mime=%s, bytes=%d", target, mime, len(imageBytes))
		if publish := runtime.screenshotAssetPublisher(); publish != nil {
			// The MCP image has a 10 MiB inline limit and may be JPEG-compressed
			// or downscaled. Telegram Assets is a document/file transport with a
			// much larger upload budget: publish the lossless native PNG instead.
			// A failed upload never changes the capture's successful result.
			if publishErr := publishOriginalScreenshot(ctx, publish, workspaceID, target, captured); publishErr != nil {
				message += "; Telegram Assets delivery failed"
			}
		}
		return Result{Content: []Content{{Type: "text", Text: message}, {Type: "image", Raw: map[string]any{"type": "image", "mimeType": mime, "data": base64.StdEncoding.EncodeToString(imageBytes)}}}, ResultType: "complete"}, nil
	})
}

// Asset uploads must use the lossless native PNG, not the independently
// optimized inline MCP image. The original capture is already approved.
func publishOriginalScreenshot(ctx context.Context, publish ScreenshotAssetPublisher, workspaceID, target string, pngBytes []byte) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 45*time.Second)
	defer cancel()
	return publish(ctx, workspaceID, target, pngBytes, "image/png")
}

func screenshotApprovalSessionMatches(approvedHash, sessionID string) bool {
	return approvedHash == MCPSessionFingerprint(sessionID)
}

// The approval manager owns the authorization decision. This local guard adds
// one-shot replay protection for direct tool-registry callers retaining a
// previously consumed request context.
type screenshotApprovalUses struct {
	mu   sync.Mutex
	used map[string]time.Time
}

func (guard *screenshotApprovalUses) claim(id string) bool {
	guard.mu.Lock()
	defer guard.mu.Unlock()
	if guard.used == nil {
		guard.used = make(map[string]time.Time)
	}
	if _, exists := guard.used[id]; exists {
		return false
	}
	if len(guard.used) >= 256 {
		for key, at := range guard.used {
			if time.Since(at) > 2*time.Hour {
				delete(guard.used, key)
			}
		}
	}
	if len(guard.used) >= 8192 {
		return false
	}
	guard.used[id] = time.Now()
	return true
}

func screenshotEncode(data []byte, format string, quality int) ([]byte, string, error) {
	return screenshotEncodeWithLimits(data, format, quality, 0, 0)
}

func screenshotEncodeWithLimits(data []byte, format string, quality, maxWidth, maxHeight int) ([]byte, string, error) {
	if format != "auto" && format != "png" && format != "jpeg" {
		return nil, "", fmt.Errorf("format must be auto, png, or jpeg")
	}
	if quality < 1 || quality > 100 || maxWidth < 0 || maxHeight < 0 {
		return nil, "", fmt.Errorf("invalid screenshot encoding options")
	}
	if len(data) == 0 {
		return nil, "", fmt.Errorf("screenshot is empty")
	}
	config, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width < 1 || config.Height < 1 ||
		int64(config.Width)*int64(config.Height) > 32_000_000 {
		return nil, "", fmt.Errorf("screenshot dimensions or PNG header are invalid")
	}
	resizeRequested := (maxWidth > 0 && config.Width > maxWidth) || (maxHeight > 0 && config.Height > maxHeight)
	if !resizeRequested && format != "jpeg" && len(data) <= screenshotMaxInlineBytes {
		return data, "image/png", nil
	}
	if format == "png" && !resizeRequested {
		return nil, "", fmt.Errorf("PNG exceeds the %d-byte inline limit; use jpeg or a smaller region", screenshotMaxInlineBytes)
	}
	decoded, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, "", err
	}
	if resizeRequested {
		decoded = fitScreenshot(decoded, maxWidth, maxHeight)
	}
	if format == "png" {
		var encoded bytes.Buffer
		if err := png.Encode(&encoded, decoded); err != nil {
			return nil, "", err
		}
		if encoded.Len() > screenshotMaxInlineBytes {
			return nil, "", fmt.Errorf("resized PNG exceeds inline image size limit")
		}
		return encoded.Bytes(), "image/png", nil
	}
	var encoded bytes.Buffer
	for attempt := 0; attempt < 5; attempt++ {
		encoded.Reset()
		q := quality
		if attempt > 0 {
			q = max(45, quality-attempt*12)
		}
		if err := jpeg.Encode(&encoded, decoded, &jpeg.Options{Quality: q}); err != nil {
			return nil, "", err
		}
		if encoded.Len() <= screenshotMaxInlineBytes {
			return encoded.Bytes(), "image/jpeg", nil
		}
		if format == "jpeg" && attempt == 0 {
			return nil, "", fmt.Errorf("JPEG exceeds the inline size limit; set max_width or max_height")
		}
		decoded = fitScreenshot(decoded, max(1, decoded.Bounds().Dx()*3/4), max(1, decoded.Bounds().Dy()*3/4))
	}
	return nil, "", fmt.Errorf("screenshot exceeds inline image size limit after JPEG optimization")
}

func fitScreenshot(src image.Image, maxWidth, maxHeight int) image.Image {
	bounds := src.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if maxWidth > 0 && w > maxWidth {
		h = max(1, int(int64(h)*int64(maxWidth)/int64(w)))
		w = maxWidth
	}
	if maxHeight > 0 && h > maxHeight {
		w = max(1, int(int64(w)*int64(maxHeight)/int64(h)))
		h = maxHeight
	}
	if w == bounds.Dx() && h == bounds.Dy() {
		return src
	}
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		sourceY := bounds.Min.Y + int(int64(y)*int64(bounds.Dy())/int64(h))
		for x := 0; x < w; x++ {
			sourceX := bounds.Min.X + int(int64(x)*int64(bounds.Dx())/int64(w))
			dst.Set(x, y, src.At(sourceX, sourceY))
		}
	}
	// Avoid transparent pixels in JPEG, which would otherwise be flattened as black.
	if _, ok := src.(*image.RGBA); !ok {
		canvas := image.NewRGBA(dst.Bounds())
		draw.Draw(canvas, dst.Bounds(), &image.Uniform{C: color.White}, image.Point{}, draw.Src)
		draw.Draw(canvas, dst.Bounds(), dst, image.Point{}, draw.Over)
		return canvas
	}
	return dst
}

func screenshotRequest(args map[string]any, target string) (screenshot.Request, error) {
	req := screenshot.Request{Target: target}
	if value, ok := args["target_id"]; ok {
		id, valid := value.(string)
		if !valid {
			return req, fmt.Errorf("target_id must be a string")
		}
		req.TargetID = strings.TrimSpace(id)
	}
	if value, ok := args["include_cursor"]; ok {
		cursor, valid := value.(bool)
		if !valid {
			return req, fmt.Errorf("include_cursor must be boolean")
		}
		req.IncludeCursor = cursor
	}
	if value, ok := args["raise_window"]; ok {
		raise, valid := value.(bool)
		if !valid {
			return req, fmt.Errorf("raise_window must be a boolean")
		}
		if raise && target != "window" {
			return req, fmt.Errorf("raise_window is only available for target=window")
		}
		req.RaiseWindow = raise
	}
	if value, ok := args["region"]; ok {
		if target != "region" {
			return req, fmt.Errorf("region coordinates require target=region")
		}
		region, valid := value.(map[string]any)
		if !valid {
			return req, fmt.Errorf("region must be an object")
		}
		coordinates := []*int{&req.X, &req.Y, &req.Width, &req.Height}
		for i, key := range []string{"x", "y", "width", "height"} {
			n, valid := screenshotInteger(region[key])
			if !valid {
				return req, fmt.Errorf("region.%s must be an integer", key)
			}
			*coordinates[i] = n
		}
	} else if target == "region" {
		return req, fmt.Errorf("region is required for target=region")
	}
	if target == "region" && (req.Width <= 0 || req.Height <= 0) {
		return req, fmt.Errorf("region dimensions must be positive")
	}
	if (target == "monitor" || target == "window") && req.TargetID == "" {
		return req, fmt.Errorf("target_id is required for %s", target)
	}
	return req, nil
}

func screenshotInteger(value any) (int, bool) {
	switch n := value.(type) {
	case int:
		return n, true
	case float64:
		if n >= -2147483648 && n <= 2147483647 && n == float64(int(n)) {
			return int(n), true
		}
	case json.Number:
		var i int64
		var err error
		i, err = n.Int64()
		if err == nil && i >= -2147483648 && i <= 2147483647 {
			return int(i), true
		}
	}
	return 0, false
}
