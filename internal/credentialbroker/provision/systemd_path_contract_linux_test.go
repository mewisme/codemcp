//go:build linux

package provision

import (
	"errors"
	"strings"
	"testing"
)

func TestSystemdPathListSerialization(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		name  string
		paths []string
		want  string
	}{
		{"empty", nil, ""},
		{"plain", []string{"/run/codemcp/helper", "/srv/project"}, "/run/codemcp/helper /srv/project"},
		{"spaces", []string{"/home/dev/My Project", "/srv/two  spaces"}, `"/home/dev/My Project" "/srv/two  spaces"`},
		{"quotes", []string{`/srv/project "quoted"`, "/srv/it's here"}, `"/srv/project \"quoted\"" "/srv/it's here"`},
		{"literal-shell-characters", []string{"/srv/$HOME", "/srv/a;[b]"}, `"/srv/$HOME" "/srv/a;[b]"`},
		{"unicode", []string{"/srv/งาน café"}, `"/srv/งาน café"`},
		{"significant-spaces", []string{"/srv/ project "}, `"/srv/ project "`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := systemdPathList(tc.paths)
			if err != nil || got != tc.want {
				t.Fatalf("unit path list = %q, %v; want %q", got, err, tc.want)
			}
			if !systemdPathListMatches(got, tc.want) {
				t.Fatalf("serialized unit path identities were lost: %q", got)
			}
		})
	}
}

func TestSystemdPathListRejectsUnsafePaths(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, path := range []string{
		"", "relative", "-/srv/project", "+/srv/project", "!/srv/project",
		"/srv/../etc", "/srv//project", "/srv/project/", "/srv/project:/etc", `/srv/back\slash`,
		"/srv/%h", "/srv/%%", "/srv/a\x00b", "/srv/a\tb", "/srv/a\nb", "/srv/a\rb",
		"/srv/a\x7fb", "/srv/a\u0085b", "/srv/a\u2028b", "/srv/\xff",
	} {
		t.Run(strings.ReplaceAll(path, "/", "_"), func(t *testing.T) {
			if safeSystemdLiteralPath(path) {
				t.Fatalf("accepted unsafe literal path %q", path)
			}
			if got, err := systemdPathList([]string{"/srv/valid", path}); got != "" || !errors.Is(err, ErrUnsafePath) {
				t.Fatalf("serialized unsafe path %q: %q, %v", path, got, err)
			}
		})
	}
	for _, paths := range [][]string{
		{"/srv/project", "/srv/project"},
		{"/srv/" + strings.Repeat("a", linuxSystemdOutputLimit)},
	} {
		if got, err := systemdPathList(paths); got != "" || !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("accepted duplicate or oversized path list: %q, %v", got, err)
		}
	}
}

func TestSystemdPathListMatchesExactIdentities(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		name     string
		value    string
		required string
		want     bool
	}{
		{"empty", "", "", true},
		{"reordered", "/srv/b /srv/a", "/srv/a /srv/b", true},
		{"space-quoted", `"/srv/work space" /srv/b`, `/srv/b "/srv/work space"`, true},
		{"single-quotes", `'/srv/work space'`, `"/srv/work space"`, true},
		{"hex-space", `/srv/work\x20space`, `"/srv/work space"`, true},
		{"octal-space", `"/srv/work\040space"`, `"/srv/work space"`, true},
		{"systemd-space-escape", `/srv/work\sspace`, `"/srv/work space"`, true},
		{"unicode-escape", `"/srv/caf\u00e9"`, "/srv/café", true},
		{"utf8-byte-escapes", `"/srv/caf\xc3\xa9"`, "/srv/café", true},
		{"utf8-octal-escapes", `"/srv/caf\303\251"`, "/srv/café", true},
		{"quoted-name", `"/srv/a\"b"`, `"/srv/a\"b"`, true},
		{"systemctl-dollar-escape", `"/srv/\$HOME"`, `"/srv/$HOME"`, true},
		{"systemctl-backtick-escape", "\"/srv/\\`name\"", "\"/srv/`name\"", true},
		{"extra-writable-root", "/srv/a /etc", "/srv/a", false},
		{"widened-root", "/srv", "/srv/a", false},
		{"lost-space-boundary", "/srv/work space", `"/srv/work space"`, false},
		{"changed-space-count", `"/srv/work  space"`, `"/srv/work space"`, false},
		{"duplicate-actual", "/srv/a /srv/a", "/srv/a /srv/b", false},
		{"duplicate-required", "/srv/a /srv/a", "/srv/a /srv/a", false},
		{"escaped-duplicate", `/srv/a /srv/\x61`, "/srv/a /srv/b", false},
		{"missing-path", "/srv/a", "/srv/a /srv/b", false},
		{"optional-path", "-/srv/a", "/srv/a", false},
		{"root-relative-path", "+/srv/a", "/srv/a", false},
		{"specifier", "/srv/%h", "/srv/%h", false},
		{"escaped-specifier", `/srv/\x25h`, "/srv/%h", false},
		{"alias-required", "/srv/a", "/srv/b/../a", false},
		{"unknown-escape", `/srv/\q`, "/srv/q", false},
		{"shell-space-escape", `/srv/work\ space`, `"/srv/work space"`, false},
		{"shell-concatenation", `"/srv/"a`, "/srv/a", false},
		{"unterminated-quote", `"/srv/a`, "/srv/a", false},
		{"empty-word", `"" /srv/a`, "/srv/a", false},
		{"line-injection", "/srv/a\nReadWritePaths=/etc", "/srv/a", false},
		{"encoded-line-injection", `/srv/a\x0aReadWritePaths=/etc`, "/srv/a", false},
		{"encoded-nul", `/srv/a\000`, "/srv/a", false},
		{"encoded-option", `\x2d/srv/a`, "/srv/a", false},
		{"literal-backslash-identity", `"/srv/work\\x20space"`, `"/srv/work space"`, false},
		{"invalid-utf8-escape", `/srv/\xff`, "/srv/a", false},
		{"invalid-unicode-escape", `/srv/\uD800`, "/srv/a", false},
		{"oversized-octal-escape", `/srv/\400`, "/srv/a", false},
		{"short-hex-escape", `/srv/\x2`, "/srv/a", false},
		{"oversized-property", "/" + strings.Repeat("a", linuxSystemdOutputLimit), "/srv/a", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := systemdPathListMatches(tc.value, tc.required); got != tc.want {
				t.Fatalf("match(%q, %q) = %t, want %t", tc.value, tc.required, got, tc.want)
			}
		})
	}
}

func TestSystemdBindPathsMatchManagerFormat(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		name     string
		value    string
		required string
		want     bool
	}{
		{"empty", "", "", true},
		{"recursive-source-shorthand", "/srv/a:/srv/a:rbind", "/srv/a", true},
		{"same-destination", "/srv/a:/srv/a:rbind", "/srv/a:/srv/a", true},
		{"explicit-recursive", "/srv/a:/srv/a:rbind", "/srv/a:/srv/a:rbind", true},
		{"nonrecursive", "/srv/a:/srv/a", "/srv/a:/srv/a:norbind", true},
		{"nonrecursive-spaces", "/srv/work space:/srv/work space", `"/srv/work space:/srv/work space:norbind"`, true},
		{"raw-spaces", "/srv/work space:/srv/work space:rbind", `"/srv/work space"`, true},
		{"escaped-unit-path", "/srv/work space:/srv/work space:rbind", `/srv/work\x20space`, true},
		{"raw-quotes", `/srv/a "b":/srv/a "b":rbind`, `"/srv/a \"b\""`, true},
		{"raw-dollar", "/srv/$HOME:/srv/$HOME:rbind", `"/srv/$HOME"`, true},
		{"reordered", "/srv/b:/srv/b:rbind /srv/work space:/srv/work space:rbind", `"/srv/work space" /srv/b`, true},
		{"recursive-boundaries", "/srv/a:/srv/a:rbind /srv/b /srv/c:/srv/b /srv/c:rbind", `/srv/a "/srv/b /srv/c"`, true},
		{"plain-nonrecursive-boundaries", "/srv/a:/srv/a /srv/b:/srv/b", "/srv/a:/srv/a:norbind /srv/b:/srv/b:norbind", true},
		{"unit-format-is-not-manager-format", "/srv/a", "/srv/a", false},
		{"changed-destination", "/srv/a:/etc:rbind", "/srv/a", false},
		{"destination-prefix", "/srv/a:/srv/another:rbind", "/srv/a", false},
		{"destination-child", "/srv/a:/srv/a/child:rbind", "/srv/a", false},
		{"changed-source", "/etc:/srv/a:rbind", "/srv/a", false},
		{"changed-destination-required", "/srv/a:/srv/a:rbind", "/srv/a:/etc:rbind", false},
		{"lost-recursion", "/srv/a:/srv/a", "/srv/a", false},
		{"added-recursion", "/srv/a:/srv/a:rbind", "/srv/a:/srv/a:norbind", false},
		{"nonrecursive-suffix-is-not-shown", "/srv/a:/srv/a:norbind", "/srv/a:/srv/a:norbind", false},
		{"unknown-option", "/srv/a:/srv/a:ro", "/srv/a", false},
		{"extra-option", "/srv/a:/srv/a:rbind:rw", "/srv/a", false},
		{"duplicate-actual", "/srv/a:/srv/a:rbind /srv/a:/srv/a:rbind", "/srv/a /srv/b", false},
		{"duplicate-required", "/srv/a:/srv/a:rbind", "/srv/a /srv/a:/srv/a:rbind", false},
		{"duplicate-with-option-change", "/srv/a:/srv/a:rbind /srv/a:/srv/a", "/srv/a /srv/a:/srv/a:norbind", false},
		{"extra-mount", "/srv/a:/srv/a:rbind /etc:/etc:rbind", "/srv/a", false},
		{"optional-source", "-/srv/a:/srv/a:rbind", "/srv/a", false},
		{"optional-source-required", "/srv/a:/srv/a:rbind", "-/srv/a", false},
		{"root-relative-destination", "/srv/a:+/srv/a:rbind", "/srv/a", false},
		{"specifier", "/srv/%h:/srv/%h:rbind", "/srv/%h", false},
		{"specifier-required", "/srv/a:/srv/a:rbind", `/srv/\x25h`, false},
		{"encoded-source-is-literal", `/srv/work\x20space:/srv/work\x20space:rbind`, `"/srv/work space"`, false},
		{"quoted-property-is-not-raw", `"/srv/work space:/srv/work space:rbind"`, `"/srv/work space"`, false},
		{"line-injection", "/srv/a:/srv/a:rbind\nBindPaths=/etc", "/srv/a", false},
		{"control-injection", "/srv/a:/srv/a:rbind\x00", "/srv/a", false},
		{"trailing-separator", "/srv/a:/srv/a:rbind ", "/srv/a", false},
		{"ambiguous-nonrecursive-widening", "/srv/a:/srv/a /srv/b /srv/c:/srv/b /srv/c", `/srv/a:/srv/a:norbind "/srv/b /srv/c:/srv/b /srv/c:norbind"`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := systemdBindPathsMatch(tc.value, tc.required); got != tc.want {
				t.Fatalf("match(%q, %q) = %t, want %t", tc.value, tc.required, got, tc.want)
			}
		})
	}
}
