package tools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/integrations/caveman/readless"
	"go.mewis.me/codemcp/internal/workspace"
)

const (
	cavemanLocalInputBytes      = 1024 * 1024
	cavemanLocalDefaultMaxBytes = 8192
	cavemanLocalMaxBytes        = 64 * 1024
)

type cavemanLocalReadResult struct {
	Path             string `json:"path"`
	Mode             string `json:"mode"`
	SizeBytes        int    `json:"size_bytes"`
	SHA256           string `json:"sha256"`
	Summary          string `json:"summary"`
	PotentiallyLossy bool   `json:"potentially_lossy"`
	Complete         bool   `json:"complete"`
	OutputBytes      int    `json:"output_bytes"`
	Notice           string `json:"notice,omitempty"`
	RecoveryTool     string `json:"recovery_tool"`
}

func cavemanLocalReadEntry(workspaces *workspace.Manager) Entry {
	return integrationEntry("caveman_local_read", "Caveman Local Read Preview",
		"Opt-in local read-only preview of one regular file inside the registered workspace root. May omit content. Never replaces other tool results, stores copies, or calls remote services. Read the unchanged original path with read_text_file or read_file_base64 for full recovery.",
		`{"type":"object","properties":{"workspace_id":{"type":"string","minLength":1},"path":{"type":"string","minLength":1,"description":"Relative path within the registered workspace root; no symlinks, traversal, or secret filenames."},"mode":{"type":"string","enum":["auto","log","json","csv","yaml"],"default":"auto"},"max_bytes":{"type":"integer","minimum":1024,"maximum":65536,"default":8192,"description":"Maximum output bytes, not the maximum input file size. Input is limited to 1 MiB."}},"required":["workspace_id","path"],"additionalProperties":false}`,
		`{"type":"object","properties":{"path":{"type":"string"},"mode":{"type":"string","enum":["log","json","csv","yaml"]},"size_bytes":{"type":"integer"},"sha256":{"type":"string"},"summary":{"type":"string"},"potentially_lossy":{"type":"boolean"},"complete":{"type":"boolean"},"output_bytes":{"type":"integer"},"notice":{"type":"string"},"recovery_tool":{"type":"string"}},"required":["path","mode","size_bytes","sha256","summary","potentially_lossy","complete","output_bytes","recovery_tool"],"additionalProperties":false}`,
		RiskRead, func(_ context.Context, args map[string]any) (Result, error) {
			for key := range args {
				switch key {
				case "workspace_id", "path", "mode", "max_bytes":
				default:
					return Result{}, errors.New("unsupported caveman local read argument")
				}
			}
			item, err := workspaceFromArgs(workspaces, args)
			if err != nil {
				return Result{}, err
			}
			path, err := requiredString(args, "path")
			if err != nil {
				return Result{}, err
			}
			if err := validateCavemanLocalRelativePath(path); err != nil {
				return Result{}, err
			}
			mode, err := optionalEnum(args, "mode", "auto", "auto", "log", "json", "csv", "yaml")
			if err != nil {
				return Result{}, err
			}
			maxBytes, err := optionalInt(args, "max_bytes", cavemanLocalDefaultMaxBytes, 1024, cavemanLocalMaxBytes)
			if err != nil {
				return Result{}, err
			}
			absolute, err := workspaces.ResolvePath(item.ID, item.Path, path, true)
			if err != nil {
				return Result{}, fmt.Errorf("workspace path rejected: %w", err)
			}
			if !pathContains(item.Path, absolute) {
				return Result{}, errors.New("path must remain inside the registered workspace root")
			}
			rootInfo, err := os.Lstat(item.Path)
			if err != nil {
				return Result{}, err
			}
			if !rootInfo.IsDir() || rootInfo.Mode()&os.ModeSymlink != 0 {
				return Result{}, errors.New("registered workspace root must be a stable directory")
			}
			root, err := os.OpenRoot(item.Path)
			if err != nil {
				return Result{}, err
			}
			rooted := &rootedPath{root: root, relative: path, absolute: absolute}
			defer rooted.Close()
			openedRoot, err := root.Stat(".")
			if err != nil || !os.SameFile(rootInfo, openedRoot) {
				return Result{}, errors.New("registered workspace root changed during open")
			}
			data, err := readCavemanLocalRegularFile(rooted, (*os.Root).Open)
			if err != nil {
				return Result{}, err
			}
			if mode == "auto" {
				mode = cavemanLocalModeFromPath(path)
			}
			summary, err := readless.Summarize(data, mode, maxBytes)
			if err != nil {
				return Result{}, err
			}
			hash := sha256.Sum256(data)
			return JSONResult(cavemanLocalReadResult{
				Path: path, Mode: mode, SizeBytes: len(data), SHA256: hex.EncodeToString(hash[:]),
				Summary: summary.Text, PotentiallyLossy: !summary.Complete, Complete: summary.Complete,
				OutputBytes: summary.OutputBytes, Notice: summary.Notice, RecoveryTool: "read_text_file",
			}), nil
		})
}

func validateCavemanLocalRelativePath(path string) error {
	if !filepath.IsLocal(path) || filepath.IsAbs(path) || strings.ContainsAny(path, "\\:\r\n\x00") {
		return errors.New("path must be a workspace-relative local path without traversal")
	}
	for _, segment := range strings.Split(path, string(filepath.Separator)) {
		if segment == "" || segment == "." || segment == ".." {
			return errors.New("path traversal or empty path segment is not allowed")
		}
		if cavemanLocalSecretName(segment) {
			return errors.New("secret or protected filename is not eligible for caveman preview")
		}
	}
	return nil
}

func cavemanLocalSecretName(segment string) bool {
	name := strings.ToLower(segment)
	if strings.HasPrefix(name, ".env") || strings.HasPrefix(name, ".git") || strings.HasPrefix(name, ".cm") {
		return true
	}
	for _, fixed := range []string{".ssh", ".aws", ".config", ".kube", ".gnupg", ".netrc", ".npmrc", ".pypirc", ".docker", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "authorized_keys", "known_hosts"} {
		if name == fixed {
			return true
		}
	}
	for _, ext := range []string{".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx", ".age", ".gpg"} {
		if strings.HasSuffix(name, ext) {
			return true
		}
	}
	for _, part := range strings.FieldsFunc(name, func(r rune) bool { return r == '.' || r == '_' || r == '-' || r == ' ' }) {
		switch part {
		case "env", "secret", "secrets", "token", "tokens", "password", "passwd", "credential", "credentials", "private", "apikey", "keypair", "key", "keys":
			return true
		}
	}
	return false
}

func verifyCavemanLocalNoSymlinks(dir *os.Root, relative string) (os.FileInfo, error) {
	parts := strings.Split(relative, string(filepath.Separator))
	var last os.FileInfo
	for i := range parts {
		info, err := dir.Lstat(filepath.Join(parts[:i+1]...))
		if err != nil {
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, errors.New("symlink paths are not eligible for caveman preview")
		}
		if i < len(parts)-1 && !info.IsDir() {
			return nil, errors.New("non-directory component in caveman local path")
		}
		if i == len(parts)-1 && !info.Mode().IsRegular() {
			return nil, errors.New("caveman local read requires a regular file")
		}
		last = info
	}
	return last, nil
}

func readCavemanLocalRegularFile(path *rootedPath, openFile func(*os.Root, string) (*os.File, error)) ([]byte, error) {
	parts := strings.Split(path.relative, string(filepath.Separator))
	dir := path.root
	for _, part := range parts[:len(parts)-1] {
		approved, err := dir.Lstat(part)
		if err != nil {
			return nil, err
		}
		if !approved.IsDir() || approved.Mode()&os.ModeSymlink != 0 {
			return nil, errors.New("symlink or non-directory component in caveman local path")
		}
		next, err := dir.OpenRoot(part)
		if err != nil {
			return nil, err
		}
		opened, err := next.Stat(".")
		if err != nil || !os.SameFile(approved, opened) {
			_ = next.Close()
			return nil, errors.New("caveman local directory changed during validation")
		}
		defer next.Close()
		dir = next
	}
	name := parts[len(parts)-1]
	approved, err := dir.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !approved.Mode().IsRegular() {
		return nil, errors.New("caveman local read requires a regular file without symlinks")
	}
	file, err := openFile(dir, name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(approved, opened) {
		return nil, errors.New("caveman local file changed before open")
	}
	if opened.Size() > cavemanLocalInputBytes {
		return nil, fmt.Errorf("caveman local read exceeds %s limit (%d bytes); use a partial/chunked operation", byteLimitLabel(cavemanLocalInputBytes), opened.Size())
	}
	data, err := io.ReadAll(io.LimitReader(file, cavemanLocalInputBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > cavemanLocalInputBytes {
		return nil, fmt.Errorf("caveman local read exceeds %s limit", byteLimitLabel(cavemanLocalInputBytes))
	}
	afterRead, err := file.Stat()
	if err != nil || !os.SameFile(approved, afterRead) || opened.Size() != afterRead.Size() || !opened.ModTime().Equal(afterRead.ModTime()) {
		return nil, errors.New("caveman local file changed during read")
	}
	postcheck, err := verifyCavemanLocalNoSymlinks(path.root, path.relative)
	if err != nil {
		return nil, err
	}
	if !os.SameFile(approved, postcheck) {
		return nil, errors.New("caveman local file changed after open")
	}
	return data, nil
}

func cavemanLocalModeFromPath(path string) string {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".json":
		return "json"
	case ".csv":
		return "csv"
	case ".yaml", ".yml":
		return "yaml"
	default:
		return "log"
	}
}
