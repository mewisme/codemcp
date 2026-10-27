//go:build linux || darwin

package worker

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func cleanupStoreFixture(t *testing.T, cfg Config) *rootCleanupStore {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return &rootCleanupStore{config: cfg, directory: dir, uid: uint32(os.Geteuid()), gid: uint32(os.Getegid()),
		open: func() (int, error) {
			return unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		}}
}

func cleanupJournalFixture(t *testing.T) (*rootCleanupStore, RootLease, FileIdentity) {
	t.Helper()
	cfg, req := syntheticWorkerConfig()
	lease := RootLease{Request: req, File: FileIdentity{Device: 10, Inode: 20}}
	return cleanupStoreFixture(t, cfg), lease, FileIdentity{Device: 10, Inode: 30}
}

func TestCleanupJournalPersistsIntentBeforeAcceptingControllerOwnedDirectory(t *testing.T) {
	store, lease, parent := cleanupJournalFixture(t)
	child := unix.Stat_t{Mode: unix.S_IFDIR | 0700, Uid: lease.Request.WorkerUID, Gid: lease.Request.WorkerGID, Dev: 10, Ino: 40, Nlink: 2}
	err := store.withLocked(t.Context(), lease, parent, func(tx *cleanupTransaction) error {
		root := child
		root.Ino = lease.File.Inode
		if err := tx.authorizeSeal(".", root); err != nil {
			return err
		}
		return tx.authorizeSeal("home", child)
	})
	if err != nil {
		t.Fatal(err)
	}
	child.Uid, child.Gid = store.config.ControllerUID, store.config.ControllerGID
	reopened := *store
	if err := reopened.withLocked(t.Context(), lease, parent, func(tx *cleanupTransaction) error {
		if err := tx.authorizeSeal("home", child); err != nil {
			return err
		}
		wrong := child
		wrong.Ino++
		if tx.authorizeSeal("home", wrong) == nil {
			t.Fatal("replacement inode adopted")
		}
		if tx.authorizeSeal("foreign", child) == nil {
			t.Fatal("unrecorded controller directory adopted")
		}
		if tx.authorizeSeal("../outside", child) == nil {
			t.Fatal("root escape recorded")
		}
		return tx.complete()
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.withLocked(t.Context(), lease, parent, func(tx *cleanupTransaction) error {
		if !tx.record.Completed || tx.authorizeSeal("home", child) == nil {
			t.Fatal("completed cleanup lost tombstone")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestCleanupJournalRejectsMissingCorruptAndReplacedMetadata(t *testing.T) {
	for _, kind := range []string{"missing", "corrupt", "checksum", "hardlink", "symlink", "fifo", "bad lock"} {
		t.Run(kind, func(t *testing.T) {
			store, lease, parent := cleanupJournalFixture(t)
			if err := store.withLocked(t.Context(), lease, parent, func(*cleanupTransaction) error { return nil }); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(store.directory, cleanupName(store.config, lease, parent)+".json")
			switch kind {
			case "missing":
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			case "corrupt":
				if err := os.WriteFile(path, []byte("broken"), 0600); err != nil {
					t.Fatal(err)
				}
			case "checksum":
				fd, err := store.open()
				if err != nil {
					t.Fatal(err)
				}
				record, err := store.read(fd, filepath.Base(path), lease, parent)
				unix.Close(fd)
				if err != nil {
					t.Fatal(err)
				}
				record.Checksum = "wrong"
				data, err := json.Marshal(record)
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, data, 0600); err != nil {
					t.Fatal(err)
				}
			case "hardlink":
				if err := os.Link(path, path+".copy"); err != nil {
					t.Fatal(err)
				}
			case "symlink", "fifo":
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
				var err error
				if kind == "symlink" {
					err = os.Symlink(path+".missing", path)
				} else {
					err = unix.Mkfifo(path, 0600)
				}
				if err != nil {
					t.Fatal(err)
				}
			case "bad lock":
				if err := os.WriteFile(filepath.Join(store.directory, cleanupName(store.config, lease, parent)+".lock"), []byte{2}, 0600); err != nil {
					t.Fatal(err)
				}
			}
			called := false
			if err := store.withLocked(t.Context(), lease, parent, func(*cleanupTransaction) error { called = true; return nil }); err == nil || called {
				t.Fatalf("unsafe metadata accepted: %s %v", kind, err)
			}
		})
	}
}

func TestCleanupJournalRecoversInterruptedInitializationAndExcludesConcurrentWriters(t *testing.T) {
	store, lease, parent := cleanupJournalFixture(t)
	lockPath := filepath.Join(store.directory, cleanupName(store.config, lease, parent)+".lock")
	if err := os.WriteFile(lockPath, nil, 0600); err != nil {
		t.Fatal(err)
	}
	temp := filepath.Join(store.directory, cleanupName(store.config, lease, parent)+".json.tmp")
	if err := os.WriteFile(temp, []byte("interrupted write"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := store.withLocked(t.Context(), lease, parent, func(tx *cleanupTransaction) error {
		called := false
		if err := store.withLocked(t.Context(), lease, parent, func(*cleanupTransaction) error { called = true; return nil }); !errors.Is(err, ErrLease) || called {
			t.Fatal("concurrent cleanup mutated the same scope")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(temp); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("owned temporary journal was not reconciled")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := store.withLocked(ctx, lease, parent, func(*cleanupTransaction) error { t.Fatal("cancelled journal mutation"); return nil }); err == nil {
		t.Fatal("cancelled scope accepted")
	}
}

func TestCleanupJournalPreservesCaseSensitiveDirectoryNames(t *testing.T) {
	store, lease, parent := cleanupJournalFixture(t)
	st := unix.Stat_t{Mode: unix.S_IFDIR | 0700, Uid: lease.Request.WorkerUID, Gid: lease.Request.WorkerGID, Dev: 10, Ino: 20, Nlink: 2}
	if err := store.withLocked(t.Context(), lease, parent, func(tx *cleanupTransaction) error {
		if err := tx.authorizeSeal(".", st); err != nil {
			return err
		}
		st.Ino = 40
		if err := tx.authorizeSeal("Cache", st); err != nil {
			return err
		}
		st.Ino = 41
		return tx.authorizeSeal("cache", st)
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.withLocked(t.Context(), lease, parent, func(tx *cleanupTransaction) error {
		if tx.record.Sealed["Cache"].Inode != 40 || tx.record.Sealed["cache"].Inode != 41 {
			t.Fatal("distinct directory names conflated")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestCleanupJournalDoesNotOverwriteUnrecognizedTemporaryFiles(t *testing.T) {
	store, lease, parent := cleanupJournalFixture(t)
	if err := store.withLocked(t.Context(), lease, parent, func(*cleanupTransaction) error { return nil }); err != nil {
		t.Fatal(err)
	}
	temp := filepath.Join(store.directory, cleanupName(store.config, lease, parent)+".json.tmp")
	if err := os.WriteFile(temp, []byte("retained"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(temp, 0644); err != nil {
		t.Fatal(err)
	}
	st := unix.Stat_t{Mode: unix.S_IFDIR | 0700, Uid: lease.Request.WorkerUID, Gid: lease.Request.WorkerGID, Dev: 10, Ino: 20, Nlink: 2}
	if err := store.withLocked(t.Context(), lease, parent, func(tx *cleanupTransaction) error { return tx.authorizeSeal(".", st) }); err == nil {
		t.Fatal("unrecognized temporary metadata overwritten")
	}
	if data, err := os.ReadFile(temp); err != nil || string(data) != "retained" {
		t.Fatal("unrecognized temporary metadata changed")
	}
}

func TestCleanupJournalRecoversOnlyRecordedControllerSubtrees(t *testing.T) {
	path, fd, cleaner := cleanupFixture(t)
	childPath := filepath.Join(path, "cache")
	if err := os.Mkdir(childPath, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(childPath, "artifact"), []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	var root, child unix.Stat_t
	if unix.Fstat(fd, &root) != nil || unix.Stat(childPath, &child) != nil {
		t.Fatal("read fixture identity")
	}
	cfg, req := syntheticWorkerConfig()
	cfg.StagingParent = filepath.Dir(path)
	cfg.ControllerUID = cleaner.controllerUID
	cfg.ControllerGID = cleaner.controllerGID
	req.Root = path
	req.WorkerUID = cleaner.workerUID + 100
	req.WorkerGID = cleaner.controllerGID + 100
	lease := RootLease{Request: req, File: FileIdentity{Device: uint64(root.Dev), Inode: root.Ino}}
	parent := FileIdentity{Device: uint64(root.Dev), Inode: 1}
	store := cleanupStoreFixture(t, cfg)
	if err := store.withLocked(t.Context(), lease, parent, func(tx *cleanupTransaction) error {
		cleaner.workerUID = req.WorkerUID
		cleaner.authorizeSeal = tx.authorizeSeal
		remaining := 100
		if err := cleaner.removeContents(t.Context(), fd, 0, &remaining); !errors.Is(err, ErrUnsafePath) {
			t.Fatal("unrecorded controller subtree adopted")
		}
		child.Uid = req.WorkerUID
		child.Gid = req.WorkerGID
		return tx.authorizeSeal("cache", child)
	}); err != nil {
		t.Fatal(err)
	}
	reopened := *store
	if err := reopened.withLocked(t.Context(), lease, parent, func(tx *cleanupTransaction) error {
		cleaner.workerUID = uint32(os.Geteuid())
		cleaner.authorizeSeal = tx.authorizeSeal
		remaining := 100
		return cleaner.removeContents(t.Context(), fd, 0, &remaining)
	}); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(path)
	if err != nil || len(entries) != 0 {
		t.Fatalf("recorded sealed subtree did not recover: %v %v", entries, err)
	}
}

func TestCleanupCompletionSurvivesLostReplyAndRejectsReplacement(t *testing.T) {
	path, _, cleaner := cleanupFixture(t)
	if err := os.Chmod(path, 0700); err != nil {
		t.Fatal(err)
	}
	cfg, req := syntheticWorkerConfig()
	cfg.StagingParent = filepath.Dir(path)
	cfg.ControllerUID = cleaner.controllerUID
	cfg.ControllerGID = cleaner.controllerGID
	cfg.BrokerUID = cfg.ControllerUID + 10
	cfg.BrokerGID = cfg.ControllerGID + 10
	req.Root = path
	req.WorkerUID = cfg.ControllerUID + 100
	req.WorkerGID = cfg.ControllerGID + 100
	var st unix.Stat_t
	if unix.Stat(path, &st) != nil {
		t.Fatal("read fixture inode")
	}
	lease := RootLease{Request: req, File: FileIdentity{Device: uint64(st.Dev), Inode: st.Ino}}
	store := cleanupStoreFixture(t, cfg)
	open := func(lease RootLease, uid, gid uint32) (int, int, error) {
		parent, err := openStagingParent(cfg)
		if err != nil {
			return -1, -1, err
		}
		root, err := unix.Openat(parent, filepath.Base(lease.Request.Root), unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			unix.Close(parent)
			return -1, -1, err
		}
		var st unix.Stat_t
		if unix.Fstat(root, &st) != nil || !privateWorkerDirectory(&st, uid, gid) {
			unix.Close(root)
			unix.Close(parent)
			return -1, -1, ErrUnsafePath
		}
		return parent, root, nil
	}
	if err := releaseUnixRoot(t.Context(), cfg, lease, store, open, cleaner.openChild); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("leased root not removed")
	}
	if err := releaseUnixRoot(t.Context(), cfg, lease, store, open, cleaner.openChild); err != nil {
		t.Fatalf("lost reply could not recover completion: %v", err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := releaseUnixRoot(t.Context(), cfg, lease, store, open, cleaner.openChild); err == nil {
		t.Fatal("completed scope removed a replacement")
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal("replacement root lost")
	}
}

func TestCleanupSyncMarkerRejectsUnrecognizedContent(t *testing.T) {
	path, fd, _ := cleanupFixture(t)
	identity := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	marker := filepath.Join(path, ".cleanup-sync-"+identity)
	if err := os.WriteFile(marker, []byte("retained"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := syncCleanupParent(fd, uint32(os.Geteuid()), ".cleanup-"+identity+".json"); err == nil {
		t.Fatal("unexpected marker content adopted")
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "retained" {
		t.Fatal("unrecognized marker removed")
	}
}
