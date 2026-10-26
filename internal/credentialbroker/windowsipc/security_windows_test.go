//go:build windows

package windowsipc

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWindowsPipeACLRequiresDistinctPrincipals(t *testing.T) {
	cfg := fixture()
	p, err := identities(cfg)
	if err != nil {
		t.Fatal(err)
	}
	sd, err := makeDescriptor(p, false)
	if err != nil || verifyDescriptor(sd, p, false) != nil {
		t.Fatalf("pipe descriptor rejected: %v", err)
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount != 3 {
		t.Fatal("expected worker deny and two restricted allows")
	}
	var deny *windows.ACCESS_ALLOWED_ACE
	if err := windows.GetAce(acl, 0, &deny); err != nil || deny.Header.AceType != windows.ACCESS_DENIED_ACE_TYPE ||
		!(*windows.SID)(unsafe.Pointer(&deny.SidStart)).Equals(p.worker) {
		t.Fatal("worker deny is missing or not first")
	}
	if clientRights&0x4 != 0 {
		t.Fatal("controller can create pipe instances")
	}
	bad := p
	bad.worker = p.controller
	if _, err := makeDescriptor(bad, false); !errors.Is(err, ErrDenied) {
		t.Fatalf("shared worker principal accepted: %v", err)
	}
	bad = p
	bad.broker = p.controller
	if _, err := makeDescriptor(bad, false); !errors.Is(err, ErrDenied) {
		t.Fatalf("shared broker principal accepted: %v", err)
	}
	if _, err := makeDescriptor(p, true); err != nil {
		t.Fatalf("journal descriptor rejected: %v", err)
	}
}

func TestWindowsPipeACLRejectsUnsafeDescriptors(t *testing.T) {
	p, err := identities(fixture())
	if err != nil {
		t.Fatal(err)
	}
	base := fmt.Sprintf("O:%sD:P", p.broker)
	deny := fmt.Sprintf("(D;;GA;;;%s)", p.worker)
	broker := fmt.Sprintf("(A;;GA;;;%s)", p.broker)
	controller := fmt.Sprintf("(A;;0x%08X;;;%s)", clientRights, p.controller)
	for label, sddl := range map[string]string{
		"missing worker deny": base + broker + controller,
		"worker allow":        base + fmt.Sprintf("(A;;GA;;;%s)", p.worker) + broker + controller,
		"everyone":            base + deny + broker + controller + "(A;;GA;;;WD)",
		"unprotected":         fmt.Sprintf("O:%sD:", p.broker) + deny + broker + controller,
		"wrong owner":         fmt.Sprintf("O:%sD:P", p.controller) + deny + broker + controller,
		"controller all":      base + deny + broker + fmt.Sprintf("(A;;GA;;;%s)", p.controller),
	} {
		t.Run(label, func(t *testing.T) {
			sd, err := windows.SecurityDescriptorFromString(sddl)
			if err != nil {
				t.Fatal(err)
			}
			if err := verifyDescriptor(sd, p, false); !errors.Is(err, ErrDenied) {
				t.Fatal("unsafe pipe ACL accepted")
			}
		})
	}
}

func TestWindowsFileACLMappingRejectsUnsafeDescriptors(t *testing.T) {
	p, err := identities(fixture())
	if err != nil {
		t.Fatal(err)
	}
	base := fmt.Sprintf("O:%sD:P", p.broker)
	deny := fmt.Sprintf("(D;;0x%08X;;;%s)", fileAllAccessRights, p.worker)
	broker := fmt.Sprintf("(A;;0x%08X;;;%s)", fileAllAccessRights, p.broker)
	reader := fmt.Sprintf("(A;;0x%08X;;;%s)", keyReaderRights, p.controller)
	for _, tc := range []struct {
		name   string
		verify func(*windows.SECURITY_DESCRIPTOR, principals) error
		reader string
	}{
		{"key", verifyKeyFileDescriptor, reader},
		{"journal", verifyJournalFileDescriptor, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			valid := base + deny + broker + tc.reader
			for label, spec := range map[string]string{
				"valid":            valid,
				"wrong owner":      fmt.Sprintf("O:%sD:P", p.controller) + deny + broker + tc.reader,
				"missing deny":     base + broker + tc.reader,
				"worker allow":     base + fmt.Sprintf("(A;;0x%08X;;;%s)", fileAllAccessRights, p.worker) + broker + tc.reader,
				"generic all":      fmt.Sprintf("O:%sD:P(D;;GA;;;%s)(A;;GA;;;%s)", p.broker, p.worker, p.broker) + tc.reader,
				"everyone allowed": valid + "(A;;GA;;;WD)",
				"unprotected":      fmt.Sprintf("O:%sD:", p.broker) + deny + broker + tc.reader,
			} {
				t.Run(label, func(t *testing.T) {
					sd, err := windows.SecurityDescriptorFromString(spec)
					if err != nil {
						t.Fatal(err)
					}
					err = tc.verify(sd, p)
					if label == "valid" {
						if err != nil {
							t.Fatalf("correct mapped file ACL rejected: %v", err)
						}
					} else if !errors.Is(err, ErrDenied) {
						t.Fatalf("unsafe mapped file ACL accepted: %v", err)
					}
				})
			}
		})
	}
}

func TestWindowsBrokerOnlyAndUnsupportedJournalFailClosed(t *testing.T) {
	cfg := fixture()
	if _, err := NewServer(cfg); !errors.Is(err, ErrDenied) {
		t.Fatalf("server started under non-broker principal: %v", err)
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	cfg.BrokerSID = user.User.Sid.String()
	if cfg.BrokerSID == cfg.ControllerSID {
		cfg.ControllerSID = "S-1-5-19"
	}
	cfg.JournalDir = t.TempDir()
	if _, err := NewServer(cfg); !errors.Is(err, ErrDenied) {
		t.Fatalf("unprovisioned journal was accepted: %v", err)
	}
	cfg.WorkerSID = cfg.BrokerSID
	if _, err := NewServer(cfg); !errors.Is(err, ErrDenied) {
		t.Fatalf("same worker/broker SID was accepted: %v", err)
	}
}

func TestWindowsReplayMarkerPersistsAcrossJournalReopen(t *testing.T) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	cfg := fixture()
	cfg.BrokerSID = user.User.Sid.String()
	cfg.ControllerSID = "S-1-5-19"
	cfg.WorkerSID = "S-1-5-20"
	if cfg.BrokerSID == cfg.ControllerSID || cfg.BrokerSID == cfg.WorkerSID {
		t.Skip("test principal overlaps built-in service SIDs")
	}
	cfg.JournalDir = t.TempDir()
	p, err := identities(cfg)
	if err != nil {
		t.Fatal(err)
	}
	sd, err := makeDescriptor(p, true)
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(cfg.JournalDir, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, p.broker, nil, dacl, nil); err != nil {
		t.Fatalf("isolated Windows replay journal ACL cannot be provisioned: %v", err)
	}
	j, err := newJournal(cfg, p)
	if err != nil {
		t.Fatalf("new pre-provisioned journal rejected: %v", err)
	}
	req, _ := NewRequest(cfg, "scope.inspect")
	if err := j.consume(req); err != nil {
		t.Fatalf("cannot store durable nonce: %v", err)
	}
	reopened, err := newJournal(cfg, p)
	if err != nil {
		t.Fatal(err)
	}
	if err := reopened.consume(req); !errors.Is(err, ErrDenied) {
		t.Fatalf("replay after reopen accepted: %v", err)
	}
	newReq, _ := NewRequest(cfg, "scope.inspect")
	if bytes.Equal([]byte(newReq.Nonce), []byte(req.Nonce)) {
		t.Fatal("nonce reused")
	}
	if err := reopened.consume(newReq); err != nil {
		t.Fatalf("new nonce rejected: %v", err)
	}
	concurrentReq, err := NewRequest(cfg, InspectOperation)
	if err != nil {
		t.Fatal(err)
	}
	const contenders = 8
	results := make(chan error, contenders)
	for i := 0; i < contenders; i++ {
		go func() { results <- reopened.consume(concurrentReq) }()
	}
	accepted := 0
	for i := 0; i < contenders; i++ {
		err := <-results
		if err == nil {
			accepted++
		} else if !errors.Is(err, ErrDenied) {
			t.Fatalf("unexpected replay journal error: %v", err)
		}
	}
	if accepted != 1 {
		t.Fatalf("concurrent replay accepted %d requests; want exactly one", accepted)
	}
}
