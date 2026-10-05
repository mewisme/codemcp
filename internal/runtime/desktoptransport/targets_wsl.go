package desktoptransport

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os/exec"
	"runtime"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// WSLCommandRunner receives exact argv, never a shell command.
type WSLCommandRunner func(context.Context, string, ...string) ([]byte, error)

type WSLDistribution struct {
	Name string     `json:"distribution"`
	Kind TargetKind `json:"kind"`
}
type WSLProbeResult struct {
	Distribution string         `json:"distribution"`
	State        TargetState    `json:"state"`
	Target       *RuntimeTarget `json:"target,omitempty"`
	Diagnostic   string         `json:"diagnostic,omitempty"`
}

type boundedProbeOutput struct{ bytes.Buffer }

func (output *boundedProbeOutput) Write(data []byte) (int, error) {
	if output.Len()+len(data) > 64*1024 {
		return 0, errors.New("WSL probe output exceeded limit")
	}
	return output.Buffer.Write(data)
}

func defaultWSLRunner(ctx context.Context, program string, args ...string) ([]byte, error) {
	if runtime.GOOS != "windows" {
		return nil, errors.New("WSL discovery requires a Windows host")
	}
	if program != "wsl.exe" {
		return nil, errors.New("WSL discovery requires wsl.exe")
	}
	// #nosec G204 -- the executable is fixed and user-derived values are passed as argv, never through a shell.
	command := exec.CommandContext(ctx, program, args...)
	var output boundedProbeOutput
	command.Stdout = &output
	command.Stderr = io.Discard
	command.WaitDelay = time.Second
	err := command.Run()
	return output.Bytes(), err
}

func decodeWSLNames(data []byte) (string, error) {
	if len(data) > 64*1024 {
		return "", errors.New("WSL discovery exceeded limit")
	}
	// wsl.exe redirected output is UTF-16LE; also accept UTF-8 runners.
	if bytes.HasPrefix(data, []byte{0xff, 0xfe}) || bytes.Contains(data, []byte{0}) {
		data = bytes.TrimPrefix(data, []byte{0xff, 0xfe})
		if len(data)%2 != 0 {
			return "", errors.New("invalid WSL output encoding")
		}
		units := make([]uint16, len(data)/2)
		for i := range units {
			units[i] = binary.LittleEndian.Uint16(data[i*2:])
		}
		return string(utf16.Decode(units)), nil
	}
	if !utf8.Valid(data) {
		return "", errors.New("invalid WSL output encoding")
	}
	return strings.TrimPrefix(string(data), "\ufeff"), nil
}

func validWSLDistribution(name string) bool {
	if name == "" || name != strings.TrimSpace(name) || len(name) > 256 || strings.HasPrefix(name, "-") || !utf8.ValidString(name) {
		return false
	}
	for _, r := range name {
		if unicode.IsControl(r) || r == '\ufffd' {
			return false
		}
	}
	return true
}

func DiscoverWSLDistributions(ctx context.Context, runner WSLCommandRunner) ([]WSLDistribution, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if runner == nil {
		runner = defaultWSLRunner
	}
	bounded, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	data, err := runner(bounded, "wsl.exe", "--list", "--quiet")
	if err != nil {
		if bounded.Err() != nil {
			return nil, bounded.Err()
		}
		return nil, errors.New("WSL distribution discovery unavailable")
	}
	names, err := decodeWSLNames(data)
	if err != nil {
		return nil, err
	}
	values := []WSLDistribution{}
	seen := map[string]bool{}
	for _, line := range strings.Split(names, "\n") {
		name := strings.TrimSpace(line)
		if name == "" {
			continue
		}
		if !validWSLDistribution(name) {
			return nil, errors.New("invalid WSL distribution")
		}
		if !seen[name] {
			values = append(values, WSLDistribution{Name: name, Kind: TargetWSL})
			seen[name] = true
		}
		if len(values) > 128 {
			return nil, errors.New("too many WSL distributions")
		}
	}
	sort.Slice(values, func(i, j int) bool { return values[i].Name < values[j].Name })
	return values, nil
}

// ProbeWSLTarget may start the selected distribution, but does not start CodeMCP.
// Binary may be an explicit distribution-local absolute path when cm is not on WSL's PATH.
func ProbeWSLTarget(ctx context.Context, distribution, binaryPath string, runner WSLCommandRunner) (WSLProbeResult, error) {
	result := WSLProbeResult{Distribution: distribution, State: TargetUnavailable}
	if !validWSLDistribution(distribution) {
		return result, errors.New("invalid WSL distribution")
	}
	if binaryPath == "" {
		binaryPath = "cm"
	}
	if strings.HasPrefix(binaryPath, "-") || len(binaryPath) > 4096 || strings.ContainsAny(binaryPath, "\x00\r\n") {
		return result, errors.New("invalid WSL runtime binary")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if runner == nil {
		runner = defaultWSLRunner
	}
	bounded, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	data, err := runner(bounded, "wsl.exe", "--distribution", distribution, "--exec", binaryPath, "_desktop", "inspect")
	if err != nil {
		if bounded.Err() != nil {
			return result, bounded.Err()
		}
		result.Diagnostic = "runtime_binary_or_distribution_unavailable"
		return result, nil
	}
	if len(data) > 64*1024 {
		return result, errors.New("WSL target probe exceeded limit")
	}
	target, err := decodeStrictJSON[RuntimeTarget](data)
	if err != nil {
		result.State = TargetIncompatible
		result.Diagnostic = "runtime_probe_incompatible"
		return result, nil
	}
	expected, err := TargetIDForLocation(TargetWSL, "linux", distribution, target.ConfigRoot)
	if err != nil || target.ID != expected || target.Kind != TargetWSL || target.Platform != "linux" || target.Distribution != distribution || target.ConfigRootID != string(expected) {
		return result, errors.New("WSL target identity does not match selected distribution")
	}
	result.State = target.State
	result.Target = &target
	return result, nil
}
