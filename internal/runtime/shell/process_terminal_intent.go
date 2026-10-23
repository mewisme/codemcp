package shell

// Preserve the first accepted lifecycle termination intent. An agent cleanup
// can race with global shutdown; overwriting Shutdown with Stopped makes
// terminal events and audit classification depend on goroutine scheduling.
func preserveBackgroundTerminalIntent(current, requested BackgroundTerminalReason) BackgroundTerminalReason {
	if current != "" {
		return current
	}
	return requested
}
