package git

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const maxOutputBytes = 400_000

type boundedBuffer struct {
	data      []byte
	truncated bool
}

func (b *boundedBuffer) Write(data []byte) (int, error) {
	b.data = append(b.data, data...)
	if len(b.data) > maxOutputBytes {
		b.truncated = true
		b.data = append([]byte(nil), b.data[len(b.data)-maxOutputBytes:]...)
	}
	return len(data), nil
}

func (b *boundedBuffer) String() string {
	text := string(b.data)
	if b.truncated {
		return "[output truncated to last 400000 bytes]\n" + text
	}
	return text
}

type Result struct {
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	ExitCode int    `json:"exit_code"`
}

func Run(ctx context.Context, cwd string, args ...string) (Result, error) {
	return RunWithOptions(ctx, cwd, Options{}, args...)
}

// Options supplies only internally validated Git process inputs. Inherited
// GIT_* overrides are always discarded, including GIT_INDEX_FILE; a caller
// using an isolated index must pass its trusted path explicitly here.
type Options struct {
	Input     []byte
	IndexFile string
}

func RunWithOptions(ctx context.Context, cwd string, opts Options, args ...string) (Result, error) {
	// Hooks and external fsmonitor commands can execute repository-controlled
	// programs during otherwise ordinary Git reads and mutations. The managed
	// API uses noninteractive Git; users can run intentional hooks in a
	// separately approved shell workflow.
	gitArgs := append([]string{
		"-c", "core.hooksPath=" + os.DevNull,
		"-c", "core.fsmonitor=false",
	}, args...)
	cmd := exec.CommandContext(ctx, "git", gitArgs...)
	cmd.Dir = cwd
	cmd.Env = environment()
	if opts.IndexFile != "" {
		if !filepath.IsAbs(opts.IndexFile) {
			return Result{}, errors.New("git index override must be an absolute path")
		}
		cmd.Env = append(cmd.Env, "GIT_INDEX_FILE="+opts.IndexFile)
	}
	if opts.Input != nil {
		cmd.Stdin = bytes.NewReader(opts.Input)
	}
	var stdout, stderr boundedBuffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if ctxErr := ctx.Err(); ctxErr != nil {
		return Result{}, ctxErr
	}
	output := stdout.String()
	if !nulDelimited(args) {
		output = strings.TrimSpace(output)
	}
	result := Result{Stdout: output, Stderr: strings.TrimSpace(stderr.String()), ExitCode: 0}
	if err == nil {
		return result, nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		result.ExitCode = exitErr.ExitCode()
		return result, nil
	}
	if errors.Is(err, exec.ErrNotFound) {
		return Result{}, errors.New("git not found")
	}
	return Result{}, fmt.Errorf("run git: %w", err)
}

func nulDelimited(args []string) bool {
	for _, arg := range args {
		if arg == "-z" || arg == "--null" {
			return true
		}
	}
	return false
}

func OrThrowWithOptions(ctx context.Context, cwd string, opts Options, args ...string) (Result, error) {
	result, err := RunWithOptions(ctx, cwd, opts, args...)
	if err != nil {
		return Result{}, err
	}
	if result.ExitCode != 0 {
		detail := result.Stderr
		if detail == "" {
			detail = result.Stdout
		}
		if detail == "" {
			detail = fmt.Sprintf("git exited with code %d", result.ExitCode)
		}
		return Result{}, errors.New(detail)
	}
	return result, nil
}

func OrThrow(ctx context.Context, cwd string, args ...string) (Result, error) {
	result, err := Run(ctx, cwd, args...)
	if err != nil {
		return Result{}, err
	}
	if result.ExitCode != 0 {
		detail := result.Stderr
		if detail == "" {
			detail = result.Stdout
		}
		if detail == "" {
			detail = fmt.Sprintf("git exited with code %d", result.ExitCode)
		}
		return Result{}, errors.New(detail)
	}
	return result, nil
}

func environment() []string {
	values := map[string]string{}
	for _, entry := range os.Environ() {
		if index := strings.IndexByte(entry, '='); index >= 0 {
			key := entry[:index]
			upper := strings.ToUpper(key)
			if strings.HasPrefix(upper, "GIT_") || upper == "SSH_ASKPASS" || upper == "SSH_ASKPASS_REQUIRE" {
				continue
			}
			values[key] = entry[index+1:]
		}
	}
	values["PAGER"] = "cat"
	values["GIT_PAGER"] = "cat"
	values["GIT_TERMINAL_PROMPT"] = "0"
	values["NO_COLOR"] = "1"
	out := make([]string, 0, len(values))
	for key, value := range values {
		out = append(out, key+"="+value)
	}
	return out
}
