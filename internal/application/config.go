package application

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configbundle"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/integrations/browser"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/secretinventory"
	"go.mewis.me/codemcp/internal/secretstore"
	tracepkg "go.mewis.me/codemcp/internal/trace"
	"go.mewis.me/codemcp/internal/upstream"
)

var (
	ErrConfigurationExists          = errors.New("configuration already exists; use --force to rotate tokens")
	ErrRuntimeImportActive          = errors.New("runtime is running; stop it before importing configuration")
	ErrConfigMutationRolledBack     = errors.New("persisted configuration rolled back")
	ErrConfigReconciliationRequired = errors.New("manual reconciliation required")
)

type ConfigOverview struct {
	Config         config.Config
	Source         configformat.Source
	Root           string
	RuntimeRunning bool
	RuntimeSync    ConfigRuntimeSync
}

type ConfigRuntimeSyncState string

const (
	ConfigRuntimeStopped     ConfigRuntimeSyncState = "stopped"
	ConfigRuntimeCurrent     ConfigRuntimeSyncState = "current"
	ConfigRuntimePending     ConfigRuntimeSyncState = "changes pending"
	ConfigRuntimeUnavailable ConfigRuntimeSyncState = "unavailable"
)

type ConfigRuntimeSync struct {
	State                ConfigRuntimeSyncState
	PersistedFingerprint string
	RuntimeFingerprint   string
	Error                string
}

type ConfigMutationResult struct {
	Config          config.Config
	RuntimeReloaded bool
}

type configReloadResult = runtimecontrol.ReloadResult

type InitOptions struct {
	Context context.Context
	Force   bool
}

type InitResult struct {
	Config             config.Config
	ConfigPath         string
	Format             configformat.Format
	MCPToken           string
	RuntimeSyncPending bool
}

func Initialize(options InitOptions) (InitResult, error) {
	var result InitResult
	err := withConfigRootTransaction(config.RootPath(), func() error {
		var err error
		result, err = initializeConfiguration(options)
		if err != nil {
			return err
		}
		if options.Force {
			if _, _, reloadErr := reloadPersistedConfigIfRunning(options.Context); reloadErr != nil {
				result.RuntimeSyncPending = true
			}
		}
		return nil
	})
	return result, err
}

func initializeConfiguration(options InitOptions) (result InitResult, resultErr error) {
	ctx := options.Context
	if ctx == nil {
		ctx = context.Background()
	}
	span := tracepkg.Start(ctx, "CONFIG", "config.initialize", "Initializing configuration", tracepkg.Bool("force", options.Force))
	defer func() {
		if resultErr != nil {
			span.FailMessage("Configuration initialization failed", resultErr)
			return
		}
		span.EndMessage("Configuration initialized", tracepkg.String("path", result.ConfigPath), tracepkg.String("format", string(result.Format)), tracepkg.Bool("mcp_token_generated", result.MCPToken != ""))
	}()
	sourceSpan := tracepkg.Start(ctx, "CONFIG", "config.source.resolve", "Resolving configuration source", tracepkg.String("root", config.RootPath()))
	source, err := config.Source()
	if err != nil {
		sourceSpan.FailMessage("Configuration source resolution failed", err)
		return InitResult{}, err
	}
	sourceSpan.EndMessage("Configuration source resolved", tracepkg.String("path", source.Path), tracepkg.String("format", string(source.Format)), tracepkg.Bool("exists", source.Exists))
	if source.Exists && !options.Force {
		return InitResult{}, ErrConfigurationExists
	}
	cfg := config.Default()
	if source.Exists {
		if err := config.ValidateExistingRootState(config.RootPath()); err != nil {
			return InitResult{}, fmt.Errorf("validate existing configuration before token rotation: %w", err)
		}
		cfg, err = config.Load()
		if err != nil {
			return InitResult{}, fmt.Errorf("load existing configuration: %w", err)
		}
		storedToken, tokenErr := auth.LoadToken(config.RootPath(), "mcp")
		if tokenErr != nil && !errors.Is(tokenErr, secretstore.ErrNotFound) {
			return InitResult{}, errors.Join(fmt.Errorf("inspect existing MCP credential before token rotation: %w", tokenErr), ErrConfigReconciliationRequired)
		}
		if (cfg.HTTP.MCP.Auth.TokenHash == "" && tokenErr == nil) ||
			(cfg.HTTP.MCP.Auth.TokenHash != "" && (tokenErr != nil || !auth.VerifyToken(storedToken, cfg.HTTP.MCP.Auth.TokenHash))) {
			return InitResult{}, errors.Join(errors.New("configured MCP credential is missing or inconsistent; explicit recovery required"), ErrConfigReconciliationRequired)
		}
	}
	previousMCPHash := cfg.HTTP.MCP.Auth.TokenHash
	tokenSpan := tracepkg.Start(ctx, "AUTH", "auth.tokens.generate", "Generating initial authentication tokens", tracepkg.String("kinds", "mcp"))
	mcpToken := auth.GenerateToken("mcp")
	tokenSpan.EndMessage("Initial authentication tokens generated", tracepkg.Bool("mcp_generated", true))
	hashSpan := tracepkg.Start(ctx, "AUTH", "auth.tokens.hash", "Hashing initial authentication tokens", tracepkg.Int("count", 1))
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken(mcpToken)
	hashSpan.EndMessage("Initial authentication tokens hashed", tracepkg.Int("count", 1))
	validateSpan := tracepkg.Start(ctx, "CONFIG", "config.validate", "Validating initial configuration")
	if err := config.Validate(cfg); err != nil {
		validateSpan.FailMessage("Initial configuration validation failed", err)
		return InitResult{}, err
	}
	validateSpan.EndMessage("Initial configuration validated")
	if !source.Exists {
		if err := config.Save(cfg); err != nil {
			return InitResult{}, fmt.Errorf("persist initial configuration before generating secret state: %w", err)
		}
	}
	var freshFiles []initialConfigFile
	if !source.Exists {
		freshFiles, err = snapshotInitialConfigFiles(config.RootPath())
		if err != nil {
			return InitResult{}, errors.Join(fmt.Errorf("inspect fresh configuration before storing token: %w", err), ErrConfigReconciliationRequired)
		}
	}
	rollbackSecrets, err := replaceAuthSecrets(config.RootPath(), map[string]string{"mcp": mcpToken})
	if err != nil {
		if !source.Exists {
			if rollbackErr := rollbackInitialConfigFiles(freshFiles); rollbackErr != nil {
				err = errors.Join(err, fmt.Errorf("roll back fresh configuration: %w", rollbackErr), ErrConfigReconciliationRequired)
			}
			if entries, readErr := os.ReadDir(filepath.Join(config.RootPath(), "state", "secrets")); readErr == nil && len(entries) > 0 {
				err = errors.Join(err, errors.New("secret state remains after failed initialization; explicit recovery required"), ErrConfigReconciliationRequired)
			} else if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
				err = errors.Join(err, fmt.Errorf("inspect secret state after failed initialization: %w", readErr), ErrConfigReconciliationRequired)
			}
		}
		return InitResult{}, fmt.Errorf("store initial authentication tokens: %w", err)
	}
	path := source.Path
	persistSpan := tracepkg.Start(ctx, "CONFIG", "config.persist", "Persisting initial configuration", tracepkg.String("path", path), tracepkg.String("format", string(configformat.JSON)), tracepkg.Bool("replace", source.Exists), tracepkg.Bool("atomic", true))
	if source.Exists {
		if err := config.Save(cfg); err != nil {
			committed, loadErr := config.Load()
			if loadErr != nil {
				err = errors.Join(err, fmt.Errorf("verify MCP credential revision after failed persistence: %w", loadErr), ErrConfigReconciliationRequired)
			} else if committed.HTTP.MCP.Auth.TokenHash != auth.HashToken(mcpToken) {
				if committed.HTTP.MCP.Auth.TokenHash != previousMCPHash {
					err = errors.Join(err, errors.New("MCP credential revision changed during persistence"), ErrConfigReconciliationRequired)
				} else if rollbackErr := rollbackSecrets(); rollbackErr != nil {
					err = errors.Join(err, rollbackErr, ErrConfigReconciliationRequired)
				}
			} else {
				err = errors.Join(err, ErrConfigReconciliationRequired)
			}
			persistSpan.FailMessage("Initial configuration persistence failed", err)
			return InitResult{}, err
		}
	}
	path = config.Path()
	persistFields := []tracepkg.Field{tracepkg.String("path", path), tracepkg.String("format", string(configformat.JSON))}
	if info, statErr := os.Stat(path); statErr == nil {
		persistFields = append(persistFields, tracepkg.Int64("bytes", info.Size()))
	}
	persistSpan.EndMessage("Initial configuration persisted", persistFields...)
	result = InitResult{Config: cfg, ConfigPath: path, Format: configformat.JSON, MCPToken: mcpToken}
	return result, nil
}

type initialConfigFile struct {
	path string
	info os.FileInfo
	data []byte
}

func snapshotInitialConfigFiles(root string) ([]initialConfigFile, error) {
	files := make([]initialConfigFile, 0, 2)
	for _, name := range []string{"config.json", ".cm-root"} {
		path := filepath.Join(root, name)
		info, err := os.Lstat(path)
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("fresh configuration file is not regular: %s", path)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		files = append(files, initialConfigFile{path: path, info: info, data: data})
	}
	return files, nil
}

func rollbackInitialConfigFiles(files []initialConfigFile) error {
	if len(files) == 0 {
		return errors.New("fresh configuration snapshot is empty")
	}
	for _, file := range files {
		info, err := os.Lstat(file.path)
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || !os.SameFile(info, file.info) {
			return fmt.Errorf("fresh configuration file changed before rollback: %s", file.path)
		}
		data, err := os.ReadFile(file.path)
		if err != nil {
			return err
		}
		if !bytes.Equal(data, file.data) {
			return fmt.Errorf("fresh configuration content changed before rollback: %s", file.path)
		}
	}
	secretDir := filepath.Join(filepath.Dir(files[0].path), "state", "secrets")
	entries, err := os.ReadDir(secretDir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect secret state before bootstrap rollback: %w", err)
	}
	if len(entries) != 0 {
		return errors.New("secret state remains after failed initialization; explicit recovery required")
	}
	for _, file := range files {
		if err := os.Remove(file.path); err != nil {
			return err
		}
	}
	return nil
}

func Uninitialize(root string) error {
	return UninitializeContext(context.Background(), root)
}

func UninitializeContext(ctx context.Context, root string) error {
	return uninitializeContext(ctx, root, browser.ResolveOwnedProfiles)
}

func uninitializeContext(ctx context.Context, root string, resolve ownedBrowserProfileResolver) error {
	return withDestructiveConfigRootTransaction(root, func() error {
		return uninitializeLocked(ctx, root, resolve)
	})
}

func uninitializeLocked(ctx context.Context, root string, resolve ownedBrowserProfileResolver) error {
	span := tracepkg.Start(ctx, "CONFIG", "config.uninitialize", "Removing local configuration and state", tracepkg.String("root", root))
	clean, err := validateManagedConfigRoot(root)
	if err != nil {
		span.FailMessage("Configuration root validation failed", err, tracepkg.String("root", root))
		return err
	}
	if err := config.ValidateExistingRootState(clean); err != nil {
		span.FailMessage("Configuration state integrity validation failed", err, tracepkg.String("root", root))
		return err
	}
	verifySecrets := func() error {
		if _, err := secretinventory.Inventory(clean); err != nil {
			return fmt.Errorf("validate managed secret inventory before browser profile removal: %w", err)
		}
		if _, err := secretstore.New(clean).Get(auth.AdminTokenSecretName); err != nil && !errors.Is(err, secretstore.ErrNotFound) {
			return fmt.Errorf("validate legacy Admin credential before browser profile removal: %w", err)
		}
		return nil
	}
	if err := verifySecrets(); err != nil {
		span.FailMessage("Configuration secret inventory validation failed", err, tracepkg.String("root", clean))
		return err
	}
	if err := removeOwnedBrowserProfiles(ctx, clean, resolve, verifySecrets); err != nil {
		span.FailMessage("Configuration browser profile cleanup failed", err, tracepkg.String("root", root))
		return err
	}
	if err := purgeStoredSecretsContext(ctx, clean); err != nil {
		span.FailMessage("Configuration secret cleanup failed", err, tracepkg.String("root", root))
		return fmt.Errorf("purge stored configuration secrets: %w", err)
	}
	if err := removeConfigRootContext(ctx, clean); err != nil {
		span.FailMessage("Local configuration root removal failed", err, tracepkg.String("root", root))
		return err
	}
	span.EndMessage("Local configuration and state removed", tracepkg.String("root", root))
	return nil
}

func PurgeStoredSecrets(root string) error {
	return PurgeStoredSecretsContext(context.Background(), root)
}

func PurgeStoredSecretsContext(ctx context.Context, root string) error {
	return withDestructiveConfigRootTransaction(root, func() error {
		return purgeStoredSecretsContext(ctx, root)
	})
}

func purgeStoredSecretsContext(ctx context.Context, root string) error {
	span := tracepkg.Start(ctx, "CONFIG", "config.secrets.purge", "Purging stored configuration secrets", tracepkg.String("root", root))
	clean, err := validateManagedConfigRoot(root)
	if err != nil {
		span.FailMessage("Configuration root validation failed", err, tracepkg.String("root", root))
		return err
	}
	if err := config.ValidateExistingRootState(clean); err != nil {
		span.FailMessage("Configuration state integrity validation failed", err, tracepkg.String("root", clean))
		return err
	}
	inventory, err := secretinventory.Inventory(clean)
	if err != nil {
		span.FailMessage("Managed secret inventory failed", err)
		return err
	}
	entries := secretinventory.Names(inventory)
	changes := make([]secretstore.Change, 0, len(entries)+1)
	for _, entry := range entries {
		changes = append(changes, secretstore.Change{Name: entry})
	}
	// The old Admin HTTP bearer secret is no longer an active credential,
	// but must still be deleted when removing an upgraded config root.
	changes = append(changes, secretstore.Change{Name: auth.AdminTokenSecretName})
	if err := secretstore.New(clean).Apply(changes); err != nil {
		span.FailMessage("Stored configuration secret purge failed", err, tracepkg.Int("secret_count", len(entries)))
		return err
	}
	span.EndMessage("Stored configuration secrets purged", tracepkg.Int("secret_count", len(entries)))
	return nil
}

func RemoveConfigRoot(root string) error {
	return RemoveConfigRootContext(context.Background(), root)
}

func RemoveConfigRootContext(ctx context.Context, root string) error {
	return withDestructiveConfigRootTransaction(root, func() error {
		return removeConfigRootContext(ctx, root)
	})
}

func withDestructiveConfigRootTransaction(root string, run func() error) error {
	if _, err := validateManagedConfigRoot(root); err != nil {
		return err
	}
	return withConfigRootTransaction(root, func() error {
		if _, err := validateManagedConfigRoot(root); err != nil {
			return err
		}
		return run()
	})
}

func removeConfigRootContext(ctx context.Context, root string) error {
	span := tracepkg.Start(ctx, "CONFIG", "config.root.remove", "Removing configuration root", tracepkg.String("path", root))
	clean, err := validateManagedConfigRoot(root)
	if err != nil {
		span.FailMessage("Configuration root removal refused", err, tracepkg.String("path", root))
		return err
	}
	if err := config.ValidateExistingRootState(clean); err != nil {
		span.FailMessage("Configuration state integrity validation failed", err, tracepkg.String("path", root))
		return err
	}
	if err := removeOwnedConfigRootEntries(clean); err != nil {
		span.FailMessage("Configuration root removal failed", err, tracepkg.String("path", clean))
		return err
	}
	if err := configformat.RemoveRootMarker(clean); err != nil {
		span.FailMessage("Configuration root marker removal failed", err, tracepkg.String("path", clean))
		return err
	}
	entries, err := os.ReadDir(clean)
	if err != nil && !os.IsNotExist(err) {
		span.FailMessage("Configuration root inspection failed", err, tracepkg.String("path", clean))
		return err
	}
	if err == nil && len(entries) == 0 {
		if err := os.Remove(clean); err != nil && !os.IsNotExist(err) {
			span.FailMessage("Configuration root removal failed", err, tracepkg.String("path", clean))
			return err
		}
	}
	span.EndMessage("Configuration root removed", tracepkg.String("path", clean))
	return nil
}

func validateManagedConfigRoot(root string) (string, error) {
	if strings.TrimSpace(root) == "" {
		return "", errors.New("refusing to remove empty config root")
	}
	clean := filepath.Clean(root)
	if !filepath.IsAbs(clean) || clean == filepath.VolumeName(clean)+string(filepath.Separator) {
		return "", fmt.Errorf("refusing to remove unsafe config root: %s", root)
	}
	if len(strings.FieldsFunc(strings.TrimPrefix(clean, filepath.VolumeName(clean)), func(r rune) bool { return r == '/' || r == '\\' })) < 2 {
		return "", fmt.Errorf("refusing to remove broad config root: %s", clean)
	}
	for _, component := range strings.Split(filepath.ToSlash(root), "/") {
		if component == ".." {
			return "", fmt.Errorf("refusing to remove config root with parent traversal: %s", root)
		}
	}
	if home, err := os.UserHomeDir(); err != nil {
		return "", fmt.Errorf("resolve user home before removing config root: %w", err)
	} else if unsafeConfigRootContains(clean, home) {
		return "", fmt.Errorf("refusing to remove config root containing user home: %s", clean)
	} else if resolvedHome, err := filepath.EvalSymlinks(home); err != nil {
		return "", fmt.Errorf("resolve user home before removing config root: %w", err)
	} else if unsafeConfigRootContains(clean, resolvedHome) {
		return "", fmt.Errorf("refusing to remove config root containing resolved user home: %s", clean)
	}
	if cwd, err := os.Getwd(); err != nil {
		return "", fmt.Errorf("resolve working directory before removing config root: %w", err)
	} else if unsafeConfigRootContains(clean, cwd) || unsafeConfigRootContains(cwd, clean) {
		return "", fmt.Errorf("refusing to remove config root overlapping working directory: %s", clean)
	}
	if unsafeConfigRootContains(clean, os.TempDir()) {
		return "", fmt.Errorf("refusing to remove config root containing temporary directory: %s", clean)
	}
	for path := clean; ; path = filepath.Dir(path) {
		info, err := os.Lstat(path)
		if err != nil {
			return "", fmt.Errorf("inspect config root path %s: %w", path, err)
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("refusing to remove config root through non-directory or symlink: %s", path)
		}
		if _, err := os.Lstat(filepath.Join(path, ".git")); err == nil {
			return "", fmt.Errorf("refusing to remove config root inside a Git workspace: %s", clean)
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("inspect Git workspace at %s: %w", path, err)
		}
		if parent := filepath.Dir(path); parent == path {
			break
		}
	}
	marker := filepath.Join(clean, ".cm-root")
	info, err := os.Lstat(marker)
	if err != nil {
		return "", fmt.Errorf("refusing to remove config root without managed marker: %s: %w", clean, err)
	}
	if !info.Mode().IsRegular() || !configformat.IsManagedRoot(clean) {
		return "", fmt.Errorf("refusing to remove unmanaged config root: %s", clean)
	}
	if err := validateManagedConfigEntries(clean); err != nil {
		return "", err
	}
	return clean, nil
}

func unsafeConfigRootContains(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

var managedConfigDirectories = []string{
	"state", "logs", "instructions", "workspaces", "tunnels", "llm", "rules", "skills", "prompts", "managed-assets", "runtime", "browser",
}

var managedConfigFiles = []string{
	"tui-state.json", ".runtime-control.json", ".llm-providers.lock", "workspace-registry.mutation.lock", ".config-setting.lock",
	"executions.json", "background-deliveries.json", "telegram-topics.json", "telegram-approval-messages.json", "telegram-operation-messages.json",
}

var managedConfigStructuredStems = []string{"config", "tunnel", "workspaces", "upstream", "upstreams", "oauth"}
var managedConfigStructuredExtensions = []string{".json", ".yaml", ".yml", ".toml"}

func validateManagedConfigEntries(root string) error {
	check := func(relative string, directory bool) error {
		path := filepath.Join(root, relative)
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("inspect managed config entry %s: %w", path, err)
		}
		if info.Mode()&os.ModeSymlink != 0 || (directory && !info.IsDir()) || (!directory && !info.Mode().IsRegular()) {
			return fmt.Errorf("refusing to remove unexpected managed config entry: %s", path)
		}
		return nil
	}
	for _, name := range managedConfigDirectories {
		if err := check(name, true); err != nil {
			return err
		}
	}
	if err := check(filepath.Join("state", "secrets"), true); err != nil {
		return err
	}
	for _, name := range managedConfigFiles {
		if err := check(name, false); err != nil {
			return err
		}
	}
	for _, stem := range managedConfigStructuredStems {
		for _, extension := range managedConfigStructuredExtensions {
			if err := check(stem+extension, false); err != nil {
				return err
			}
		}
	}
	return nil
}

func removeOwnedConfigRootEntries(root string) error {
	for _, name := range managedConfigDirectories {
		if err := os.RemoveAll(filepath.Join(root, name)); err != nil {
			return err
		}
	}
	for _, name := range managedConfigFiles {
		if err := removeIfExists(filepath.Join(root, name)); err != nil {
			return err
		}
	}
	for _, stem := range managedConfigStructuredStems {
		for _, extension := range managedConfigStructuredExtensions {
			if err := removeIfExists(filepath.Join(root, stem+extension)); err != nil {
				return err
			}
		}
	}
	return nil
}

type ownedBrowserProfileResolver func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error)

func removeOwnedBrowserProfiles(ctx context.Context, root string, resolve ownedBrowserProfileResolver, beforeRemoval ...func() error) error {
	if resolve == nil {
		return errors.New("browser profile resolver is unavailable")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	profiles, err := resolve(ctx, browser.OwnedProfileOptions{StateRoot: root})
	if err != nil {
		return err
	}
	locks := make([]*browser.ProfileLock, 0, len(profiles))
	releaseLocks := func() error {
		var releaseErr error
		for _, lock := range locks {
			releaseErr = errors.Join(releaseErr, lock.Release())
		}
		locks = nil
		return releaseErr
	}
	for _, profile := range profiles {
		lock, ok, lockErr := browser.TryAcquireProfile(profile)
		if lockErr != nil {
			_ = releaseLocks()
			return lockErr
		}
		if !ok {
			_ = releaseLocks()
			return browser.ErrProfileBusy
		}
		locks = append(locks, lock)
	}
	if len(beforeRemoval) > 0 && beforeRemoval[0] != nil {
		if err := beforeRemoval[0](); err != nil {
			return errors.Join(err, releaseLocks())
		}
	}
	for _, profile := range profiles {
		if err := browser.RemoveProfile(profile); err != nil {
			_ = releaseLocks()
			return err
		}
	}
	if err := releaseLocks(); err != nil {
		return err
	}
	for _, profile := range profiles {
		lockPath := filepath.Clean(strings.TrimSpace(profile.LockPath))
		if lockPath == "." || lockPath == "" {
			continue
		}
		if err := os.Remove(lockPath); err != nil && !os.IsNotExist(err) {
			return err
		}
		if profile.Transport == browser.TransportWSLHost {
			browserDir := filepath.Dir(lockPath)
			_ = os.Remove(browserDir)
			_ = os.Remove(filepath.Dir(browserDir))
		}
	}
	return nil
}

func removeIfExists(path string) error {
	err := os.Remove(path)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

func MigrateLegacySecrets() error {
	return MigrateLegacySecretsContext(context.Background())
}

func MigrateLegacySecretsContext(ctx context.Context) error {
	span := tracepkg.Start(ctx, "CONFIG", "config.secrets.migrate", "Migrating legacy stored secrets")
	if _, err := LoadConfig(ctx); err != nil {
		span.FailMessage("Configuration secret migration failed", err, tracepkg.String("stage", "config"))
		return err
	}
	upstreamStore := upstream.NewStore(upstream.Path())
	if _, err := upstreamStore.Load(); err != nil {
		span.FailMessage("Configuration secret migration failed", err, tracepkg.String("stage", "upstream"), tracepkg.String("path", upstream.Path()))
		return err
	}
	if err := mcpoauth.NewStore(mcpoauth.Path()).Migrate(); err != nil {
		span.FailMessage("Configuration secret migration failed", err, tracepkg.String("stage", "oauth"), tracepkg.String("path", mcpoauth.Path()))
		return err
	}
	span.EndMessage("Legacy stored secrets migrated", tracepkg.String("upstream_path", upstream.Path()), tracepkg.String("oauth_path", mcpoauth.Path()))
	return nil
}

func MigrateSecretEnvelopes() (int, error) {
	return MigrateSecretEnvelopesContext(context.Background())
}

func MigrateSecretEnvelopesContext(ctx context.Context) (int, error) {
	root := config.RootPath()
	span := tracepkg.Start(ctx, "CONFIG", "config.secrets.envelope.migrate", "Migrating legacy secret files to encrypted JSON envelopes", tracepkg.String("root", root))
	if err := config.ValidateExistingRootState(root); err != nil {
		span.FailMessage("Secret envelope migration preflight failed", err, tracepkg.String("root", root))
		return 0, err
	}
	migrated, err := secretstore.New(root).MigrateLegacyFiles()
	if err != nil {
		span.FailMessage("Secret envelope migration failed", err, tracepkg.String("root", root))
		return 0, err
	}
	span.EndMessage("Legacy secret files migrated to encrypted JSON envelopes", tracepkg.String("root", root), tracepkg.Int("migrated", migrated))
	return migrated, nil
}

func LoadConfigOverview(ctx context.Context) (ConfigOverview, error) {
	source, err := config.Source()
	if err != nil {
		return ConfigOverview{}, err
	}
	cfg, err := config.Load()
	if err != nil {
		return ConfigOverview{}, err
	}
	persistedFingerprint, err := config.RuntimeFingerprint(cfg)
	if err != nil {
		return ConfigOverview{}, err
	}
	status, running, statusErr := RuntimeStatus(ctx)
	sync := ConfigRuntimeSync{State: ConfigRuntimeStopped, PersistedFingerprint: persistedFingerprint}
	if statusErr != nil {
		sync.State, sync.Error = ConfigRuntimeUnavailable, statusErr.Error()
	} else if running {
		sync.RuntimeFingerprint = strings.TrimSpace(status.ConfigFingerprint)
		switch {
		case sync.RuntimeFingerprint == "":
			sync.State = ConfigRuntimeUnavailable
			sync.Error = "running runtime does not expose configuration state"
		case sync.RuntimeFingerprint == sync.PersistedFingerprint:
			sync.State = ConfigRuntimeCurrent
		default:
			sync.State = ConfigRuntimePending
		}
	}
	return ConfigOverview{Config: cfg, Source: source, Root: config.RootPath(), RuntimeRunning: running, RuntimeSync: sync}, nil
}

func SetConfigField(ctx context.Context, key, raw string) (ConfigMutationResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	mutationSpan := tracepkg.Start(ctx, "CONFIG", "config.field.mutate", "Mutating configuration field", tracepkg.String("key", key))
	applied, err := NewSettingService().Apply(ctx, []SettingChange{{Key: key, Value: raw}})
	if err != nil {
		mutationSpan.FailMessage("Configuration field mutation failed", err, tracepkg.String("key", key))
		return ConfigMutationResult{}, err
	}
	mutationSpan.EndMessage("Configuration field mutated", tracepkg.String("key", key), tracepkg.Bool("runtime_reloaded", applied.RuntimeReloaded))
	return ConfigMutationResult{Config: applied.Config, RuntimeReloaded: applied.RuntimeReloaded}, nil
}

func VerifyConfig() (config.VerifyResult, error) { return VerifyConfigContext(context.Background()) }

func VerifyConfigContext(ctx context.Context) (config.VerifyResult, error) {
	span := tracepkg.Start(ctx, "CONFIG", "config.verify", "Verifying configuration and state", tracepkg.String("root", config.RootPath()))
	result, err := config.Verify()
	if err != nil {
		span.FailMessage("Configuration verification failed", err, tracepkg.String("root", config.RootPath()))
		return config.VerifyResult{}, err
	}
	span.EndMessage("Configuration and state verified", tracepkg.String("root", config.RootPath()), tracepkg.String("format", string(result.Format)), tracepkg.Int("files", result.Files))
	return result, nil
}

func ExportConfig(destination string, force bool) (configbundle.ExportResult, error) {
	return ExportConfigContext(context.Background(), destination, force)
}

func ExportConfigContext(ctx context.Context, destination string, force bool) (configbundle.ExportResult, error) {
	span := tracepkg.Start(ctx, "CONFIG", "config.export", "Exporting portable configuration envelope", tracepkg.String("source_root", config.RootPath()), tracepkg.String("destination", destination), tracepkg.Bool("force", force))
	result, err := configbundle.Export(config.RootPath(), destination, configbundle.ExportOptions{Force: force})
	if err != nil {
		span.FailMessage("Configuration envelope export failed", err, tracepkg.String("destination", destination))
		return configbundle.ExportResult{}, err
	}
	span.EndMessage("Configuration envelope exported", tracepkg.String("destination", result.Path), tracepkg.Int("files", result.Files), tracepkg.Int("skipped_files", result.SkippedFiles), tracepkg.String("source_platform", result.Source.OS+"/"+result.Source.Arch))
	return result, nil
}

func ImportConfig(ctx context.Context, source string, force bool) (configbundle.ImportResult, error) {
	span := tracepkg.Start(ctx, "CONFIG", "config.import", "Importing portable configuration envelope", tracepkg.String("source", source), tracepkg.String("destination_root", config.RootPath()), tracepkg.Bool("force", force))
	running, err := RuntimeRunning(ctx)
	if err != nil {
		span.FailMessage("Configuration envelope import runtime check failed", err)
		return configbundle.ImportResult{}, err
	}
	if running {
		err := ErrRuntimeImportActive
		span.FailMessage("Configuration envelope import refused", err, tracepkg.Bool("runtime_running", true))
		return configbundle.ImportResult{}, err
	}
	result, err := configbundle.Import(config.RootPath(), source, configbundle.ImportOptions{Force: force})
	if err != nil {
		span.FailMessage("Configuration envelope import failed", err, tracepkg.String("source", source))
		return configbundle.ImportResult{}, err
	}
	span.EndMessage("Configuration envelope imported", tracepkg.String("source", source), tracepkg.String("destination_root", config.RootPath()), tracepkg.Int("files", result.Files), tracepkg.Int("skipped_paths", result.SkippedPaths), tracepkg.Int("skipped_files", result.SkippedFiles), tracepkg.Bool("backup_created", result.BackupPath != ""), tracepkg.String("source_platform", result.Source.OS+"/"+result.Source.Arch), tracepkg.String("target_platform", result.Target.OS+"/"+result.Target.Arch))
	return result, nil
}

func reloadConfig(ctx context.Context) (configReloadResult, error) {
	var result configReloadResult
	state, err := runtimecontrol.Request(ctx, http.MethodPost, "/reload", nil, &result)
	if err != nil {
		return configReloadResult{}, err
	}
	if err := runtimecontrol.ValidatePID(ctx, state.PID, result.PID, "reload"); err != nil {
		return configReloadResult{}, err
	}
	return result, nil
}

func reloadPersistedConfigIfRunning(ctx context.Context) (configReloadResult, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	span := tracepkg.Start(ctx, "CONFIG", "config.runtime.reload", "Reloading persisted configuration into runtime")
	result, err := reloadConfig(ctx)
	if err != nil {
		if runtimecontrol.IsUnavailable(err) {
			span.EndMessage("Runtime reload skipped", tracepkg.Bool("runtime_running", false), tracepkg.Bool("runtime_reloaded", false))
			return configReloadResult{}, false, nil
		}
		span.FailMessage("Runtime configuration reload failed", err)
		return configReloadResult{}, false, err
	}
	span.EndMessage("Runtime configuration reloaded", tracepkg.Bool("runtime_running", true), tracepkg.Bool("runtime_reloaded", true), tracepkg.Int("pid", result.PID), tracepkg.Bool("network_restarted", result.NetworkRestarted), tracepkg.Bool("server_enabled", result.ServerEnabled), tracepkg.Int("server_port", result.ServerPort), tracepkg.String("exposure", string(result.Exposure)))
	return result, true, nil
}

func saveConfigMutation(ctx context.Context, _ config.Config, next config.Config, saveOverride ...func(config.Config) error) (configReloadResult, bool, error) {
	return persistConfigAndReload(ctx, next, saveOverride...)
}

func saveConfigMutationWithoutRollback(ctx context.Context, next config.Config, saveOverride ...func(config.Config) error) (configReloadResult, bool, error) {
	return persistConfigAndReload(ctx, next, saveOverride...)
}

func persistConfigAndReload(ctx context.Context, next config.Config, saveOverride ...func(config.Config) error) (configReloadResult, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	source, _ := config.Source()
	persistSpan := tracepkg.Start(ctx, "CONFIG", "config.persist", "Persisting configuration", tracepkg.String("path", source.Path), tracepkg.String("format", string(source.Format)), tracepkg.Bool("atomic", true), tracepkg.Bool("rollback", false))
	save := config.Save
	if len(saveOverride) > 0 && saveOverride[0] != nil {
		save = saveOverride[0]
	}
	if err := save(next); err != nil {
		persistSpan.FailMessage("Configuration persistence failed", err)
		return configReloadResult{}, false, errors.Join(fmt.Errorf("persist configuration: %w", err), ErrConfigReconciliationRequired)
	}
	persistFields := []tracepkg.Field{tracepkg.String("path", source.Path), tracepkg.String("format", string(source.Format))}
	if info, statErr := os.Stat(source.Path); statErr == nil {
		persistFields = append(persistFields, tracepkg.Int64("bytes", info.Size()))
	}
	if fingerprint, fingerprintErr := config.RuntimeFingerprint(next); fingerprintErr == nil {
		persistFields = append(persistFields, tracepkg.String("fingerprint", fingerprint))
	}
	persistSpan.EndMessage("Configuration persisted", persistFields...)
	result, reloaded, err := reloadPersistedConfigIfRunning(ctx)
	if err == nil {
		return result, reloaded, nil
	}
	return configReloadResult{}, false, errors.Join(
		fmt.Errorf("reload running configuration: %w", err),
		ErrConfigReconciliationRequired,
	)
}

func loadConfigTraced(ctx context.Context, name, message string) (config.Config, configformat.Source, error) {
	return loadConfigWithTracedLoader(ctx, name, message, config.Load)
}

func LoadConfig(ctx context.Context) (config.Config, error) {
	cfg, _, err := loadConfigTraced(ctx, "config.load", "Loading configuration")
	return cfg, err
}

func ConfigSource(ctx context.Context) (configformat.Source, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	span := tracepkg.Start(ctx, "CONFIG", "config.source.inspect", "Inspecting active configuration source", tracepkg.String("root", config.RootPath()))
	source, err := config.Source()
	if err != nil {
		span.FailMessage("Active configuration source inspection failed", err, tracepkg.String("root", config.RootPath()))
		return configformat.Source{}, err
	}
	fields := []tracepkg.Field{tracepkg.String("root", config.RootPath()), tracepkg.String("path", source.Path), tracepkg.String("format", string(source.Format)), tracepkg.Bool("exists", source.Exists)}
	if info, statErr := os.Stat(source.Path); statErr == nil {
		fields = append(fields, tracepkg.Int64("bytes", info.Size()))
	}
	span.EndMessage("Active configuration source inspected", fields...)
	return source, nil
}

func loadConfigWithTracedLoader(ctx context.Context, name, message string, load func() (config.Config, error)) (config.Config, configformat.Source, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if load == nil {
		load = config.Load
	}
	sourceSpan := tracepkg.Start(ctx, "CONFIG", "config.source.resolve", "Resolving configuration source", tracepkg.String("root", config.RootPath()))
	source, err := config.Source()
	if err != nil {
		sourceSpan.FailMessage("Configuration source resolution failed", err)
		return config.Config{}, configformat.Source{}, err
	}
	sourceSpan.EndMessage("Configuration source resolved", tracepkg.String("path", source.Path), tracepkg.String("format", string(source.Format)), tracepkg.Bool("exists", source.Exists))
	span := tracepkg.Start(ctx, "CONFIG", name, message, tracepkg.String("path", source.Path), tracepkg.String("format", string(source.Format)), tracepkg.Bool("exists", source.Exists))
	cfg, err := load()
	if err != nil {
		span.FailMessage(message+" failed", err)
		return config.Config{}, source, err
	}
	fields := []tracepkg.Field{tracepkg.String("path", source.Path), tracepkg.String("format", string(source.Format))}
	if info, statErr := os.Stat(source.Path); statErr == nil {
		fields = append(fields, tracepkg.Int64("bytes", info.Size()))
	}
	span.EndMessage(message+" completed", fields...)
	return cfg, source, nil
}

func ReloadWorkspaces(ctx context.Context) (runtimecontrol.WorkspaceReloadResult, bool, error) {
	var result runtimecontrol.WorkspaceReloadResult
	state, err := runtimecontrol.Request(ctx, http.MethodPost, "/workspaces/reload", nil, &result)
	if err != nil {
		if runtimecontrol.IsUnavailable(err) {
			return runtimecontrol.WorkspaceReloadResult{}, false, nil
		}
		return runtimecontrol.WorkspaceReloadResult{}, true, err
	}
	if err := runtimecontrol.ValidatePID(ctx, state.PID, result.PID, "workspaces-reload"); err != nil {
		return runtimecontrol.WorkspaceReloadResult{}, true, err
	}
	return result, true, nil
}

func RuntimeRunning(ctx context.Context) (bool, error) {
	var status struct {
		PID int `json:"pid"`
	}
	state, err := runtimecontrol.Request(ctx, http.MethodGet, "/status", nil, &status)
	if err != nil {
		if runtimecontrol.IsUnavailable(err) {
			return false, nil
		}
		return false, err
	}
	if err := runtimecontrol.ValidatePID(ctx, state.PID, status.PID, "status"); err != nil {
		return false, err
	}
	return true, nil
}

func ConfigOperationNotice(reloaded bool) string {
	if reloaded {
		return "Saved and applied to the running runtime."
	}
	return "Saved. The next runtime start will use this configuration."
}

func ConfigFieldGuidance(key string) string {
	spec, ok := config.FieldByKey(strings.TrimSpace(key))
	if !ok {
		return ""
	}
	return spec.Guidance
}
