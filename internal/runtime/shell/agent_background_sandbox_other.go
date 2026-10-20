//go:build !linux

package shell

func defaultAgentProcessSandbox() AgentProcessSandbox {
	return nil
}
