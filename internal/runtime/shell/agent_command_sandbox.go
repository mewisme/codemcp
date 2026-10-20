package shell

import (
	"context"
	"errors"
	"os/exec"
)

var ErrAgentShellIsolationUnavailable = errors.New("OS-enforced agent shell isolation is unavailable")

type AgentCommandSandbox interface {
	Prepare(context.Context, AgentProcessRequest, *exec.Cmd) (*exec.Cmd, func(), error)
}

func PrepareRestrictedAgentCommand(ctx context.Context, request AgentProcessRequest, cmd *exec.Cmd) (*exec.Cmd, func(), error) {
	return platformAgentCommandSandbox().Prepare(ctx, request, cmd)
}
