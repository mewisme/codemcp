//go:build aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
)

func validateOSNativeWorkerPrincipal(principal NativeWorkerPrincipal) error {
	if principal.UserID == 0 || principal.GroupID == 0 || principal.Token != 0 ||
		principal.UserID == uint32(os.Geteuid()) || principal.GroupID == uint32(os.Getegid()) {
		return errors.New("worker must have a distinct, unprivileged UID and GID")
	}
	return nil
}

func validateOSNativeWorkerResources(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal, readiness NativeWorkerReadiness) error {
	for _, subdir := range []string{
		"", "home", "home/.cm", "home/.config", "home/.local", "home/.local/share", "home/.local/state",
		"home/.cache", "run", "tmp", "home/AppData", "home/AppData/Roaming", "home/AppData/Local",
	} {
		info, err := os.Lstat(filepath.Join(request.AgentRoot, filepath.FromSlash(subdir)))
		if err != nil {
			if subdir != "" && errors.Is(err, os.ErrPermission) {
				// A controller cannot traverse a correctly protected 0700 worker-owned
				// root. Delegate subtree verification to the protected broker.
				return verifyNativeWorkerAccess(ctx, request, principal, readiness)
			}
			return err
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 ||
			stat.Uid != principal.UserID || stat.Gid != principal.GroupID ||
			info.Mode().Perm()&0700 != 0700 || info.Mode().Perm()&0077 != 0 {
			return errors.New("native agent private state directory is not owned and protected by its worker principal")
		}
	}
	return nil
}

func prepareOSNativeWorkerCommand(command *exec.Cmd, principal NativeWorkerPrincipal) error {
	if command == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	if command.SysProcAttr == nil {
		command.SysProcAttr = &syscall.SysProcAttr{}
	}
	if command.SysProcAttr.Credential != nil {
		return errors.New("native command already has an OS credential override")
	}
	command.SysProcAttr.Credential = &syscall.Credential{Uid: principal.UserID, Gid: principal.GroupID, Groups: []uint32{}}
	return nil
}

type nativeWorkerProcess struct {
	mu         sync.Mutex
	cmd        *exec.Cmd
	credential syscall.Credential
	prepared   bool
	started    bool
	closed     bool
}

func newNativeWorkerProcess(command *exec.Cmd) AgentProcessIsolation {
	process := &nativeWorkerProcess{cmd: command}
	if command != nil && command.SysProcAttr != nil && command.SysProcAttr.Credential != nil {
		process.credential = *command.SysProcAttr.Credential
		process.credential.Groups = append([]uint32(nil), command.SysProcAttr.Credential.Groups...)
		process.prepared = true
	}
	return process
}

func (process *nativeWorkerProcess) Start() error {
	if process == nil || process.cmd == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	process.mu.Lock()
	defer process.mu.Unlock()
	if process.closed || process.started || !process.prepared || process.cmd.SysProcAttr == nil ||
		process.cmd.SysProcAttr.Credential == nil || process.cmd.Process != nil {
		return ErrNativeAgentLauncherUnavailable
	}
	actual := process.cmd.SysProcAttr.Credential
	if actual.Uid != process.credential.Uid || actual.Gid != process.credential.Gid ||
		actual.NoSetGroups || len(actual.Groups) != 0 || process.credential.Uid == 0 || process.credential.Gid == 0 ||
		!process.cmd.SysProcAttr.Setpgid || process.cmd.SysProcAttr.Pgid != 0 {
		return ErrNativeAgentLauncherUnavailable
	}
	err := process.cmd.Start()
	process.started = process.cmd.Process != nil
	return err
}

func (process *nativeWorkerProcess) Terminate(force bool) error {
	if process == nil || process.cmd == nil {
		return os.ErrProcessDone
	}
	process.mu.Lock()
	defer process.mu.Unlock()
	if !process.started || process.cmd.Process == nil {
		return os.ErrProcessDone
	}
	return signalCommandTree(process.cmd, force)
}

func (process *nativeWorkerProcess) Close() error {
	if process == nil {
		return nil
	}
	process.mu.Lock()
	defer process.mu.Unlock()
	if process.closed {
		return nil
	}
	process.closed = true
	if !process.started {
		return nil
	}
	// A reaped leader can leave children in its process group. The OS
	// cannot reach descendants that intentionally detached into a new group.
	err := signalCommandTree(process.cmd, true)
	if errors.Is(err, os.ErrProcessDone) {
		return nil
	}
	return err
}
