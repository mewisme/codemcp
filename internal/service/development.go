package service

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"

	tracepkg "go.mewis.me/codemcp/internal/trace"
)

const codeMCPModulePath = "go.mewis.me/codemcp"

var (
	developmentLookPath = exec.LookPath
	developmentCommand  = runDevelopmentCommand
)

func PrepareManagedRestartBinaryContext(ctx context.Context, configRoot, value string) (string, error) {
	binary, err := StableBinaryPath(value)
	if err != nil {
		return "", err
	}
	sourceRoot, development, err := goRunDevelopmentSource(configRoot, binary)
	if err != nil {
		return "", err
	}
	if !development {
		return PrepareManagedBinaryContext(ctx, configRoot, binary)
	}
	if sourceRoot == "" {
		return "", errors.New("go-run development source root is unavailable; run restart once from the CodeMCP source tree")
	}
	return buildGoRunDevelopmentBinary(ctx, configRoot, binary, sourceRoot)
}

func IsGoRunDevelopmentBinary(configRoot, value string) bool {
	binary, err := StableBinaryPath(value)
	if err != nil {
		return false
	}
	if transientGoBuildBinary(binary) {
		return true
	}
	return stagedGoRunBinary(configRoot, binary)
}

func goRunDevelopmentSource(configRoot, binary string) (string, bool, error) {
	if transientGoBuildBinary(binary) {
		if root, ok := discoverCodeMCPSourceRoot(); ok {
			return root, true, nil
		}
		return "", true, nil
	}
	if !stagedGoRunBinary(configRoot, binary) {
		return "", false, nil
	}
	root, err := loadGoRunSourceRoot(configRoot)
	if err == nil {
		return root, true, nil
	}
	if root, ok := discoverCodeMCPSourceRoot(); ok {
		if persistErr := saveGoRunSourceRoot(configRoot, root); persistErr != nil {
			return "", true, persistErr
		}
		return root, true, nil
	}
	if os.IsNotExist(errors.Unwrap(err)) || os.IsNotExist(err) {
		return "", true, nil
	}
	return "", true, err
}

func stagedGoRunBinary(configRoot, binary string) bool {
	if strings.TrimSpace(configRoot) == "" || strings.TrimSpace(binary) == "" {
		return false
	}
	root := filepath.Clean(filepath.Join(configRoot, "runtime", "bin", "go-run"))
	rel, err := filepath.Rel(root, filepath.Clean(binary))
	if err != nil || rel == "." || rel == "" {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func goRunSourceRootPath(configRoot string) string {
	return filepath.Join(configRoot, goRunSourceRootRelativePath())
}

func saveGoRunSourceRoot(configRoot, root string) error {
	root = filepath.Clean(strings.TrimSpace(root))
	if !validCodeMCPSourceRoot(root) {
		return fmt.Errorf("invalid CodeMCP development source root %q", root)
	}
	stagingRoot, accepted, err := openGoRunStagingRoot(configRoot)
	if err != nil {
		return err
	}
	defer stagingRoot.Close()
	if _, err := validateGoRunStagePath(stagingRoot, goRunSourceRootRelativePath()); err != nil {
		return err
	}
	if err := saveStagedGoRunSourceRoot(stagingRoot, root); err != nil {
		return err
	}
	return validateGoRunStageRoot(filepath.Clean(configRoot), stagingRoot, accepted)
}

func loadGoRunSourceRoot(configRoot string) (string, error) {
	stagingRoot, accepted, err := openGoRunStagingRoot(configRoot)
	if err != nil {
		return "", err
	}
	defer stagingRoot.Close()
	if _, err := validateGoRunStagePath(stagingRoot, goRunSourceRootRelativePath()); err != nil {
		return "", err
	}
	file, err := stagingRoot.Open(goRunSourceRootRelativePath())
	if err != nil {
		return "", err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 4097))
	if err != nil {
		return "", err
	}
	if len(data) > 4096 {
		return "", errors.New("stored CodeMCP development source root is too long")
	}
	root := filepath.Clean(strings.TrimSpace(string(data)))
	if !validCodeMCPSourceRoot(root) {
		return "", fmt.Errorf("stored CodeMCP development source root is invalid: %s", root)
	}
	if err := validateGoRunStageRoot(filepath.Clean(configRoot), stagingRoot, accepted); err != nil {
		return "", err
	}
	return root, nil
}

func goRunSourceRootRelativePath() string {
	return filepath.Join("runtime", "bin", "go-run", "source-root")
}

func openGoRunStagingRoot(configRoot string) (*os.Root, os.FileInfo, error) {
	configRoot = filepath.Clean(configRoot)
	accepted, err := os.Lstat(configRoot)
	if err != nil {
		return nil, nil, err
	}
	if accepted.Mode()&os.ModeType != os.ModeDir {
		return nil, nil, fmt.Errorf("staged development config root is not a real directory: %s", configRoot)
	}
	root, err := os.OpenRoot(configRoot)
	if err != nil {
		return nil, nil, err
	}
	if err := validateGoRunStageRoot(configRoot, root, accepted); err != nil {
		root.Close()
		return nil, nil, err
	}
	return root, accepted, nil
}

func discoverCodeMCPSourceRoot() (string, bool) {
	candidates := []string{}
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates, cwd)
	}
	if pwd := strings.TrimSpace(os.Getenv("PWD")); pwd != "" {
		candidates = append(candidates, pwd)
	}
	seen := map[string]bool{}
	for _, candidate := range candidates {
		current, err := filepath.Abs(candidate)
		if err != nil {
			continue
		}
		for {
			current = filepath.Clean(current)
			if !seen[current] {
				seen[current] = true
				if validCodeMCPSourceRoot(current) {
					return current, true
				}
			}
			parent := filepath.Dir(current)
			if parent == current {
				break
			}
			current = parent
		}
	}
	return "", false
}

func validCodeMCPSourceRoot(root string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
	data, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		return false
	}
	module := ""
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "module ") {
			module = strings.TrimSpace(strings.TrimPrefix(line, "module "))
			break
		}
	}
	if module != codeMCPModulePath {
		return false
	}
	info, err := os.Stat(filepath.Join(root, "desktop", "package.json"))
	return err == nil && !info.IsDir()
}

func buildGoRunDevelopmentBinary(ctx context.Context, configRoot, currentBinary, sourceRoot string) (string, error) {
	span := tracepkg.Start(ctx, "SERVICE", "service.development.build", "Preparing development runtime build", tracepkg.String("source_root", sourceRoot))
	tempPath, cleanup, err := createGoRunBuildOutputPath(configRoot)
	if err != nil {
		span.FailMessage("Development build directory preparation failed", err)
		return "", err
	}
	defer cleanup()
	if err := buildDevelopmentFrontend(ctx, sourceRoot); err != nil {
		span.FailMessage("Development frontend build failed", err)
		return "", err
	}

	args := []string{"build", "-trimpath", "-o", tempPath}
	args = append(args, currentBuildFlags()...)
	args = append(args, ".")
	if output, err := developmentCommand(ctx, sourceRoot, "go", args...); err != nil {
		err = commandBuildError("go build", output, err)
		span.FailMessage("Development Go build failed", err)
		return "", err
	}

	name := filepath.Base(currentBinary)
	if name == "." || name == string(filepath.Separator) || name == "" {
		name = "cm"
		if runtime.GOOS == "windows" {
			name += ".exe"
		}
	}
	prepared, _, err := stageGoRunBinary(configRoot, tempPath, name, sourceRoot)
	if err != nil {
		span.FailMessage("Development runtime staging failed", err)
		return "", err
	}
	span.EndMessage("Development runtime build prepared", tracepkg.String("binary", prepared))
	return prepared, nil
}

func createGoRunBuildOutputPath(configRoot string) (string, func(), error) {
	stagingRoot, accepted, err := openGoRunStagingRoot(configRoot)
	if err != nil {
		return "", nil, err
	}
	defer stagingRoot.Close()
	buildDir := filepath.Join("runtime", "bin", "go-run", ".build")
	if _, err := validateGoRunStagePath(stagingRoot, filepath.Join(buildDir, "cm-build")); err != nil {
		return "", nil, err
	}
	if err := validateGoRunStageRoot(filepath.Clean(configRoot), stagingRoot, accepted); err != nil {
		return "", nil, err
	}
	tempDir, err := os.MkdirTemp("", "cm-go-run-build-")
	if err != nil {
		return "", nil, err
	}
	configPhysical, configErr := filepath.EvalSymlinks(configRoot)
	tempPhysical, tempErr := filepath.EvalSymlinks(tempDir)
	if configErr != nil || tempErr != nil {
		_ = os.RemoveAll(tempDir)
		return "", nil, fmt.Errorf("verify independent build directory: config=%v temporary=%v", configErr, tempErr)
	}
	if relative, err := filepath.Rel(configPhysical, tempPhysical); err == nil && (relative == "." || relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))) {
		_ = os.RemoveAll(tempDir)
		return "", nil, errors.New("development build directory must be outside the managed config root")
	}
	name := "cm-build"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return filepath.Join(tempDir, name), func() { _ = os.RemoveAll(tempDir) }, nil
}

func buildDevelopmentFrontend(ctx context.Context, sourceRoot string) error {
	if pnpm, err := developmentLookPath("pnpm"); err == nil {
		output, runErr := developmentCommand(ctx, sourceRoot, pnpm, "--dir", "desktop", "build:embedded")
		if runErr != nil {
			return commandBuildError("pnpm embedded frontend build", output, runErr)
		}
		return nil
	}
	if npm, err := developmentLookPath("npm"); err == nil {
		output, runErr := developmentCommand(ctx, sourceRoot, npm, "--prefix", "desktop", "run", "build:embedded")
		if runErr != nil {
			return commandBuildError("npm embedded frontend build", output, runErr)
		}
		return nil
	}
	return errors.New("frontend build requires pnpm or npm in PATH")
}

func currentBuildFlags() []string {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return nil
	}
	flags := []string{}
	for _, setting := range info.Settings {
		switch setting.Key {
		case "-ldflags":
			if value := strings.TrimSpace(setting.Value); value != "" {
				flags = append(flags, "-ldflags", value)
			}
		case "-race":
			if setting.Value == "true" {
				flags = append(flags, "-race")
			}
		}
	}
	return flags
}

func runDevelopmentCommand(ctx context.Context, dir, name string, args ...string) (string, error) {
	command := exec.CommandContext(ctx, name, args...)
	command.Dir = dir
	output, err := command.CombinedOutput()
	return string(output), err
}

func commandBuildError(action, output string, err error) error {
	output = strings.TrimSpace(output)
	if len(output) > 2048 {
		output = output[len(output)-2048:]
	}
	if output == "" {
		return fmt.Errorf("%s: %w", action, err)
	}
	return fmt.Errorf("%s: %w: %s", action, err, output)
}
