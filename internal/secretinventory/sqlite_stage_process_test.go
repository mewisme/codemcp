package secretinventory

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestSQLiteStageSubprocess(t *testing.T) {
	root := os.Getenv("CM_SQLITE_STAGE_SUBPROCESS_ROOT")
	if root == "" {
		return
	}
	result, err := StageEncryptedSQLite(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	if result.Active || result.Verified != 2 {
		t.Fatalf("subprocess staged an incomplete or active migration: %+v", result)
	}
	fmt.Printf("stage-imported=%d\n", result.Imported)
}

func TestSQLiteStageSerializesMultipleIndependentProcesses(t *testing.T) {
	root := newSQLiteStageRoot(t)
	authName := auth.MCPTokenSecretName
	relayName := secretstore.AccountName(secretstore.DomainCluster, "relay-token")
	if err := secretstore.New(root).Apply([]secretstore.Change{
		{Name: authName, Value: "parallel-auth-secret"},
		{Name: relayName, Value: "parallel-relay-secret"},
	}); err != nil {
		t.Fatal(err)
	}
	before, err := config.RevisionAt(root)
	if err != nil {
		t.Fatal(err)
	}
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	type childResult struct {
		output string
		err    error
	}
	results := make(chan childResult, 2)
	start := make(chan struct{})
	var children sync.WaitGroup
	for i := 0; i < 2; i++ {
		children.Add(1)
		go func() {
			defer children.Done()
			<-start
			cmd := exec.Command(binary, "-test.run=^TestSQLiteStageSubprocess$", "-test.v", "-test.timeout=90s")
			cmd.Env = append(os.Environ(), "CM_SQLITE_STAGE_SUBPROCESS_ROOT="+root)
			bytes, err := cmd.CombinedOutput()
			results <- childResult{output: string(bytes), err: err}
		}()
	}
	close(start)
	children.Wait()
	close(results)
	imported := []int{}
	for result := range results {
		if result.err != nil {
			t.Fatalf("staging subprocess failed: %v\n%s", result.err, result.output)
		}
		start := strings.Index(result.output, "stage-imported=")
		if start < 0 {
			t.Fatalf("subprocess did not report a verified staged result: %s", result.output)
		}
		raw := strings.TrimSpace(strings.SplitN(result.output[start+len("stage-imported="):], "\n", 2)[0])
		n, err := strconv.Atoi(raw)
		if err != nil {
			t.Fatalf("invalid child import count %q: %v", raw, err)
		}
		imported = append(imported, n)
	}
	if len(imported) != 2 || imported[0]+imported[1] != 2 ||
		(imported[0] != 0 && imported[0] != 2) || (imported[1] != 0 && imported[1] != 2) {
		t.Fatalf("parallel processes did not serialize import and idempotent retry: %v", imported)
	}
	after, err := config.RevisionAt(root)
	if err != nil || after != before {
		t.Fatalf("staging unexpectedly mutated config JSON generation: before=%d after=%d err=%v", before, after, err)
	}
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	integrity, err := registry.VerifyIntegrity(t.Context())
	if err != nil || integrity.Accounts != 2 || integrity.Revisions != 2 ||
		integrity.Migrations != 2 || integrity.Batches != 1 {
		t.Fatalf("parallel staging duplicated or lost encrypted history: report=%+v err=%v", integrity, err)
	}
	for _, item := range []struct {
		domain       secretstore.Domain
		name, secret string
	}{
		{secretstore.DomainAuth, authName, "parallel-auth-secret"},
		{secretstore.DomainCluster, relayName, "parallel-relay-secret"},
	} {
		got, revision, err := registry.GetCredential(t.Context(), item.domain, item.name)
		if err != nil || revision != 1 || got != item.secret {
			t.Fatalf("parallel staging lost account %s: rev=%d err=%v", item.domain, revision, err)
		}
		if original, err := secretstore.New(root).Get(item.name); err != nil || original != item.secret {
			t.Fatalf("parallel staging changed released SecretStore: %v", err)
		}
	}
}
