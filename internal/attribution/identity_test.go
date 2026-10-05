package attribution

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

const injectedEmailFixture = "codemcp@example.com"

func TestBuildIdentitySourceBuildIsUnavailable(t *testing.T) {
	t.Setenv("ATTRIBUTION_EMAIL", injectedEmailFixture)
	if VerifiedEmail != "" {
		t.Fatalf("source build attribution email = %q, want empty", VerifiedEmail)
	}
	identity, err := BuildIdentity()
	if err != nil {
		t.Fatal(err)
	}
	if identity.Available || identity.Name != "" || identity.Email != "" {
		t.Fatalf("source build identity = %#v, want unavailable", identity)
	}
}

func TestBuildIdentityInjectedBuildIsAvailable(t *testing.T) {
	if os.Getenv("CM_TEST_INJECTED_ATTRIBUTION_EMAIL") == "1" {
		identity, err := BuildIdentity()
		if err != nil {
			t.Fatal(err)
		}
		if !identity.Available || identity.Name != Name || identity.Email != injectedEmailFixture {
			t.Fatalf("injected identity = %#v", identity)
		}
		return
	}

	cmd := exec.Command(
		"go", "test", ".",
		"-run", "^TestBuildIdentityInjectedBuildIsAvailable$",
		"-count=1",
		"-ldflags=-X go.mewis.me/codemcp/internal/attribution.VerifiedEmail="+injectedEmailFixture,
	)
	cmd.Env = append(os.Environ(), "CM_TEST_INJECTED_ATTRIBUTION_EMAIL=1")
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("injected build test failed: %v\n%s", err, output)
	}
}

func TestParseVerifiedEmail(t *testing.T) {
	identity, err := ParseVerifiedEmail(injectedEmailFixture)
	if err != nil {
		t.Fatal(err)
	}
	if !identity.Available || identity.Name != Name || identity.Email != injectedEmailFixture {
		t.Fatalf("identity = %#v", identity)
	}

	empty, err := ParseVerifiedEmail("")
	if err != nil || empty.Available {
		t.Fatalf("empty identity = %#v err=%v", empty, err)
	}

	for _, raw := range []string{
		"CodeMCP <codemcp@example.com>",
		"codemcp@example.com\nCo-authored-by: Evil <evil@example.com>",
		"not-an-email",
	} {
		if identity, err := ParseVerifiedEmail(raw); err == nil || identity.Available {
			t.Fatalf("ParseVerifiedEmail(%q) = %#v, %v; want invalid", raw, identity, err)
		}
	}
}

func TestAppendCoAuthor(t *testing.T) {
	previous := VerifiedEmail
	VerifiedEmail = injectedEmailFixture
	t.Cleanup(func() { VerifiedEmail = previous })

	const message = "feat: example"
	withTrailer, err := AppendCoAuthor(message)
	if err != nil {
		t.Fatal(err)
	}
	wantTrailer := "Co-authored-by: CodeMCP <" + injectedEmailFixture + ">"
	if withTrailer != message+"\n\n"+wantTrailer {
		t.Fatalf("message = %q", withTrailer)
	}

	deduplicated, err := AppendCoAuthor(withTrailer)
	if err != nil {
		t.Fatal(err)
	}
	if deduplicated != withTrailer || strings.Count(deduplicated, wantTrailer) != 1 {
		t.Fatalf("deduplicated message = %q", deduplicated)
	}
}
