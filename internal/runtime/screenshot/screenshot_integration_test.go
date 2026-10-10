package screenshot

import (
	"bytes"
	"context"
	"errors"
	"image/png"
	"os"
	"testing"
	"time"
)

// Live screenshot testing is intentionally opt-in because it accesses desktop
// pixels. The test never writes, prints, uploads, or retains any screenshot.
// Run only when the owner of the desktop has authorized this exact test.
//
// CM_SCREENSHOT_LIVE_TEST=1 go test ./internal/runtime/screenshot -run TestLive
func TestLiveScreenshotMetadataOnly(t *testing.T) {
	if os.Getenv("CM_SCREENSHOT_LIVE_TEST") != "1" {
		t.Skip("live desktop capture requires explicit CM_SCREENSHOT_LIVE_TEST=1 opt-in")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if !available() {
		t.Skip("desktop screenshot backend unavailable")
	}
	screens, err := List(ctx, "screen")
	if err != nil || len(screens) != 1 {
		t.Fatalf("screen discovery: count=%d err=%v", len(screens), err)
	}
	pngBytes, err := Capture(ctx, Request{Target: "screen"})
	if err != nil {
		t.Fatalf("screen metadata capture failed: %v", err)
	}
	config, err := png.DecodeConfig(bytes.NewReader(pngBytes))
	if err != nil || config.Width <= 0 || config.Height <= 0 ||
		int64(config.Width)*int64(config.Height) > maxCapturePixels {
		t.Fatalf("invalid screen PNG metadata: err=%v", err)
	}
	// Do not print the screen dimensions or a fingerprint: both can be sensitive
	// environment information and are not necessary for acceptance.
	t.Log("screen backend returned a valid, bounded PNG without exposing pixels")
}

func TestLiveWindowScreenshotMetadataOnly(t *testing.T) {
	if os.Getenv("CM_SCREENSHOT_LIVE_TEST") != "1" {
		t.Skip("live window capture requires explicit screen capture opt-in")
	}
	id := os.Getenv("CM_SCREENSHOT_TEST_WINDOW")
	if id == "" {
		t.Skip("set CM_SCREENSHOT_TEST_WINDOW only after selecting a non-sensitive owned test window")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	capture, err := Capture(ctx, Request{Target: "window", TargetID: id})
	if errors.Is(err, ErrUnsupported) {
		t.Skip("window capture unsupported on current compositor")
	}
	if err != nil {
		t.Fatalf("window metadata capture failed: %v", err)
	}
	config, err := png.DecodeConfig(bytes.NewReader(capture))
	if err != nil || config.Width < 1 || config.Height < 1 {
		t.Fatalf("window did not return valid PNG metadata: %v", err)
	}
	t.Log("selected non-sensitive test window returned bounded PNG without logging pixels")
}
