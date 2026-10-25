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
