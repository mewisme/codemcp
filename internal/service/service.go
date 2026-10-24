package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	tracepkg "go.mewis.me/codemcp/internal/trace"
)

type Scope string

const (
	ScopeUser   Scope = "user"
	ScopeSystem Scope = "system"
)

type Account struct {
	Username string
	UID      string
	GID      string
	HomeDir  string
}

type Spec struct {
	ID              string
	Scope           Scope
	ConfigRoot      string
	Binary          string
	EnvironmentHash string
	Account         Account
}

type Status struct {
	Installed           bool
	Running             bool
	PID                 int
	Backend             string
	RuntimeStateUnknown bool
}

type Manager interface {
	Backend() string
	DefinitionMatches(Spec) (bool, error)
	Install(Spec) error
	Start(Spec) error
	Stop(Spec) error
	Uninstall(Spec) error
	Status(Spec) (Status, error)
}

func NewSpec(configRoot, binary string, scope Scope, account Account) (Spec, error) {
	return newSpecObserver(nil, configRoot, binary, scope, account)
}

func NewSpecContext(ctx context.Context, configRoot, binary string, scope Scope, account Account) (Spec, error) {
	return newSpecObserver(tracepkg.ObserverFromContext(ctx), configRoot, binary, scope, account)
}

func newSpecObserver(observer tracepkg.Observer, configRoot, binary string, scope Scope, account Account) (Spec, error) {
	span := tracepkg.StartObserver(observer, "SERVICE", "service.spec.resolve", "Resolving managed service specification", tracepkg.String("scope", string(scope)), tracepkg.String("config_root", configRoot), tracepkg.String("binary", binary), tracepkg.String("account", account.Username))
	if strings.TrimSpace(configRoot) == "" {
		err := errors.New("service config root is required")
		span.FailMessage("Managed service specification resolution failed", err)
		return Spec{}, err
	}
	absoluteRoot, err := filepath.Abs(configRoot)
	if err != nil {
		span.FailMessage("Managed service config root resolution failed", err)
		return Spec{}, err
	}
	binary, err = StableBinaryPath(binary)
	if err != nil {
		span.FailMessage("Managed service binary resolution failed", err)
		return Spec{}, err
	}
	spec := Spec{ID: ID(filepath.Clean(absoluteRoot), scope), Scope: scope, ConfigRoot: filepath.Clean(absoluteRoot), Binary: binary, Account: account}
	span.EndMessage("Managed service specification resolved", tracepkg.String("service", spec.ID), tracepkg.String("scope", string(spec.Scope)), tracepkg.String("config_root", spec.ConfigRoot), tracepkg.String("binary", spec.Binary), tracepkg.String("account", spec.Account.Username))
	return spec, nil
}

func InvokingAccountContext(ctx context.Context, scope Scope) (Account, error) {
	span := tracepkg.Start(ctx, "SERVICE", "service.account.resolve", "Resolving invoking account", tracepkg.String("scope", string(scope)))
	account, err := InvokingAccount(scope)
	if err != nil {
		span.FailMessage("Invoking account resolution failed", err)
		return Account{}, err
	}
	span.EndMessage("Invoking account resolved", tracepkg.String("scope", string(scope)), tracepkg.String("account", account.Username), tracepkg.String("home", account.HomeDir), tracepkg.String("uid", account.UID), tracepkg.String("gid", account.GID))
	return account, nil
}

func ID(configRoot string, scope Scope) string {
	sum := sha256.Sum256([]byte(filepath.Clean(configRoot)))
	return "cm-" + string(scope) + "-" + hex.EncodeToString(sum[:6])
}

func StableBinaryPath(value string) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		value = os.Args[0]
	}
	if filepath.IsAbs(value) {
		return filepath.Clean(value), nil
	}
	resolved, err := exec.LookPath(value)
	if err != nil {
		return "", err
	}
	absolute, err := filepath.Abs(resolved)
	if err != nil {
		return "", err
	}
	return filepath.Clean(absolute), nil
}

func PrepareManagedBinary(configRoot, value string) (string, error) {
	return prepareManagedBinaryObserver(nil, configRoot, value)
}

func PrepareManagedBinaryContext(ctx context.Context, configRoot, value string) (string, error) {
	return prepareManagedBinaryObserver(tracepkg.ObserverFromContext(ctx), configRoot, value)
}

func prepareManagedBinaryObserver(observer tracepkg.Observer, configRoot, value string) (string, error) {
	span := tracepkg.StartObserver(observer, "SERVICE", "service.binary.prepare", "Preparing managed service binary", tracepkg.String("requested_binary", value), tracepkg.String("config_root", configRoot))
	binary, err := StableBinaryPath(value)
	if err != nil {
		span.FailMessage("Managed service binary resolution failed", err)
		return "", err
	}
	if !transientGoBuildBinary(binary) {
		span.EndMessage("Managed service binary resolved", tracepkg.String("source", binary), tracepkg.String("destination", binary), tracepkg.Bool("transient", false), tracepkg.Bool("reused", true))
		return binary, nil
	}
	if strings.TrimSpace(configRoot) == "" {
		err := errors.New("service config root is required")
		span.FailMessage("Managed service binary preparation failed", err, tracepkg.String("source", binary), tracepkg.Bool("transient", true))
		return "", err
	}
	sourceRoot, _ := discoverCodeMCPSourceRoot()
	destination, reused, err := stageGoRunBinary(configRoot, binary, filepath.Base(binary), sourceRoot)
	if err != nil {
		span.FailMessage("Managed service binary staging failed", err, tracepkg.String("source", binary), tracepkg.Bool("transient", true))
		return "", err
	}
	fields := []tracepkg.Field{
		tracepkg.String("source", binary),
		tracepkg.String("destination", destination),
		tracepkg.Bool("transient", true),
		tracepkg.Bool("reused", reused),
		tracepkg.Bool("atomic", !reused),
	}
	if info, statErr := os.Stat(destination); statErr == nil {
		fields = append(fields, tracepkg.Int64("bytes", info.Size()))
	}
	if reused {
		span.EndMessage("Managed service binary reused", fields...)
	} else {
		span.EndMessage("Managed service binary prepared", fields...)
	}
	return destination, nil
}

func stageGoRunBinary(configRoot, binary, name, sourceRoot string) (string, bool, error) {
	hash, err := fileSHA256(binary)
	if err != nil {
		return "", false, err
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = filepath.Base(binary)
	}
	if name != filepath.Base(name) || name == "." || name == ".." {
		return "", false, fmt.Errorf("invalid staged development binary name: %q", name)
	}
	if strings.TrimSpace(configRoot) == "" {
		return "", false, errors.New("service config root is required")
	}
	configRoot = filepath.Clean(configRoot)
	acceptedRoot, err := os.Lstat(configRoot)
	if err != nil {
		return "", false, err
	}
	if acceptedRoot.Mode()&os.ModeType != os.ModeDir {
		return "", false, fmt.Errorf("staged development config root is not a real directory: %s", configRoot)
	}
	root, err := os.OpenRoot(configRoot)
	if err != nil {
		return "", false, err
	}
	defer root.Close()
	if err := validateGoRunStageRoot(configRoot, root, acceptedRoot); err != nil {
		return "", false, err
	}
	relative := filepath.Join("runtime", "bin", "go-run", hash[:16], name)
	destination := filepath.Join(configRoot, relative)
	exists, err := validateGoRunStagePath(root, relative)
	if err != nil {
		return "", false, err
	}
	if sourceRoot != "" {
		if _, err := validateGoRunStagePath(root, filepath.Join("runtime", "bin", "go-run", "source-root")); err != nil {
			return "", false, err
		}
	}
	if exists {
		if err := verifyStagedGoRunBinary(root, relative, hash); err != nil {
			return "", false, err
		}
		if sourceRoot != "" {
			if err := saveStagedGoRunSourceRoot(root, sourceRoot); err != nil {
				return "", false, err
			}
		}
		if err := validateGoRunStageRoot(configRoot, root, acceptedRoot); err != nil {
			return "", false, err
		}
		return filepath.Clean(destination), true, nil
	}
	if err := root.MkdirAll(filepath.Dir(relative), 0700); err != nil {
		return "", false, err
	}
	if _, err := validateGoRunStagePath(root, relative); err != nil {
		return "", false, err
	}
	if err := copyExecutableAtomic(root, binary, relative); err != nil {
		return "", false, err
	}
	if err := verifyStagedGoRunBinary(root, relative, hash); err != nil {
		return "", false, err
	}
	if sourceRoot != "" {
		if err := saveStagedGoRunSourceRoot(root, sourceRoot); err != nil {
			return "", false, err
		}
	}
	if err := validateGoRunStageRoot(configRoot, root, acceptedRoot); err != nil {
		return "", false, err
	}
	return filepath.Clean(destination), false, nil
}

func validateGoRunStageRoot(configRoot string, root *os.Root, accepted os.FileInfo) error {
	opened, err := root.Stat(".")
	if err != nil {
		return err
	}
	current, err := os.Lstat(configRoot)
	if err != nil {
		return err
	}
	if current.Mode()&os.ModeType != os.ModeDir || !os.SameFile(accepted, opened) || !os.SameFile(opened, current) {
		return fmt.Errorf("staged development config root changed or is not a real directory: %s", configRoot)
	}
	return nil
}

func validateGoRunStagePath(root *os.Root, relative string) (bool, error) {
	parent := filepath.Dir(relative)
	paths := []string{}
	for parent != "." {
		paths = append(paths, parent)
		parent = filepath.Dir(parent)
	}
	for index := len(paths) - 1; index >= 0; index-- {
		info, err := root.Lstat(paths[index])
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		if info.Mode()&os.ModeType != os.ModeDir {
			return false, fmt.Errorf("staged development directory is not a real directory: %s", paths[index])
		}
	}
	info, err := root.Lstat(relative)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() {
		return false, fmt.Errorf("staged development target is not a regular file: %s", relative)
	}
	return true, nil
}

func verifyStagedGoRunBinary(root *os.Root, path, expectedHash string) error {
	info, err := root.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("staged development binary is not a regular file: %s", path)
	}
	file, err := root.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	if info, err := file.Stat(); err != nil {
		return err
	} else if !info.Mode().IsRegular() {
		return fmt.Errorf("staged development binary is not a regular file: %s", path)
	}
	digest := sha256.New()
	if _, err := io.Copy(digest, file); err != nil {
		return err
	}
	actualHash := hex.EncodeToString(digest.Sum(nil))
	if actualHash != expectedHash {
		return fmt.Errorf("staged development binary content does not match its hashed path: %s", path)
	}
	return nil
}

func transientGoBuildBinary(path string) bool {
	for _, part := range strings.FieldsFunc(filepath.Clean(path), func(r rune) bool { return r == '/' || r == '\\' }) {
		if strings.HasPrefix(strings.ToLower(part), "go-build") {
			return true
		}
	}
	return false
}

func fileSHA256(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func copyExecutableAtomic(root *os.Root, source, destination string) error {
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return fmt.Errorf("managed service binary is a directory: %s", source)
	}
	temp, tempPath, err := createStagedTemporaryFile(root, filepath.Dir(destination), ".cm-bin-", 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tempPath)
	sourceFile, err := os.Open(source)
	if err != nil {
		_ = temp.Close()
		return err
	}
	_, copyErr := io.Copy(temp, sourceFile)
	closeSourceErr := sourceFile.Close()
	if copyErr != nil {
		_ = temp.Close()
		return copyErr
	}
	if closeSourceErr != nil {
		_ = temp.Close()
		return closeSourceErr
	}
	mode := info.Mode().Perm()
	if mode&0111 == 0 {
		mode |= 0700
	}
	if err := temp.Chmod(mode); err != nil {
		_ = temp.Close()
		return err
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	if err := root.Rename(tempPath, destination); err != nil {
		if _, statErr := root.Lstat(destination); statErr == nil {
			return nil
		}
		return err
	}
	return nil
}

func createStagedTemporaryFile(root *os.Root, directory, prefix string, mode os.FileMode) (*os.File, string, error) {
	for attempt := 0; attempt < 10; attempt++ {
		var nonce [16]byte
		if _, err := rand.Read(nonce[:]); err != nil {
			return nil, "", err
		}
		path := filepath.Join(directory, prefix+hex.EncodeToString(nonce[:]))
		file, err := root.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		return file, path, err
	}
	return nil, "", errors.New("cannot create unique staged development temporary file")
}

func saveStagedGoRunSourceRoot(root *os.Root, sourceRoot string) error {
	sourceRoot = filepath.Clean(strings.TrimSpace(sourceRoot))
	if !validCodeMCPSourceRoot(sourceRoot) {
		return fmt.Errorf("invalid CodeMCP development source root %q", sourceRoot)
	}
	path := filepath.Join("runtime", "bin", "go-run", "source-root")
	temp, tempPath, err := createStagedTemporaryFile(root, filepath.Dir(path), ".cm-source-", 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tempPath)
	if _, err := io.WriteString(temp, sourceRoot+"\n"); err != nil {
		_ = temp.Close()
		return err
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	return root.Rename(tempPath, path)
}

func Args(spec Spec) []string {
	return []string{"--config-dir", spec.ConfigRoot, "_service", "run", "--service-id", spec.ID, "--service-scope", string(spec.Scope), "--service-environment-hash", spec.EnvironmentHash}
}
