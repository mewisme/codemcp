//go:build !linux

package shell

import (
	"context"
	"os/exec"
)

type unavailableAgentCommandSandbox struct{}

func platformAgentCommandSandbox() AgentCommandSandbox {
	return unavailableAgentCommandSandbox{}
}

func (unavailableAgentCommandSandbox) Prepare(context.Context, AgentProcessRequest, *exec.Cmd) (*exec.Cmd, func(), error) {
	return nil, nil, ErrAgentShellIsolationUnavailable
}
