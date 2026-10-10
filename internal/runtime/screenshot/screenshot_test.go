package screenshot

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestWindowsWindowCaptureNeverCopiesOccludingScreenPixels(t *testing.T) {
	for _, raise := range []bool{false, true} {
		script, err := windowsCaptureScript(Request{Target: "window", TargetID: "123", RaiseWindow: raise})
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(script, "PrintWindow") || strings.Contains(script, "CopyFromScreen") {
			t.Fatalf("window script must use window-only capture: raise=%t", raise)
		}
		if strings.Contains(script, "SetForegroundWindow($h);") != raise {
			t.Fatalf("window activation flag ignored: raise=%t", raise)
		}
	}
	script, err := windowsCaptureScript(Request{Target: "screen"})
	if err != nil || !strings.Contains(script, "CopyFromScreen") {
		t.Fatal("screen capture should use visible pixels")
	}
}

func TestScreenshotResourceLimitsAndX11Geometry(t *testing.T) {
	if err := validate(Request{Target: "region", Width: 9000, Height: 9000}); err == nil {
		t.Fatal("large region accepted despite pixel cap")
	}
	for _, geometry := range []string{"1920x1080-1920+0", "1024x768+0-768", "800x600+0+0"} {
		if !x11GeometryPattern.MatchString(geometry) {
			t.Errorf("X11 monitor geometry %s not recognized", geometry)
		}
	}
	if x11GeometryPattern.MatchString("1920x1080; rm -rf ./") {
		t.Fatal("unsafe X11 monitor geometry accepted")
	}
}

func TestScreenshotBackendErrorLogIsBounded(t *testing.T) {
	var log boundedBackendLog
	input := strings.Repeat("e", 5000)
	n, err := log.Write([]byte(input))
	if err != nil || n != len(input) || len(log.String()) > 1024 {
		t.Fatalf("stderr writer size=%d consumed=%d err=%v", len(log.String()), n, err)
	}
}

func TestScreenshotTargetWireNames(t *testing.T) {
	encoded, err := json.Marshal(Target{ID: "1", Name: "Display", Kind: "monitor"})
	if err != nil {
		t.Fatal(err)
	}
	if string(encoded) != `{"id":"1","name":"Display","kind":"monitor"}` {
		t.Fatalf("unexpected target JSON: %s", encoded)
	}
}

func TestDecodeWindowsTargetList(t *testing.T) {
	rows, err := decodeTargets([]byte(`{"id":"10","name":"Editor"}`), "window")
	if err != nil || len(rows) != 1 || rows[0].ID != "10" || rows[0].Kind != "window" {
		t.Fatalf("decoded targets=%#v error=%v", rows, err)
	}
}

func TestValidate(t *testing.T) {
	cases := []struct {
		r     Request
		valid bool
	}{{Request{Target: "screen"}, true}, {Request{Target: "region", Width: 5, Height: 7}, true}, {Request{Target: "region", Width: 0, Height: 1}, false}, {Request{Target: "region", X: 32760, Width: 20, Height: 1}, false}, {Request{Target: "screen", Width: 1}, false}, {Request{Target: "window"}, false}}
	for _, c := range cases {
		if (validate(c.r) == nil) != c.valid {
			t.Errorf("unexpected validation: %+v", c.r)
		}
	}
}
