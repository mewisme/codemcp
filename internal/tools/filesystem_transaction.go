package tools

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	patcher "go.mewis.me/codemcp/internal/patch"
	"go.mewis.me/codemcp/internal/workspace"
)

// rootedTransactionFile stages one regular-file mutation inside the already
// opened parent directory. Backups are renamed original directory entries,
// not read/rewritten snapshots, so an aborted batch can restore original
// bytes, mode, ownership and inode identity.
type rootedTransactionFile struct {
	dir            *os.Root
	name           string
	operation      string
	existed        bool
	original       os.FileInfo
	stage          string
	backup         string
	backedUp       bool
	published      bool
	publishedInfo  os.FileInfo
	committed      bool
	createdRoot    *os.Root
	createdParents []string
}

func transactionName() (string, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return "", fmt.Errorf("generate transaction name: %w", err)
	}
	return ".codemcp-txn-" + hex.EncodeToString(nonce[:]), nil
}

func prepareTransactionFile(path *rootedPath, operation string) (*rootedTransactionFile, os.FileMode, error) {
	parent := filepath.Dir(path.relative)
	var createdRoot *os.Root
	var createdParents []string
	if operation == "create" || operation == "copy" {
		// Record the directories that did not exist before preflight, so a
		// later failed patch does not leave behind empty new directories.
		for ancestor := parent; ancestor != "." && ancestor != string(filepath.Separator); ancestor = filepath.Dir(ancestor) {
			if _, err := path.root.Lstat(ancestor); errors.Is(err, os.ErrNotExist) {
				createdParents = append(createdParents, ancestor)
			} else if err != nil {
				return nil, 0, err
			}
		}
		if len(createdParents) != 0 {
			var err error
			createdRoot, err = path.root.OpenRoot(".")
			if err != nil {
				return nil, 0, err
			}
		}
		if err := path.root.MkdirAll(parent, 0755); err != nil {
			if createdRoot != nil {
				for _, ancestor := range createdParents {
					_ = createdRoot.Remove(ancestor)
				}
				_ = createdRoot.Close()
			}
			return nil, 0, err
		}
	}
	dir, err := path.root.OpenRoot(parent)
	if err != nil {
		if createdRoot != nil {
			for _, ancestor := range createdParents {
				_ = createdRoot.Remove(ancestor)
			}
			_ = createdRoot.Close()
		}
		return nil, 0, err
	}
	file := &rootedTransactionFile{dir: dir, name: filepath.Base(path.relative), operation: operation, createdRoot: createdRoot, createdParents: createdParents}
	if file.name == "." || file.name == ".." {
		file.cleanup()
		return nil, 0, errors.New("patch target must be a file")
	}
	info, err := dir.Lstat(file.name)
	if err == nil {
		if operation == "create" {
			file.cleanup()
			return nil, 0, fmt.Errorf("create target already exists: %s", path.absolute)
		}
		if !info.Mode().IsRegular() {
			file.cleanup()
			return nil, 0, fmt.Errorf("patch target is not a regular file: %s", path.absolute)
		}
		if info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 || info.Mode().Perm()&0222 == 0 {
			file.cleanup()
			return nil, 0, fmt.Errorf("patch target has protected permissions: %s", path.absolute)
		}
		file.existed = true
		file.original = info
		return file, info.Mode().Perm(), nil
	}
	if !errors.Is(err, os.ErrNotExist) || (operation != "create" && operation != "copy") {
		file.cleanup()
		return nil, 0, fmt.Errorf("patch target unavailable %s: %w", path.absolute, err)
	}
	return file, 0644, nil
}

func (f *rootedTransactionFile) stageBytes(data []byte, perm os.FileMode) error {
	return f.stageReader(bytes.NewReader(data), perm, nil)
}

func (f *rootedTransactionFile) stageReader(reader io.Reader, perm os.FileMode, copyFn func(io.Writer, io.Reader) (int64, error)) error {
	name, err := transactionName()
	if err != nil {
		return err
	}
	file, err := f.dir.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("stage file: %w", err)
	}
	f.stage = name
	if copyFn == nil {
		copyFn = io.Copy
	}
	_, err = copyFn(file, reader)
	if err == nil {
		err = file.Chmod(perm)
	}
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return fmt.Errorf("stage file: %w", err)
	}
	if closeErr != nil {
		return fmt.Errorf("close staged file: %w", closeErr)
	}
	return nil
}

func (f *rootedTransactionFile) backupOriginal() error {
	if !f.existed {
		// The intended create must still have no destination.
		if _, err := f.dir.Lstat(f.name); !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("create destination changed before commit: %v", err)
		}
		return nil
	}
	current, err := f.dir.Lstat(f.name)
	if err != nil || !os.SameFile(current, f.original) || !current.Mode().IsRegular() ||
		current.Size() != f.original.Size() || !current.ModTime().Equal(f.original.ModTime()) {
		return fmt.Errorf("transaction target changed since preflight: %s: %v", f.name, err)
	}
	name, err := transactionName()
	if err != nil {
		return err
	}
	if _, err := f.dir.Lstat(name); !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("transaction backup name unavailable: %v", err)
	}
	if err := f.dir.Rename(f.name, name); err != nil {
		return fmt.Errorf("backup original file: %w", err)
	}
	f.backup, f.backedUp = name, true
	return nil
}

func (f *rootedTransactionFile) publish() error {
	if f.operation == "delete" {
		return nil
	}
	if f.stage == "" {
		return errors.New("transaction replacement has not been staged")
	}
	stagedInfo, err := f.dir.Lstat(f.stage)
	if err != nil || !stagedInfo.Mode().IsRegular() {
		return fmt.Errorf("staged file unavailable for publication: %v", err)
	}
	if err := f.dir.Rename(f.stage, f.name); err != nil {
		return fmt.Errorf("publish staged file: %w", err)
	}
	f.stage = ""
	f.published = true
	f.publishedInfo = stagedInfo
	return nil
}

func (f *rootedTransactionFile) rollback() error {
	var failures []error
	if f.published {
		current, err := f.dir.Lstat(f.name)
		if err != nil || !os.SameFile(current, f.publishedInfo) {
			return fmt.Errorf("cannot safely roll back %s: published path was changed externally: %v", f.name, err)
		}
		if err := f.dir.Remove(f.name); err != nil {
			return fmt.Errorf("cannot remove published file during rollback: %w", err)
		}
		f.published = false
	}
	if f.backedUp {
		if _, err := f.dir.Lstat(f.name); !errors.Is(err, os.ErrNotExist) {
			return errors.Join(errors.Join(failures...), fmt.Errorf("cannot safely restore original %s over another entry: %v", f.name, err))
		}
		if err := f.dir.Rename(f.backup, f.name); err != nil {
			failures = append(failures, fmt.Errorf("restore original file: %w", err))
		} else {
			f.backedUp = false
			f.backup = ""
		}
	}
	return errors.Join(failures...)
}

func (f *rootedTransactionFile) finish() error {
	if f.backedUp {
		if err := f.dir.Remove(f.backup); err != nil {
			return fmt.Errorf("transaction published but stale backup remains: %w", err)
		}
		f.backedUp = false
		f.backup = ""
	}
	return nil
}

func (f *rootedTransactionFile) cleanup() {
	if f.dir == nil {
		return
	}
	if f.stage != "" {
		_ = f.dir.Remove(f.stage)
		f.stage = ""
	}
	// Never remove a backup here: any failed rollback must preserve its bytes.
	_ = f.dir.Close()
	f.dir = nil
	if f.createdRoot != nil {
		if !f.committed {
			// Only empty directories created by this operation can be removed.
			for _, ancestor := range f.createdParents {
				_ = f.createdRoot.Remove(ancestor)
			}
		}
		_ = f.createdRoot.Close()
		f.createdRoot = nil
	}
}

func (f *rootedTransactionFile) syncDirectory() error {
	if runtime.GOOS == "windows" {
		return nil
	}
	file, err := f.dir.Open(".")
	if err != nil {
		return err
	}
	syncErr := file.Sync()
	closeErr := file.Close()
	return errors.Join(syncErr, closeErr)
}

type patchTransaction struct {
	files   []*rootedTransactionFile
	results []patcher.MultiPatchResult
}

func (tx *patchTransaction) close() {
	for _, f := range tx.files {
		f.cleanup()
	}
}

// preflightMultiPatch validates all targets/hunks and stages every replacement
// before any original directory entry is moved or removed.
func preflightMultiPatch(workspaces *workspace.Manager, workspaceID string, ops []patcher.MultiFileOp, dryRun bool) (*patchTransaction, error) {
	if len(ops) == 0 || len(ops) > 128 {
		return nil, errors.New("multi-file patch must contain between 1 and 128 operations")
	}
	tx := &patchTransaction{results: make([]patcher.MultiPatchResult, 0, len(ops))}
	seen := make(map[string]struct{}, len(ops))
	var stagedBytes int64
	for _, op := range ops {
		pathKey := filepath.Clean(op.Path)
		if runtime.GOOS == "windows" {
			pathKey = strings.ToLower(pathKey)
		}
		if _, duplicate := seen[pathKey]; duplicate {
			tx.close()
			return nil, fmt.Errorf("duplicate patch target: %s", op.Path)
		}
		for earlier := range seen {
			if pathContains(earlier, pathKey) || pathContains(pathKey, earlier) {
				tx.close()
				return nil, fmt.Errorf("overlapping patch targets: %s", op.Path)
			}
		}
		seen[pathKey] = struct{}{}
		if op.Operation != "create" && op.Operation != "update" && op.Operation != "delete" {
			tx.close()
			return nil, fmt.Errorf("unsupported patch operation: %s", op.Operation)
		}
		path, err := openRootedPath(workspaces, workspaceID, op.Path)
		if err != nil {
			tx.close()
			return nil, err
		}
		var file *rootedTransactionFile
		perm := os.FileMode(0644)
		if dryRun {
			info, statErr := path.root.Lstat(path.relative)
			if op.Operation == "create" {
				if !errors.Is(statErr, os.ErrNotExist) {
					_ = path.Close()
					tx.close()
					return nil, fmt.Errorf("create target exists or is unavailable: %s: %v", op.Path, statErr)
				}
			} else if statErr != nil || !info.Mode().IsRegular() {
				_ = path.Close()
				tx.close()
				return nil, fmt.Errorf("patch target is not a regular file: %s: %v", op.Path, statErr)
			} else if info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 || info.Mode().Perm()&0222 == 0 {
				_ = path.Close()
				tx.close()
				return nil, fmt.Errorf("patch target has protected permissions: %s", op.Path)
			}
		} else {
			var prepErr error
			file, perm, prepErr = prepareTransactionFile(path, op.Operation)
			if prepErr != nil {
				_ = path.Close()
				tx.close()
				return nil, prepErr
			}
			tx.files = append(tx.files, file)
		}
		result := patcher.MultiPatchResult{Path: op.Path, Operation: op.Operation}
		var next string
		switch op.Operation {
		case "create":
			next = op.Content
			result.Diff = patcher.BuildSimpleDiff("", next)
		case "delete":
			result.Diff = "[deleted]"
		case "update":
			original, readErr := readRootedRegularFileLimited(path, maxMutationFileBytes, "patch update")
			if readErr == nil {
				next, readErr = patcher.ApplyUnifiedPatchToText(string(original), op.Patch)
			}
			if readErr != nil {
				_ = path.Close()
				tx.close()
				return nil, fmt.Errorf("patch %s: %w", op.Path, readErr)
			}
			result.Diff = patcher.BuildSimpleDiff(string(original), next)
		}
		_ = path.Close()
		if op.Operation != "delete" {
			if err := validateMutationPayload(len(next)); err != nil {
				tx.close()
				return nil, err
			}
			stagedBytes += int64(len(next))
			if stagedBytes > 64*1024*1024 {
				tx.close()
				return nil, errors.New("multi-file patch staged content exceeds 64 MiB")
			}
			if !dryRun {
				if err := file.stageBytes([]byte(next), perm); err != nil {
					tx.close()
					return nil, fmt.Errorf("stage patch %s: %w", op.Path, err)
				}
			}
		}
		result.OK = true
		tx.results = append(tx.results, result)
	}
	return tx, nil
}

type transactionHooks struct {
	beforeCommit       func(int) error
	beforeSourceRemove func() error
	copyFn             func(io.Writer, io.Reader) (int64, error)
}

// commit executes a rollback-capable batch: any error before finalization
// restores original directory entries in reverse order. Each individual
// publication is atomic, but readers can observe intermediate batch states;
// there is no cross-filesystem atomic visibility guarantee.
func (tx *patchTransaction) commit(hooks transactionHooks) error {
	for i, file := range tx.files {
		if hooks.beforeCommit != nil {
			if err := hooks.beforeCommit(i); err != nil {
				return errors.Join(err, tx.rollback())
			}
		}
		if err := file.backupOriginal(); err != nil {
			return errors.Join(err, tx.rollback())
		}
		if err := file.publish(); err != nil {
			return errors.Join(err, tx.rollback())
		}
	}
	for _, file := range tx.files {
		file.committed = true
	}
	// After all mutations are visible, a failure during cleanup is reported
	// explicitly as post-publication, not as an aborted transaction.
	var cleanupErrors []error
	for _, file := range tx.files {
		cleanupErrors = append(cleanupErrors, file.finish(), file.syncDirectory())
	}
	if err := errors.Join(cleanupErrors...); err != nil {
		return fmt.Errorf("patch published but finalization failed: %w", err)
	}
	return nil
}

func (tx *patchTransaction) rollback() error {
	var failures []error
	for i := len(tx.files) - 1; i >= 0; i-- {
		failures = append(failures, tx.files[i].rollback(), tx.files[i].syncDirectory())
	}
	return errors.Join(failures...)
}

// stageRootedCopy is shared by copy_file and cross-root move_file. The target
// is never O_TRUNC'ed; a failed copy only removes a disposable staging file.
func stageRootedCopy(source, destination *rootedPath, hooks transactionHooks) (*rootedTransactionFile, error) {
	input, err := source.Open()
	if err != nil {
		return nil, err
	}
	defer input.Close()
	info, err := input.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("source is not a regular file")
	}
	target, perm, err := prepareTransactionFile(destination, "copy")
	if err != nil {
		return nil, err
	}
	if !target.existed {
		perm = info.Mode().Perm()
	}
	var copied int64
	copyAndCount := func(writer io.Writer, reader io.Reader) (int64, error) {
		copyFn := hooks.copyFn
		if copyFn == nil {
			copyFn = io.Copy
		}
		count, err := copyFn(writer, reader)
		copied = count
		return count, err
	}
	if err := target.stageReader(input, perm, copyAndCount); err != nil {
		target.cleanup()
		return nil, err
	}
	if copied != info.Size() {
		target.cleanup()
		return nil, fmt.Errorf("incomplete rooted copy: expected %d bytes, copied %d", info.Size(), copied)
	}
	return target, nil
}

func copyRootedFileTransactional(source, destination *rootedPath, hooks transactionHooks) error {
	if filepath.Clean(source.absolute) == filepath.Clean(destination.absolute) {
		return nil
	}
	target, err := stageRootedCopy(source, destination, hooks)
	if err != nil {
		return err
	}
	defer target.cleanup()
	if err := target.backupOriginal(); err != nil {
		return err
	}
	if err := target.publish(); err != nil {
		return errors.Join(err, target.rollback())
	}
	target.committed = true
	return errors.Join(target.finish(), target.syncDirectory())
}

func moveRootedFileCrossRoots(source, destination *rootedPath, hooks transactionHooks) error {
	if filepath.Clean(source.absolute) == filepath.Clean(destination.absolute) {
		return nil
	}
	sourceBefore, err := source.root.Lstat(source.relative)
	if err != nil {
		return err
	}
	if !sourceBefore.Mode().IsRegular() {
		return errors.New("cross-root move source must be a regular file, not a symlink or directory")
	}
	stage, err := stageRootedCopy(source, destination, hooks)
	if err != nil {
		return err
	}
	defer stage.cleanup()
	sourceDir, err := source.root.OpenRoot(filepath.Dir(source.relative))
	if err != nil {
		return err
	}
	defer sourceDir.Close()
	sourceName := filepath.Base(source.relative)
	sourceBackup, err := transactionName()
	if err != nil {
		return err
	}
	if err := stage.backupOriginal(); err != nil {
		return err
	}
	sourceCurrent, err := source.root.Lstat(source.relative)
	if err != nil || !os.SameFile(sourceBefore, sourceCurrent) ||
		sourceBefore.Size() != sourceCurrent.Size() || !sourceBefore.ModTime().Equal(sourceCurrent.ModTime()) {
		return errors.Join(fmt.Errorf("cross-root move source changed while copying: %v", err), stage.rollback())
	}
	if err := sourceDir.Rename(sourceName, sourceBackup); err != nil {
		return errors.Join(err, stage.rollback())
	}
	if err := stage.publish(); err != nil {
		return errors.Join(err, sourceDir.Rename(sourceBackup, sourceName), stage.rollback())
	}
	if hooks.beforeSourceRemove != nil {
		if err := hooks.beforeSourceRemove(); err != nil {
			return errors.Join(err, stage.rollback(), sourceDir.Rename(sourceBackup, sourceName))
		}
	}
	if err := sourceDir.Remove(sourceBackup); err != nil {
		return errors.Join(err, stage.rollback(), sourceDir.Rename(sourceBackup, sourceName))
	}
	// Source deletion committed. Destination backups can now be deleted.
	stage.committed = true
	return errors.Join(stage.finish(), stage.syncDirectory())
}
