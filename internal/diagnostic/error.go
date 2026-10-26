package diagnostic

import "strings"

type Action struct {
	Title   string
	Command string
}

type Error struct {
	Title   string
	Summary string
	Details []string
	Actions []Action
	Cause   error
}

func New(title, summary string, details []string, actions []Action) error {
	return &Error{
		Title:   title,
		Summary: summary,
		Details: append([]string(nil), details...),
		Actions: append([]Action(nil), actions...),
	}
}

func (e *Error) Error() string {
	if e == nil {
		return "<nil>"
	}
	lines := make([]string, 0, 2+len(e.Details)+2*len(e.Actions))
	if e.Title != "" {
		lines = append(lines, e.Title)
	}
	if e.Summary != "" {
		lines = append(lines, e.Summary)
	}
	hasDetails := false
	for _, detail := range e.Details {
		if detail == "" {
			continue
		}
		if !hasDetails {
			lines = append(lines, "Details:")
			hasDetails = true
		}
		lines = append(lines, "  - "+detail)
	}
	hasActions := false
	for _, action := range e.Actions {
		if action.Title == "" && action.Command == "" {
			continue
		}
		if !hasActions {
			lines = append(lines, "Actions:")
			hasActions = true
		}
		if action.Title != "" {
			lines = append(lines, "  - "+action.Title)
		}
		if action.Command != "" {
			lines = append(lines, "    "+action.Command)
		}
	}
	if len(lines) == 0 {
		return "diagnostic error"
	}
	return strings.Join(lines, "\n")
}

func (e *Error) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Cause
}
