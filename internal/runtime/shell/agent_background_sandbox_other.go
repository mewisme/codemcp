package shell

func defaultAgentProcessSandbox() AgentProcessSandbox {
	// Native host execution requires an explicit operator trust selection.
	// The default untrusted mode has no built-in same-user fallback.
	return nil
}
