package shell

import (
	"context"
	"fmt"
	"os/exec"
)

// The built-in native runner does not provide hostile-code isolation.
// Without a separately admitted OS containment adapter, untrusted launches
// must be refused on every platform rather than falling back to host rights.
type unavailableAgentCommandSandbox struct{}

func platformAgentCommandSandbox() AgentCommandSandbox {
	return unavailableAgentCommandSandbox{}
}

func (unavailableAgentCommandSandbox) Prepare(context.Context, AgentProcessRequest, *exec.Cmd) (*exec.Cmd, func(), error) {
	return nil, nil, fmt.Errorf("%w: no independently verified untrusted native isolation adapter is configured", ErrAgentShellIsolationUnavailable)
}
