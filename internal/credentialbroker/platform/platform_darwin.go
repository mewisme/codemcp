//go:build darwin

package platform

import (
	"encoding/xml"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

type darwinProbe struct {
	lookup     func(string) (*user.User, error)
	lstat      func(string) (os.FileInfo, error)
	readFile   func(string) ([]byte, error)
	launchctl  func(string) ([]byte, error)
	processUID func(int) (uint32, error)
}

var nativeDarwinProbe = darwinProbe{
	lookup: user.Lookup, lstat: os.Lstat, readFile: os.ReadFile,
	launchctl: func(label string) ([]byte, error) {
		return exec.Command("/bin/launchctl", "print", "system/"+label).Output()
	},
	processUID: func(pid int) (uint32, error) {
		output, err := exec.Command("/bin/ps", "-o", "uid=", "-p", strconv.Itoa(pid)).Output()
		if err != nil {
			return 0, err
		}
		value, err := strconv.ParseUint(strings.TrimSpace(string(output)), 10, 32)
		return uint32(value), err
	},
}

type launchdPlist struct {
	Dict launchdDict `xml:"dict"`
}
type launchdDict struct {
	Items []launchdItem `xml:",any"`
}
type launchdItem struct {
	XMLName  xml.Name
	Value    string        `xml:",chardata"`
	Children []launchdItem `xml:",any"`
}

func plistProperties(data []byte) (map[string]string, error) {
	var p launchdPlist
	if err := xml.Unmarshal(data, &p); err != nil {
		return nil, err
	}
	values := map[string]string{}
	seen := map[string]bool{}
	for i := 0; i < len(p.Dict.Items); i += 2 {
		if i+1 >= len(p.Dict.Items) || p.Dict.Items[i].XMLName.Local != "key" {
			return nil, ErrUnprovisioned
		}
		key := strings.TrimSpace(p.Dict.Items[i].Value)
		if key == "" || seen[key] {
			return nil, ErrUnprovisioned
		}
		seen[key] = true
		if p.Dict.Items[i+1].XMLName.Local == "string" {
			values[key] = strings.TrimSpace(p.Dict.Items[i+1].Value)
		} else if key == "ProgramArguments" && p.Dict.Items[i+1].XMLName.Local == "array" &&
			len(p.Dict.Items[i+1].Children) == 1 &&
			p.Dict.Items[i+1].Children[0].XMLName.Local == "string" &&
			len(p.Dict.Items[i+1].Children[0].Children) == 0 {
			values[key] = strings.TrimSpace(p.Dict.Items[i+1].Children[0].Value)
		} else if key == "ProgramArguments" {
			return nil, ErrUnprovisioned
		}
	}
	return values, nil
}

var launchdPID = regexp.MustCompile(`(?m)^\s*pid = ([0-9]+)\s*$`)

func inspect(cfg Config) (Report, error) { return inspectDarwin(cfg, nativeDarwinProbe) }
func inspectDarwin(cfg Config, probe darwinProbe) (Report, error) {
	report := Report{Platform: runtime.GOOS}
	if err := cfg.Principals.validate(); err != nil {
		return report, err
	}
	ids := map[uint32]bool{}
	brokerUID := uint32(0)
	for i, name := range []string{cfg.Principals.Broker, cfg.Principals.Controller, cfg.Principals.Worker} {
		account, err := probe.lookup(name)
		if err != nil {
			return report, fmt.Errorf("%w: account %q: %v", ErrUnprovisioned, name, err)
		}
		uid, err := strconv.ParseUint(account.Uid, 10, 32)
		if err != nil || uid == 0 || ids[uint32(uid)] {
			return report, ErrInvalid
		}
		ids[uint32(uid)] = true
		if i == 0 {
			brokerUID = uint32(uid)
		}
	}
	report.PrincipalsVerified = true
	if cfg.ServiceDefinition == "" || cfg.HelperPath == "" || cfg.Endpoint == "" {
		return report, ErrUnprovisioned
	}
	for _, path := range []string{cfg.ServiceDefinition, cfg.HelperPath, cfg.Endpoint} {
		if !filepath.IsAbs(path) {
			return report, ErrInvalid
		}
	}
	if filepath.Dir(filepath.Clean(cfg.ServiceDefinition)) != "/Library/LaunchDaemons" {
		return report, ErrInvalid
	}
	for _, path := range []string{cfg.ServiceDefinition, cfg.HelperPath} {
		info, err := probe.lstat(path)
		if err != nil {
			return report, fmt.Errorf("%w: %s: %v", ErrUnprovisioned, path, err)
		}
		owner, ok := info.Sys().(*syscall.Stat_t)
		if !ok || owner.Uid != 0 || !info.Mode().IsRegular() || info.Mode().Perm()&0022 != 0 {
			return report, ErrUnprovisioned
		}
		if path == cfg.HelperPath && info.Mode().Perm()&0100 == 0 {
			return report, ErrUnprovisioned
		}
	}
	data, err := probe.readFile(cfg.ServiceDefinition)
	if err != nil {
		return report, fmt.Errorf("%w: launchd plist: %v", ErrUnprovisioned, err)
	}
	fields, err := plistProperties(data)
	if err != nil {
		return report, fmt.Errorf("%w: launchd plist: %v", ErrUnprovisioned, err)
	}
	label := fields["Label"]
	if label == "" || strings.ContainsAny(label, "/\\ \t\r\n") || fields["UserName"] != cfg.Principals.Broker {
		return report, ErrUnprovisioned
	}
	// A matching executable string elsewhere in a plist (e.g. a log path)
	// does not establish execution. Either a Program or a single-element
	// ProgramArguments must pin exactly the expected executable, without
	// unreviewed argv flags or environment-dependent shell wrappers.
	if (fields["Program"] == "" && fields["ProgramArguments"] == "") ||
		(fields["Program"] != "" && fields["Program"] != cfg.HelperPath) ||
		(fields["ProgramArguments"] != "" && fields["ProgramArguments"] != cfg.HelperPath) {
		return report, ErrUnprovisioned
	}
	state, err := probe.launchctl(label)
	if err != nil {
		return report, fmt.Errorf("%w: launchd job unavailable: %v", ErrUnprovisioned, err)
	}
	match := launchdPID.FindSubmatch(state)
	if len(match) != 2 {
		return report, ErrUnprovisioned
	}
	pid, err := strconv.Atoi(string(match[1]))
	if err != nil || pid <= 1 {
		return report, ErrUnprovisioned
	}
	uid, err := probe.processUID(pid)
	if err != nil || uid != brokerUID {
		return report, ErrUnprovisioned
	}
	report.ServiceVerified = true
	return report, ErrUnprovisioned
}
