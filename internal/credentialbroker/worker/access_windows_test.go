//go:build windows

package worker

import (
	"context"
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsKernelAccessIncludesGroupsDenialsAndOwnership(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	var token windows.Token
	if err := windows.DuplicateTokenEx(windows.GetCurrentProcessToken(), windows.TOKEN_QUERY, nil,
		windows.SecurityIdentification, windows.TokenImpersonation, &token); err != nil {
		t.Fatal(err)
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	const owner = "O:S-1-5-21-10-20-30-1009G:SY"
	currentOwner := "O:" + user.User.Sid.String() + "G:SY"
	for _, tc := range []struct {
		name, sddl string
		want, deny windows.ACCESS_MASK
	}{
		{"empty DACL", owner + "D:P", 0, windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE | windows.WRITE_DAC},
		{"group allow", owner + "D:P(A;;0x21;;;WD)", windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE, workerAddFile},
		{"explicit deny wins", owner + "D:P(D;;0x2;;;WD)(A;;0x23;;;WD)", windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE, workerAddFile},
		{"generic mapping", owner + "D:P(A;;GR;;;WD)", windows.FILE_LIST_DIRECTORY | windows.FILE_READ_EA | windows.FILE_READ_ATTRIBUTES, workerAddFile},
		{"owner implicit ACL authority", currentOwner + "D:P", windows.READ_CONTROL | windows.WRITE_DAC, workerAddFile},
		{"owner rights restricted", currentOwner + "D:P(A;;RC;;;OW)", windows.READ_CONTROL, windows.WRITE_DAC | workerAddFile},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sd, err := windows.SecurityDescriptorFromString(tc.sddl)
			if err != nil {
				t.Fatal(err)
			}
			mask, err := windowsFileAccess(token, sd)
			if err != nil || mask&tc.want != tc.want || mask&tc.deny != 0 {
				t.Fatalf("kernel access: mask=%x want=%x deny=%x error=%v", mask, tc.want, tc.deny, err)
			}
		})
	}
	if _, err := windowsFileAccess(0, nil); !errors.Is(err, ErrAccess) {
		t.Fatalf("missing kernel evidence: %v", err)
	}
}

func TestWindowsProtectedPathDenialIncludesMetadataAndDeletion(t *testing.T) {
	for _, right := range []windows.ACCESS_MASK{
		workerAddFile, workerAddSubdirectory, windows.FILE_WRITE_EA, windows.FILE_WRITE_ATTRIBUTES,
		workerFileDeleteChild, windows.DELETE, windows.WRITE_DAC, windows.WRITE_OWNER,
	} {
		if windowsDeniedAccess("protected", right).DeniedWrite {
			t.Fatalf("write authority omitted from denial: %x", right)
		}
	}
	for _, right := range []windows.ACCESS_MASK{windows.FILE_LIST_DIRECTORY, windows.FILE_READ_EA, windows.FILE_READ_ATTRIBUTES} {
		if windowsDeniedAccess("protected", right).DeniedRead {
			t.Fatalf("read authority omitted from denial: %x", right)
		}
	}
	if windowsDeniedAccess("protected", windows.FILE_TRAVERSE).DeniedTraverse {
		t.Fatal("traversal authority omitted from denial")
	}
}

func TestWindowsPositiveAccessCannotIgnoreMandatoryIntegrity(t *testing.T) {
	for _, tc := range []struct {
		label     string
		integrity uint32
		safe      bool
	}{
		{"", 8192, true}, {"", 4096, false},
		{"S:(ML;;NW;;;LW)", 4096, true}, {"S:(ML;;NW;;;ME)", 4096, false},
		{"S:(ML;;NW;;;HI)", 8192, false}, {"S:(ML;;NRNX;;;HI)", 8192, false},
	} {
		sd, err := windows.SecurityDescriptorFromString("O:SYG:SYD:P(A;;FA;;;WD)" + tc.label)
		if err != nil {
			t.Fatal(err)
		}
		if windowsDescriptorIntegrity(sd, tc.integrity) != tc.safe {
			t.Fatalf("mandatory integrity: label=%q worker=%d", tc.label, tc.integrity)
		}
	}
}

func TestWindowsAccessAttestationRejectsUnsupportedACEs(t *testing.T) {
	for _, tc := range []struct {
		sddl string
		safe bool
	}{
		{"D:P", true}, {"D:P(A;;GR;;;WD)(D;;GW;;;WD)", true},
		{"D:P(OA;;GR;00112233-4455-6677-8899-aabbccddeeff;;WD)", false},
		{"D:P(OD;;GW;00112233-4455-6677-8899-aabbccddeeff;;WD)", false},
	} {
		sd, err := windows.SecurityDescriptorFromString(tc.sddl)
		if err != nil {
			t.Fatal(err)
		}
		acl, _, err := sd.DACL()
		if err != nil {
			t.Fatal(err)
		}
		if windowsDiscretionaryACLSupported(acl) != tc.safe {
			t.Fatalf("unsupported ACE admission: %s", tc.sddl)
		}
	}
}

func TestWindowsAccessVerifierFailsClosedAfterCloseAndCancellation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	var token windows.Token
	if err := windows.DuplicateTokenEx(windows.GetCurrentProcessToken(), windows.TOKEN_QUERY, nil,
		windows.SecurityIdentification, windows.TokenImpersonation, &token); err != nil {
		t.Fatal(err)
	}
	verifier := &WindowsAccessVerifier{token: token}
	var duplicate windows.Token
	err := windows.DuplicateTokenEx(token, windows.TOKEN_QUERY, nil, windows.SecurityIdentification, windows.TokenPrimary, &duplicate)
	if err == nil {
		duplicate.Close()
		t.Fatal("query-only snapshot can duplicate a launch token")
	}
	if err := verifier.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := token.GetTokenUser(); !errors.Is(err, windows.ERROR_INVALID_HANDLE) {
		t.Fatalf("closed verifier retained its token handle: %v", err)
	}
	if err := verifier.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := verifier.InspectWorkerAccess(context.Background(), RootLease{}, nil); !errors.Is(err, ErrAccess) {
		t.Fatalf("closed verifier: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := verifier.InspectWorkerAccess(ctx, RootLease{}, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled verifier: %v", err)
	}
}
