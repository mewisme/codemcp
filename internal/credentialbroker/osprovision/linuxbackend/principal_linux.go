//go:build linux

package linuxbackend

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/osprovision"
)

type PrincipalState struct {
	UserExists  bool
	GroupExists bool
	UID         int
	GID         int
	GroupEmpty  bool
}

type PrincipalManager interface {
	Inspect(context.Context, osprovision.Resource) (PrincipalState, error)
	AddGroup(context.Context, osprovision.Resource) error
	AddUser(context.Context, osprovision.Resource) error
	DeleteUser(context.Context, osprovision.Resource) error
	DeleteGroup(context.Context, osprovision.Resource) error
}

type SystemPrincipals struct{}

func (SystemPrincipals) Inspect(ctx context.Context, r osprovision.Resource) (PrincipalState, error) {
	var state PrincipalState
	userText, userExists, err := getent(ctx, "passwd", r.Name)
	if err != nil {
		return state, err
	}
	groupText, groupExists, err := getent(ctx, "group", r.Name)
	if err != nil {
		return state, err
	}
	uidText, uidExists, err := getent(ctx, "passwd", strconv.Itoa(r.UID))
	if err != nil {
		return state, err
	}
	gidText, gidExists, err := getent(ctx, "group", strconv.Itoa(r.GID))
	if err != nil {
		return state, err
	}
	if userExists != uidExists || groupExists != gidExists || (userExists && !groupExists) {
		return state, osprovision.ErrUnsafe
	}
	if !userExists && !groupExists {
		return state, nil
	}
	g := strings.Split(strings.TrimSpace(groupText), ":")
	gByID := strings.Split(strings.TrimSpace(gidText), ":")
	if len(g) != 4 || len(gByID) != 4 || groupText != gidText || g[0] != r.Name || g[2] != strconv.Itoa(r.GID) {
		return state, osprovision.ErrUnsafe
	}
	state = PrincipalState{UserExists: userExists, GroupExists: true, UID: r.UID, GID: r.GID, GroupEmpty: g[3] == ""}
	if !state.GroupEmpty {
		return state, osprovision.ErrUnsafe
	}
	if userExists {
		u := strings.Split(strings.TrimSpace(userText), ":")
		uByID := strings.Split(strings.TrimSpace(uidText), ":")
		if len(u) != 7 || len(uByID) != 7 || userText != uidText || u[0] != r.Name ||
			u[2] != strconv.Itoa(r.UID) || u[3] != strconv.Itoa(r.GID) ||
			u[5] != "/nonexistent" || u[6] != "/usr/sbin/nologin" {
			return PrincipalState{}, osprovision.ErrUnsafe
		}
	}
	return state, nil
}

type boundedPrincipalOutput struct {
	data []byte
}

func (b *boundedPrincipalOutput) Write(p []byte) (int, error) {
	if len(p) > 8192-len(b.data) {
		return 0, osprovision.ErrUnsafe
	}
	b.data = append(b.data, p...)
	return len(p), nil
}

func boundedPrincipalCommand(ctx context.Context, binary string, args ...string) (string, error) {
	scoped, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(scoped, binary, args...)
	cmd.WaitDelay = time.Second
	buf := &boundedPrincipalOutput{}
	cmd.Stdout = buf
	cmd.Stderr = io.Discard
	err := cmd.Run()
	if err != nil {
		if scoped.Err() != nil {
			return "", scoped.Err()
		}
		return "", err
	}
	return string(buf.data), nil
}

func getent(ctx context.Context, database, key string) (string, bool, error) {
	if database != "passwd" && database != "group" {
		return "", false, osprovision.ErrUnsafe
	}
	out, err := boundedPrincipalCommand(ctx, "/usr/bin/getent", database, key)
	if err != nil {
		var exited *exec.ExitError
		if errors.As(err, &exited) && exited.ExitCode() == 2 {
			return "", false, nil
		}
		return "", false, osprovision.ErrUnsafe
	}
	trimmed := strings.TrimSuffix(out, "\n")
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n") {
		return "", false, osprovision.ErrUnsafe
	}
	return trimmed, true, nil
}

func runPrincipal(ctx context.Context, binary string, args ...string) error {
	if binary != "/usr/sbin/groupadd" && binary != "/usr/sbin/useradd" && binary != "/usr/sbin/userdel" && binary != "/usr/sbin/groupdel" {
		return osprovision.ErrUnsafe
	}
	_, err := boundedPrincipalCommand(ctx, binary, args...)
	if err != nil {
		return fmt.Errorf("%w: %v", osprovision.ErrUnsafe, err)
	}
	return nil
}

func (SystemPrincipals) AddGroup(ctx context.Context, r osprovision.Resource) error {
	return runPrincipal(ctx, "/usr/sbin/groupadd", "-r", "-g", strconv.Itoa(r.GID), "--", r.Name)
}
func (SystemPrincipals) AddUser(ctx context.Context, r osprovision.Resource) error {
	return runPrincipal(ctx, "/usr/sbin/useradd", "-r", "-M", "-d", "/nonexistent", "-s", "/usr/sbin/nologin", "-u", strconv.Itoa(r.UID), "-g", r.Name, "--", r.Name)
}
func (SystemPrincipals) DeleteUser(ctx context.Context, r osprovision.Resource) error {
	return runPrincipal(ctx, "/usr/sbin/userdel", "--", r.Name)
}
func (SystemPrincipals) DeleteGroup(ctx context.Context, r osprovision.Resource) error {
	return runPrincipal(ctx, "/usr/sbin/groupdel", "--", r.Name)
}

func (b *Backend) principalStamp(r osprovision.Resource, create bool) (int, string, bool, error) {
	parent, _, missing, err := b.parent("/var/lib/codemcp/"+r.Name, create)
	return parent, r.Name + ".principal", missing, err
}

func (b *Backend) inspectPrincipal(r osprovision.Resource) (osprovision.Observation, error) {
	state, err := b.config.Principals.Inspect(context.Background(), r)
	if err != nil {
		return osprovision.Observation{}, err
	}
	o := osprovision.Observation{SafeChain: true, NoFollow: true, UID: state.UID, GID: state.GID}
	parent, name, missing, err := b.principalStamp(r, false)
	if err != nil {
		return osprovision.Observation{}, err
	}
	var stamp ownership
	var exists bool
	if !missing {
		defer unix.Close(parent)
		stamp, exists, err = b.readStamp(parent, name)
		if err != nil {
			return osprovision.Observation{}, err
		}
	}
	o.Exists = state.UserExists || state.GroupExists || exists
	o.OperatorOwned = state.UserExists && state.GroupExists && state.GroupEmpty && exists &&
		stamp.Kind == osprovision.Principal && stamp.Name == r.Name && stamp.UID == state.UID && stamp.GID == state.GID &&
		stamp.Dev == 0 && stamp.Ino == 0 && stamp.Mode == 0 && stamp.Digest == ""
	return o, nil
}

func (b *Backend) createPrincipal(ctx context.Context, r osprovision.Resource) (err error) {
	before, err := b.inspectPrincipal(r)
	if err != nil {
		return err
	}
	if before.Exists {
		return osprovision.ErrUnsafe
	}
	parent, name, _, err := b.principalStamp(r, true)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	if _, exists, err := b.readStamp(parent, name); err != nil || exists {
		if err != nil {
			return err
		}
		return osprovision.ErrUnsafe
	}
	if err := b.config.Principals.AddGroup(ctx, r); err != nil {
		return err
	}
	defer func() {
		if err == nil {
			return
		}
		if rollback := b.rollbackPrincipalCreation(ctx, r, parent, name); rollback != nil {
			err = errors.Join(err, fmt.Errorf("principal creation requires reconciliation: %w", rollback))
		}
	}()
	if err = b.config.Principals.AddUser(ctx, r); err != nil {
		return err
	}
	state, inspectionErr := b.config.Principals.Inspect(ctx, r)
	if inspectionErr != nil || !state.UserExists || !state.GroupExists || !state.GroupEmpty || state.UID != r.UID || state.GID != r.GID {
		return errors.Join(osprovision.ErrUnsafe, inspectionErr)
	}
	stamp := ownership{Kind: osprovision.Principal, Name: r.Name, UID: r.UID, GID: r.GID}
	return b.createStamp(parent, name, stamp)
}

func (b *Backend) rollbackPrincipalCreation(ctx context.Context, r osprovision.Resource, parent int, name string) error {
	state, err := b.config.Principals.Inspect(ctx, r)
	if err != nil || !state.GroupExists || !state.GroupEmpty || state.UID != r.UID || state.GID != r.GID {
		return osprovision.ErrUnsafe
	}
	stamp, exists, err := b.readStamp(parent, name)
	if err != nil || (exists && stamp != (ownership{Kind: osprovision.Principal, Name: r.Name, UID: r.UID, GID: r.GID})) {
		return osprovision.ErrUnsafe
	}
	if state.UserExists {
		if err := b.config.Principals.DeleteUser(ctx, r); err != nil {
			return err
		}
	}
	if err := b.config.Principals.DeleteGroup(ctx, r); err != nil {
		return err
	}
	if exists {
		if err := unix.Unlinkat(parent, "."+name+markerSuffix, 0); err != nil {
			return err
		}
	}
	return unix.Fsync(parent)
}

func (b *Backend) removePrincipal(ctx context.Context, r osprovision.Resource) error {
	before, err := b.inspectPrincipal(r)
	if err != nil {
		return err
	}
	if !before.Exists || !before.OperatorOwned || before.UID != r.UID || before.GID != r.GID {
		return osprovision.ErrUnsafe
	}
	parent, name, missing, err := b.principalStamp(r, false)
	if err != nil {
		return err
	}
	if missing {
		return osprovision.ErrUnsafe
	}
	defer unix.Close(parent)
	if err := b.config.Principals.DeleteUser(ctx, r); err != nil {
		return err
	}
	if err := b.config.Principals.DeleteGroup(ctx, r); err != nil {
		return fmt.Errorf("principal removed but group requires reconciliation: %w", err)
	}
	if err := unix.Unlinkat(parent, "."+name+markerSuffix, 0); err != nil {
		return err
	}
	return unix.Fsync(parent)
}
