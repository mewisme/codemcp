package worker

import "context"

type ProcessHandle interface {
	Wait(context.Context) (int, error)
	Close(context.Context) error
}

// ProcessTerminator requests graceful termination without waiting for exit or
// escalating to forced cleanup. Wait remains the authority for exit and cleanup.
// A request already sent may complete after the caller's context expires.
type ProcessTerminator interface {
	Terminate(context.Context) error
}
