//go:build windows

package credentialbroker

import (
	"context"
	"errors"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWindowsBrokerRejectsMissingAndSharedSIDs(t *testing.T) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	currentSID := user.User.Sid.String()

	for _, cfg := range []Config{
		{PipeName: `\\.\pipe\codemcp-broker`},
		{PipeName: `\\.\pipe\codemcp-broker`, BrokerSID: currentSID, ControllerSID: currentSID},
		{PipeName: `\\.\pipe\codemcp-broker`, BrokerSID: "not-a-sid", ControllerSID: currentSID},
	} {
		if _, err := QueryStatus(context.Background(), cfg); !errors.Is(err, ErrIdentity) {
			t.Fatalf("query with invalid identity: got %v, want ErrIdentity", err)
		}
		if err := ServeStatus(context.Background(), cfg); !errors.Is(err, ErrIdentity) {
			t.Fatalf("serve with invalid identity: got %v, want ErrIdentity", err)
		}
	}
}

func TestWindowsBrokerRejectsWrongProcessRole(t *testing.T) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	currentSID := user.User.Sid.String()
	otherSID := "S-1-0-0"
	cfg := Config{
		PipeName:      `\\.\pipe\codemcp-broker`,
		BrokerSID:     currentSID,
		ControllerSID: otherSID,
	}
	if _, err := QueryStatus(context.Background(), cfg); !errors.Is(err, ErrIdentity) {
		t.Fatalf("query from broker identity: got %v, want ErrIdentity", err)
	}
	cfg.BrokerSID, cfg.ControllerSID = otherSID, currentSID
	if err := ServeStatus(context.Background(), cfg); !errors.Is(err, ErrIdentity) {
		t.Fatalf("serve from controller identity: got %v, want ErrIdentity", err)
	}
}

func TestWindowsBrokerRejectsRemoteAndAmbiguousPipePaths(t *testing.T) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{
		BrokerSID:     user.User.Sid.String(),
		ControllerSID: "S-1-0-0",
	}
	for _, name := range []string{
		"",
		`\\server\pipe\codemcp-broker`,
		`\\.\pipe\..`,
		`\\.\pipe\folder\codemcp-broker`,
		`\\.\pipe\name.with.dots`,
	} {
		cfg.PipeName = name
		if err := ServeStatus(context.Background(), cfg); !errors.Is(err, ErrProtocol) {
			t.Errorf("serve with pipe path %q: got %v, want ErrProtocol", name, err)
		}
	}
}

func TestWindowsBrokerNamedPipeDescriptorIsRestricted(t *testing.T) {
	broker, err := windows.StringToSid("S-1-5-18")
	if err != nil {
		t.Fatal(err)
	}
	controller, err := windows.StringToSid("S-1-5-21-10-20-30-40")
	if err != nil {
		t.Fatal(err)
	}
	identity := pipeIdentity{broker: broker, controller: controller}
	if _, err := brokerPipeSecurityDescriptor(pipeIdentity{broker: broker, controller: broker}); !errors.Is(err, ErrIdentity) {
		t.Fatalf("broker and controller sharing a SID was permitted: %v", err)
	}
	sd, err := brokerPipeSecurityDescriptor(identity)
	if err != nil {
		t.Fatal(err)
	}
	owner, _, err := sd.Owner()
	if err != nil || !owner.Equals(broker) {
		t.Fatalf("named pipe has an incorrect owner: %v", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil || dacl.AceCount != 2 {
		t.Fatalf("unexpected named pipe DACL: %v", err)
	}
	for i, entry := range []struct {
		sid    *windows.SID
		rights windows.ACCESS_MASK
	}{
		{sid: broker, rights: windows.GENERIC_ALL},
		{sid: controller, rights: windows.ACCESS_MASK(pipeClientRights)},
	} {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, uint32(i), &ace); err != nil {
			t.Fatal(err)
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE ||
			ace.Mask != entry.rights ||
			!(*windows.SID)(unsafe.Pointer(&ace.SidStart)).Equals(entry.sid) {
			t.Fatalf("pipe ACE %d grants unexpected access", i)
		}
	}
	if pipeClientRights&0x4 != 0 {
		t.Fatal("pipe client may create server instances")
	}
}

func TestWindowsBrokerRejectsInvalidImpersonation(t *testing.T) {
	sid, err := windows.StringToSid("S-1-5-18")
	if err != nil {
		t.Fatal(err)
	}
	if err := verifyImpersonatedPipeClient(0, nil); !errors.Is(err, ErrIdentity) {
		t.Fatalf("missing expected client identity was accepted: %v", err)
	}
	if err := verifyImpersonatedPipeClient(0, sid); !errors.Is(err, ErrIdentity) {
		t.Fatalf("invalid named pipe client was impersonated: %v", err)
	}
	if err := verifyPipeProcess(0, nil, true); !errors.Is(err, ErrIdentity) {
		t.Fatalf("nil server identity was accepted: %v", err)
	}
}

func TestWindowsBrokerCancelledOverlappedOperationDoesNotBegin(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	called := false
	_, err := pipeOverlapped(ctx, 0, time.Time{}, func(*windows.Overlapped, *uint32) error {
		called = true
		return nil
	})
	if !errors.Is(err, context.Canceled) || called {
		t.Fatalf("cancelled pipe I/O began: err=%v called=%v", err, called)
	}
}
