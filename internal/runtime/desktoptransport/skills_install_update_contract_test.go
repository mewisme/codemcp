package desktoptransport

import (
	"context"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	gitpkg "go.mewis.me/codemcp/internal/git"
	"go.mewis.me/codemcp/internal/skills"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func skillRepositoryFixture(t *testing.T, name, description string) string {
	t.Helper()
	repo := t.TempDir()
	for _, args := range [][]string{{"init", "--quiet"}, {"config", "user.email", "test@example.com"}, {"config", "user.name", "CodeMCP Test"}} {
		if _, err := gitpkg.OrThrow(t.Context(), repo, args...); err != nil {
			t.Fatal(err)
		}
	}
	commitSkillRepository(t, repo, name, description, "initial")
	return repo
}

func commitSkillRepository(t *testing.T, repo, name, description, message string) {
	t.Helper()
	dir := filepath.Join(repo, name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	content := "---\nname: " + name + "\ndescription: " + description + "\n---\nDo the work.\n"
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"add", "."}, {"commit", "--quiet", "-m", message}} {
		if _, err := gitpkg.OrThrow(t.Context(), repo, args...); err != nil {
			t.Fatal(err)
		}
	}
}

// rewriteGitHubSources maps public GitHub clone URLs to local fixtures so Go's
// real Git acquisition runs without network access.
func rewriteGitHubSources(t *testing.T, repositories map[string]string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	if runtime.GOOS == "windows" {
		t.Setenv("USERPROFILE", home)
	}
	globalConfig := filepath.Join(home, ".gitconfig")
	for source, repository := range repositories {
		path := filepath.ToSlash(repository)
		if runtime.GOOS == "windows" {
			path = "/" + path
		}
		fileURL := (&url.URL{Scheme: "file", Path: path}).String()
		if _, err := gitpkg.OrThrow(t.Context(), t.TempDir(), "config", "--file", globalConfig, "url."+fileURL+".insteadOf", "https://github.com/"+source+".git"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := gitpkg.OrThrow(t.Context(), t.TempDir(), "config", "--file", globalConfig, "protocol.file.allow", "always"); err != nil {
		t.Fatal(err)
	}
}

func TestDesktopSkillInstallAndUpdateUseGoAcquisitionWithConfirmationAndScopeFences(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repository := skillRepositoryFixture(t, "desk-review", "First revision")
	rewriteGitHubSources(t, map[string]string{
		"owner/skills":  repository,
		"owner/missing": filepath.Join(t.TempDir(), "absent-repository"),
	})
	service := application.NewSkillManagementService(manager)
	risky := false
	service.AuditSecurity = func(_ context.Context, _ skills.GitHubSource, names []string) (skills.SecurityAssessment, error) {
		if !risky {
			return skills.SecurityAssessment{}, nil
		}
		return skills.SecurityAssessment{
			Source: "owner/skills", DetailsURL: "https://skills.sh/owner/skills",
			Skills: []skills.SkillSecurityAssessment{{Name: names[0], Gen: &skills.PartnerAudit{Risk: skills.SecurityRiskHigh}}},
		}, nil
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{Skills: service}); err != nil {
		t.Fatal(err)
	}
	call := func(id capability.ID, value any, confirmed bool) (any, error) {
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), mustJSON(t, InvokePayload{Input: mustJSON(t, value), Confirmed: confirmed}))
	}
	scope := application.SkillScopeRequest{WorkspaceID: item.ID}
	root := workspacestate.New(item.Path).SkillsRoot()
	install := map[string]any{"scope": scope, "source": "owner/skills", "skill": "desk-review"}

	if _, err := call(capability.SkillInstall, install, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed install: %v", err)
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatalf("unconfirmed install touched the skill root: %v", err)
	}
	if _, err := call(capability.SkillInstall, map[string]any{"scope": application.SkillScopeRequest{WorkspaceID: "ws_missing"}, "source": "owner/skills", "skill": "desk-review"}, true); err == nil {
		t.Fatal("install into an unregistered workspace was accepted")
	}
	if _, err := call(capability.SkillInstall, map[string]any{"scope": scope, "source": "owner/skills", "skill": "desk-review", "review_risk": true}, true); err == nil {
		t.Fatal("client-supplied review bypass flag reached the Go owner")
	}
	if _, err := call(capability.SkillInstall, map[string]any{"scope": scope, "source": "owner/missing", "skill": "desk-review"}, true); err == nil {
		t.Fatal("failing Git acquisition was reported as installed")
	}
	if _, err := os.Stat(filepath.Join(root, "desk-review")); !os.IsNotExist(err) {
		t.Fatalf("failed acquisition left a partial install: %v", err)
	}

	risky = true
	if _, err := call(capability.SkillInstall, install, true); err == nil || !strings.Contains(err.Error(), "risk review is required") {
		t.Fatalf("review-required install must return the Go denial, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "desk-review")); !os.IsNotExist(err) {
		t.Fatalf("review-required install mutated the store: %v", err)
	}
	risky = false

	value, err := call(capability.SkillInstall, install, true)
	if err != nil {
		t.Fatalf("confirmed install: %v", err)
	}
	installed, ok := value.(application.SkillAddResult)
	if !ok || len(installed.Skills) != 1 || installed.Skills[0].Name != "desk-review" || installed.Revision == "" || installed.WorkspaceID != item.ID {
		t.Fatalf("install result=%#v", value)
	}
	detail, err := call(capability.SkillInventoryInfo, application.SkillInfoRequest{Scope: scope, Name: "desk-review"}, false)
	if err != nil {
		t.Fatal(err)
	}
	if view, ok := detail.(application.SkillView); !ok || !view.Managed || view.ReadOnly || view.GitHub == nil || view.GitHub.Revision != installed.Revision {
		t.Fatalf("managed provenance missing from inventory: %#v", detail)
	}
	if _, err := call(capability.SkillInstall, install, true); err == nil {
		t.Fatal("reinstalling an existing managed skill was accepted as a new install")
	}

	if _, err := call(capability.SkillUpdate, application.SkillUpdateRequest{Scope: scope, Name: "desk-review"}, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed update: %v", err)
	}
	value, err = call(capability.SkillUpdate, application.SkillUpdateRequest{Scope: scope, Name: "desk-review"}, true)
	if err != nil {
		t.Fatalf("unchanged update: %v", err)
	}
	if result, ok := value.(application.SkillUpdateResult); !ok || len(result.Skills) != 1 || result.Skills[0].Changed {
		t.Fatalf("unchanged update result=%#v", value)
	}
	commitSkillRepository(t, repository, "desk-review", "Second revision", "update")
	value, err = call(capability.SkillUpdate, application.SkillUpdateRequest{Scope: scope, Name: "desk-review"}, true)
	if err != nil {
		t.Fatalf("changed update: %v", err)
	}
	updated, ok := value.(application.SkillUpdateResult)
	if !ok || len(updated.Skills) != 1 || !updated.Skills[0].Changed || updated.Skills[0].Revision == installed.Revision {
		t.Fatalf("changed update result=%#v", value)
	}

	// Local drift in a managed skill is a conflict Go refuses to overwrite.
	if err := os.WriteFile(filepath.Join(root, "desk-review", "SKILL.md"), []byte("---\nname: desk-review\ndescription: edited locally\n---\nlocal edit\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	commitSkillRepository(t, repository, "desk-review", "Third revision", "update again")
	if _, err := call(capability.SkillUpdate, application.SkillUpdateRequest{Scope: scope, Name: "desk-review"}, true); err == nil {
		t.Fatal("update overwrote a locally modified managed skill")
	}
	if data, _ := os.ReadFile(filepath.Join(root, "desk-review", "SKILL.md")); !strings.Contains(string(data), "local edit") {
		t.Fatalf("conflicting update replaced local content: %s", data)
	}

	// An unmanaged skill with the same name is never replaced by an install.
	other := skillRepositoryFixture(t, "authored", "Remote authored")
	rewriteGitHubSources(t, map[string]string{"owner/authored": other})
	authored := filepath.Join(root, "authored")
	if err := os.MkdirAll(authored, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(authored, "SKILL.md"), []byte("---\nname: authored\ndescription: Local\n---\nmine\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := call(capability.SkillInstall, map[string]any{"scope": scope, "source": "owner/authored", "skill": "authored"}, true); err == nil || !strings.Contains(err.Error(), "unmanaged") {
		t.Fatalf("unmanaged conflict must be reported by Go, got %v", err)
	}
	// An empty global scope inventory is a valid empty state, not an error.
	empty, err := call(capability.SkillInventoryList, application.SkillListRequest{Scope: application.SkillScopeRequest{Global: true}}, false)
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(empty)
	if !strings.Contains(string(encoded), `"skills"`) {
		t.Fatalf("empty global inventory shape: %s", encoded)
	}
}
