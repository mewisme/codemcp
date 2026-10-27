package credentialbroker

import (
	"strconv"
	"strings"
)

func denyOnlyOperationMetadata(data string) bool {
	lines := strings.Split(strings.TrimSpace(data), "\n")
	if len(lines) == 0 {
		return false
	}
	header := strings.Fields(lines[0])
	if len(header) < 2 {
		return false
	}
	mode := header[0]
	if len(mode) < 10 || len(mode) > 11 || mode[0] != 'd' && mode[0] != '-' {
		return false
	}
	if len(lines) == 1 {
		return len(mode) == 10 || len(mode) == 11 && mode[10] == '@'
	}
	if len(mode) != 11 || mode[10] != '+' {
		return false
	}
	for i, line := range lines[1:] {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			return false
		}
		index := strings.TrimSuffix(fields[0], ":")
		number, err := strconv.Atoi(index)
		if err != nil || number != i || strconv.Itoa(number)+":" != fields[0] ||
			!strings.HasPrefix(fields[1], "user:") && !strings.HasPrefix(fields[1], "group:") {
			return false
		}
		at := 2
		if fields[at] == "inherited" {
			at++
		}
		if at >= len(fields)-1 || fields[at] != "deny" {
			return false
		}
		for _, field := range fields[at+1:] {
			if field == "allow" {
				return false
			}
		}
	}
	return true
}
