//go:build linux

package linuxbackend

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/osprovision"
)

type provisionIntent struct {
	Operation osprovision.Operation `json:"operation"`
	Resource  osprovision.Resource  `json:"resource"`
	Previous  *ownership            `json:"previous,omitempty"`
}

func (b *Backend) intentParent(r osprovision.Resource, create bool) (int, string, bool, error) {
	if r.Kind == osprovision.Principal {
		return b.principalStamp(r, create)
	}
	return b.parent(r.Name, create)
}

func intentName(name string) string {
	return "." + name + ".codemcp-intent"
}

func (b *Backend) beginIntent(parent int, name string, op osprovision.Operation, r osprovision.Resource) error {
	return b.saveIntent(parent, name, provisionIntent{Operation: op, Resource: r})
}

func (b *Backend) beginRepairIntent(parent int, name string, r osprovision.Resource, previous ownership) error {
	return b.saveIntent(parent, name, provisionIntent{Operation: osprovision.Repair, Resource: r, Previous: &previous})
}

func (b *Backend) saveIntent(parent int, name string, intent provisionIntent) error {
	data, err := json.Marshal(intent)
	if err != nil {
		return err
	}
	stage, err := b.stageMarker(parent, data)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(parent, stage, 0)
	if err := unix.Renameat2(parent, stage, parent, intentName(name), unix.RENAME_NOREPLACE); err != nil {
		return osprovision.ErrUnsafe
	}
	return unix.Fsync(parent)
}

func (b *Backend) readIntent(parent int, name string) (provisionIntent, bool, error) {
	fd, err := child(parent, intentName(name), unix.O_RDONLY)
	if errors.Is(err, unix.ENOENT) {
		return provisionIntent{}, false, nil
	}
	if err != nil {
		return provisionIntent{}, false, err
	}
	f := os.NewFile(uintptr(fd), "provision-intent")
	defer f.Close()
	var s unix.Stat_t
	if err := unix.Fstat(fd, &s); err != nil || s.Mode&unix.S_IFMT != unix.S_IFREG || s.Nlink != 1 ||
		int(s.Uid) != b.rootUID || int(s.Gid) != b.rootGID || s.Mode&07777 != 0600 || s.Size <= 0 || s.Size > 1024 {
		return provisionIntent{}, false, osprovision.ErrUnsafe
	}
	data, err := io.ReadAll(io.LimitReader(f, 1025))
	if err != nil || len(data) > 1024 {
		return provisionIntent{}, false, osprovision.ErrUnsafe
	}
	var intent provisionIntent
	if err := json.Unmarshal(data, &intent); err != nil || !validOperation(intent.Operation) || !allowed(intent.Resource) {
		return provisionIntent{}, false, osprovision.ErrUnsafe
	}
	if intent.Previous != nil && (intent.Operation != osprovision.Repair || intent.Resource.Kind != osprovision.Unit ||
		intent.Previous.Kind != osprovision.Unit || intent.Previous.Name != intent.Resource.Name ||
		intent.Previous.UID != b.rootUID || intent.Previous.GID != b.rootGID || intent.Previous.Mode != 0644 ||
		len(intent.Previous.Digest) != 64) {
		return provisionIntent{}, false, osprovision.ErrUnsafe
	}
	canonical, err := json.Marshal(intent)
	if err != nil || string(canonical) != string(data) {
		return provisionIntent{}, false, osprovision.ErrUnsafe
	}
	return intent, true, nil
}

func (b *Backend) clearIntent(parent int, name string) error {
	if err := unix.Unlinkat(parent, intentName(name), 0); err != nil {
		return err
	}
	return unix.Fsync(parent)
}

func (b *Backend) replayIntent(ctx context.Context, parent int, name string, r osprovision.Resource) error {
	intent, exists, err := b.readIntent(parent, name)
	if err != nil {
		return err
	}
	if !exists {
		return nil
	}
	if intent.Operation != b.config.Operation || intent.Resource != r {
		return osprovision.ErrUnsafe
	}
	if intent.Operation == osprovision.Uninstall {
		return b.replayUninstall(ctx, parent, name, r)
	}
	if intent.Previous != nil {
		return b.replayRepair(ctx, parent, name, r, *intent.Previous)
	}
	observed, err := b.inspect(r)
	if err != nil {
		return err
	}
	if observed.OperatorOwned && observed.Exists && matchesIntent(r, observed, b.rootUID, b.rootGID) {
		return b.clearIntent(parent, name)
	}
	if r.Kind == osprovision.Principal {
		if !observed.Exists {
			return b.clearIntent(parent, name)
		}
		if err := b.rollbackPrincipalCreation(ctx, r, parent, name); err != nil {
			return err
		}
	} else if observed.Exists {
		if !matchesIntent(r, observed, b.rootUID, b.rootGID) {
			return osprovision.ErrUnsafe
		}
		if _, stampExists, err := b.readStamp(parent, name); err != nil || stampExists {
			return osprovision.ErrUnsafe
		}
		fd, err := child(parent, name, unix.O_RDONLY)
		if err != nil {
			return err
		}
		var pinned unix.Stat_t
		err = unix.Fstat(fd, &pinned)
		unix.Close(fd)
		if err != nil || b.verifyInode(parent, name, pinned) != nil {
			return osprovision.ErrUnsafe
		}
		flags := 0
		if r.Kind == osprovision.Directory {
			flags = unix.AT_REMOVEDIR
		}
		if err := unix.Unlinkat(parent, name, flags); err != nil {
			return err
		}
		if err := unix.Fsync(parent); err != nil {
			return err
		}
	} else if _, stampExists, err := b.readStamp(parent, name); err != nil || stampExists {
		return osprovision.ErrUnsafe
	}
	return b.clearIntent(parent, name)
}

func matchesIntent(r osprovision.Resource, o osprovision.Observation, rootUID, rootGID int) bool {
	if !o.Exists || !o.SafeChain || !o.NoFollow {
		return false
	}
	if r.Kind == osprovision.Unit {
		return o.UID == rootUID && o.GID == rootGID && o.Mode == 0644 && o.Digest == r.Digest
	}
	return o.UID == r.UID && o.GID == r.GID && (r.Kind != osprovision.Directory || o.Mode == r.Mode)
}

func (b *Backend) ReplayPending(ctx context.Context, r osprovision.Resource) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.check(ctx, r, b.config.Operation); err != nil {
		return err
	}
	parent, name, missing, err := b.intentParent(r, false)
	if err != nil {
		return err
	}
	if missing {
		return nil
	}
	defer unix.Close(parent)
	return b.replayIntent(ctx, parent, name, r)
}

func (b *Backend) unitInactive(ctx context.Context, r osprovision.Resource) error {
	inspector, ok := b.config.Executor.(ServiceInspector)
	if !ok {
		return osprovision.ErrUnsupported
	}
	state, err := inspector.InspectService(ctx, path.Base(r.Name))
	if err != nil || state.Active || state.Enabled {
		return osprovision.ErrUnsafe
	}
	return nil
}

func (b *Backend) replayUninstall(ctx context.Context, parent int, name string, r osprovision.Resource) error {
	stamp, sealed, err := b.readStamp(parent, name)
	if err != nil {
		return err
	}
	observed, err := b.inspect(r)
	if err != nil {
		return err
	}
	if observed.OperatorOwned && matchesIntent(r, observed, b.rootUID, b.rootGID) {
		if r.Kind == osprovision.Unit {
			if err := b.unitInactive(ctx, r); err != nil {
				return err
			}
		}
		if err := b.removeOwned(ctx, r); err != nil {
			return err
		}
	} else {
		if !sealed && !observed.Exists {
			if r.Kind == osprovision.Unit {
				if b.config.Executor == nil {
					return osprovision.ErrUnsupported
				}
				if err := b.config.Executor.Execute(ctx, DaemonReload); err != nil {
					return err
				}
			}
			return b.clearIntent(parent, name)
		}
		if !sealed || stamp.Kind != r.Kind || stamp.Name != r.Name {
			return osprovision.ErrUnsafe
		}
		switch r.Kind {
		case osprovision.Principal:
			if stamp != (ownership{Kind: r.Kind, Name: r.Name, UID: r.UID, GID: r.GID}) {
				return osprovision.ErrUnsafe
			}
			state, err := b.config.Principals.Inspect(ctx, r)
			if err != nil || state.UserExists {
				return osprovision.ErrUnsafe
			}
			if state.GroupExists {
				if !state.GroupEmpty || state.UID != r.UID || state.GID != r.GID {
					return osprovision.ErrUnsafe
				}
				if err := b.config.Principals.DeleteGroup(ctx, r); err != nil {
					return err
				}
			}
		case osprovision.Directory:
			if observed.Exists || stamp.UID != r.UID || stamp.GID != r.GID || stamp.Mode != r.Mode || stamp.Digest != "" {
				return osprovision.ErrUnsafe
			}
		case osprovision.Unit:
			if observed.Exists || stamp.UID != b.rootUID || stamp.GID != b.rootGID || stamp.Mode != 0644 || stamp.Digest != r.Digest {
				return osprovision.ErrUnsafe
			}
		default:
			return osprovision.ErrUnsafe
		}
		if err := unix.Unlinkat(parent, "."+name+markerSuffix, 0); err != nil {
			return err
		}
		if err := unix.Fsync(parent); err != nil {
			return err
		}
	}
	if r.Kind == osprovision.Unit {
		if b.config.Executor == nil {
			return osprovision.ErrUnsupported
		}
		if err := b.config.Executor.Execute(ctx, DaemonReload); err != nil {
			return err
		}
	}
	return b.clearIntent(parent, name)
}
