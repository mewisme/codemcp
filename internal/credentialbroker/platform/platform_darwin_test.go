//go:build darwin

package platform

import (
	"errors"
	"os"
	"os/user"
	"testing"
)

func TestDarwinUnprovisioned(t *testing.T) {
	r, err := Inspect(Config{Principals: Principals{Broker: "__missing_broker_user__", Controller: "__missing_controller_user__", Worker: "__missing_worker_user__"}})
	if !errors.Is(err, ErrUnprovisioned) || r.WorkerReady {
		t.Fatalf("%+v: %v", r, err)
	}
}
func TestDarwinRejectsAbsentLaunchdJob(t *testing.T) {
	cfg := Config{Principals: Principals{Broker: "broker", Controller: "controller", Worker: "worker"}, ServiceDefinition: "/Library/LaunchDaemons/example.plist", HelperPath: "/usr/local/libexec/helper", Endpoint: "/var/run/helper.sock"}
	p := darwinProbe{
		lookup: func(name string) (*user.User, error) {
			return &user.User{Uid: map[string]string{"broker": "501", "controller": "502", "worker": "503"}[name]}, nil
		},
		lstat: func(string) (os.FileInfo, error) { return nil, os.ErrNotExist },
		readFile: func(string) ([]byte, error) {
			t.Fatal("must reject absent provisioning before plist read")
			return nil, nil
		},
		launchctl:  func(string) ([]byte, error) { t.Fatal("must not query unverified job"); return nil, nil },
		processUID: func(int) (uint32, error) { t.Fatal("must not query process"); return 0, nil },
	}
	r, err := inspectDarwin(cfg, p)
	if !errors.Is(err, ErrUnprovisioned) || !r.PrincipalsVerified || r.ServiceVerified {
		t.Fatalf("%+v: %v", r, err)
	}
}
func TestLaunchdPlistMetadata(t *testing.T) {
	fields, err := plistProperties([]byte(`<?xml version="1.0"?><plist><dict><key>Label</key><string>local.broker</string><key>UserName</key><string>broker</string></dict></plist>`))
	if err != nil || fields["Label"] != "local.broker" || fields["UserName"] != "broker" {
		t.Fatalf("%v: %v", fields, err)
	}
}

func TestLaunchdPlistRefusesDuplicateAndAmbiguousKeys(t *testing.T) {
	for _, content := range []string{
		`<plist><dict><key>Label</key><string>org.example</string><key>Label</key><string>org.attacker</string></dict></plist>`,
		`<plist><dict><key>Label</key></dict></plist>`,
		`<plist><dict><string>org.attacker</string><key>Label</key></dict></plist>`,
		`<plist><dict><key></key><string>value</string></dict></plist>`,
	} {
		if _, err := plistProperties([]byte(content)); err == nil {
			t.Fatalf("ambiguous launchd policy accepted: %q", content)
		}
	}
}

func TestLaunchdPlistRequiresSinglePinnedExecutableArgument(t *testing.T) {
	for _, tc := range []struct {
		plist string
		valid bool
	}{
		{`<plist><dict><key>ProgramArguments</key><array><string>/usr/local/libexec/codemcp</string></array></dict></plist>`, true},
		{`<plist><dict><key>ProgramArguments</key><array><string>/usr/local/libexec/codemcp</string><string>--unsafe</string></array></dict></plist>`, false},
		{`<plist><dict><key>ProgramArguments</key><array><string>/usr/local/libexec/codemcp</string><integer>0</integer></array></dict></plist>`, false},
		{`<plist><dict><key>ProgramArguments</key><dict><key>0</key><string>/usr/local/libexec/codemcp</string></dict></dict></plist>`, false},
	} {
		fields, err := plistProperties([]byte(tc.plist))
		if tc.valid != (err == nil && fields["ProgramArguments"] == "/usr/local/libexec/codemcp") {
			t.Fatalf("launchd argument policy mismatch: valid=%v err=%v values=%v", tc.valid, err, fields)
		}
	}
}
