//go:build linux

package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"sync"
)

type linuxAgentBackgroundSandbox struct{}

type linuxAgentBackgroundIsolation struct {
	cmd     *exec.Cmd
	cleanup func()
	once    sync.Once
}

func defaultAgentProcessSandbox() AgentProcessSandbox {
	return linuxAgentBackgroundSandbox{}
}

func (linuxAgentBackgroundSandbox) Prepare(ctx context.Context, request AgentProcessRequest, command *exec.Cmd) (AgentProcessIsolation, error) {
	wrapped, cleanup, err := PrepareRestrictedAgentCommand(ctx, request, command)
	if err != nil {
		return nil, err
	}
	if wrapped == nil || cleanup == nil {
		if cleanup != nil {
			cleanup()
		}
		return nil, ErrAgentProcessIsolationUnavailable
	}
	wrapped.SysProcAttr = command.SysProcAttr
	*command = *wrapped
	return &linuxAgentBackgroundIsolation{cmd: command, cleanup: cleanup}, nil
}

func (i *linuxAgentBackgroundIsolation) Start() error {
	if i == nil || i.cmd == nil {
		return ErrAgentProcessIsolationUnavailable
	}
	return i.cmd.Start()
}

func (i *linuxAgentBackgroundIsolation) Terminate(force bool) error {
	if i == nil || i.cmd == nil || i.cmd.Process == nil {
		return os.ErrProcessDone
	}
	return signalCommandTree(i.cmd, force)
}

func (i *linuxAgentBackgroundIsolation) Close() error {
	if i == nil {
		return errors.New("managed agent background isolation handle is unavailable")
	}
	i.once.Do(i.cleanup)
	return nil
}
