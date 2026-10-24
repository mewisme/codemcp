package shell

import (
	"os/exec"
	"strings"
)

func appendHostToolchainEnvironment(agentRoot string, command *exec.Cmd) {
	if agentRoot == "" || command == nil {
		return
	}
	protected := make(map[string]struct{})
	for _, variable := range nativeToolchainVariables(agentRoot) {
		protected[strings.ToUpper(variable.name)] = struct{}{}
	}
	retained := make([]string, 0, len(command.Env))
	for _, entry := range command.Env {
		name, _, _ := strings.Cut(entry, "=")
		if _, private := protected[strings.ToUpper(name)]; !private {
			retained = append(retained, entry)
		}
	}
	command.Env = retained
	appendNativeToolchainEnvironment(agentRoot, command)
}
