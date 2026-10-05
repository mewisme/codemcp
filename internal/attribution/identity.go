package attribution

import (
	"errors"
	"net/mail"
	"strings"
)

const Name = "CodeMCP"

// VerifiedEmail is injected by build tooling. Source builds intentionally leave it empty.
var VerifiedEmail string

type Identity struct {
	Available bool
	Name      string
	Email     string
}

func BuildIdentity() (Identity, error) {
	return ParseVerifiedEmail(VerifiedEmail)
}

func ParseVerifiedEmail(raw string) (Identity, error) {
	if strings.ContainsAny(raw, "\r\n") {
		return Identity{}, errors.New("invalid attribution email")
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return Identity{}, nil
	}
	address, err := mail.ParseAddress(raw)
	if err != nil || address.Name != "" || address.Address != raw {
		return Identity{}, errors.New("invalid attribution email")
	}
	return Identity{Available: true, Name: Name, Email: raw}, nil
}

func AppendCoAuthor(message string) (string, error) {
	identity, err := BuildIdentity()
	if err != nil || !identity.Available {
		return message, err
	}
	trailer := "Co-authored-by: " + identity.Name + " <" + identity.Email + ">"
	for _, line := range strings.Split(message, "\n") {
		if strings.EqualFold(strings.TrimSpace(line), trailer) {
			return message, nil
		}
	}
	return strings.TrimRight(message, "\r\n") + "\n\n" + trailer, nil
}
