//go:build aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package shell

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

func configureCommandLifecycle(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setpgid = true
	cmd.Cancel = func() error { return signalCommandTree(cmd, true) }
	cmd.WaitDelay = time.Second
}

func newHostProcessLifecycle(_ *exec.Cmd) (AgentProcessIsolation, error) {
	return nil, nil
}

func signalCommandTree(cmd *exec.Cmd, force bool) error {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 0 {
		return os.ErrProcessDone
	}
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.Setpgid || cmd.SysProcAttr.Pgid != 0 {
		return errors.New("refusing process-group signal without an owned process group")
	}
	// Group signals do not reach children that call setsid/setpgid. Complete
	// confinement of such descendants requires an OS-owned supervisor.
	signal := syscall.SIGINT
	if force {
		signal = syscall.SIGKILL
	}
	if err := syscall.Kill(-cmd.Process.Pid, signal); err != nil {
		if errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	return nil
}
