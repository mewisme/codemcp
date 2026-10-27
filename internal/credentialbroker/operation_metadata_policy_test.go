package credentialbroker

import "testing"

func TestOperationMetadataAllowsOnlyPermissionsWithoutACLGrants(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, data := range []string{
		"drwx------ 2 broker broker 64 Oct 28 12:00 /dev/fd/3\n",
		"-r--------@ 1 broker broker 32 Oct 28 12:00 /dev/fd/3\n",
		"drwxr-xr-x+ 2 root wheel 64 Oct 28 12:00 /dev/fd/3\n 0: group:everyone deny delete\n",
		"drwxr-xr-x+ 2 root wheel 64 Oct 28 12:00 /dev/fd/3\n 0: group:everyone inherited deny delete\n",
	} {
		if !denyOnlyOperationMetadata(data) {
			t.Fatalf("non-granting metadata refused: %q", data)
		}
	}
	for _, data := range []string{
		"", "drwx------+ 2 root wheel 64 /dev/fd/3\n",
		"drwx------+ 2 root wheel 64 /dev/fd/3\n 0: user:worker allow read,write\n",
		"drwx------+ 2 root wheel 64 /dev/fd/3\n 0: user:worker deny read allow write\n",
		"drwx------+ 2 root wheel 64 /dev/fd/3\n 1: group:everyone deny delete\n",
		"lrwxrwxrwx 1 root wheel 12 /dev/fd/3\n",
		"drwx------ 2 root wheel 64 /dev/fd/3\nunknown line\n",
	} {
		if denyOnlyOperationMetadata(data) {
			t.Fatalf("ambiguous or granting ACL metadata accepted: %q", data)
		}
	}
}
