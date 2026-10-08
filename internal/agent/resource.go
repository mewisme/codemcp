package agent

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

const attemptResourceSeparator = ".attempt."

// AttemptResourceKey is private to backend resource allocation. The public
// AgentID remains unchanged; legacy generation-one leases retain their key.
func AttemptResourceKey(id ID, generation uint64) string {
	if generation <= 1 {
		return string(id)
	}
	return fmt.Sprintf("%s%s%d", id, attemptResourceSeparator, generation)
}

// ParseAttemptResourceKey lets Go-owned browser and Desktop hosts associate
// a physical resource with its stable logical agent without conflating leases.
func ParseAttemptResourceKey(key string) (ID, uint64, error) {
	key = strings.TrimSpace(key)
	if raw, gen, found := strings.Cut(key, attemptResourceSeparator); found {
		id := ID(raw)
		if err := ValidateID(id); err != nil {
			return "", 0, err
		}
		generation, err := strconv.ParseUint(gen, 10, 64)
		if err != nil || generation < 2 || strconv.FormatUint(generation, 10) != gen {
			return "", 0, errors.New("invalid managed agent resource generation")
		}
		return id, generation, nil
	}
	id := ID(key)
	if err := ValidateID(id); err != nil {
		return "", 0, err
	}
	return id, 1, nil
}
