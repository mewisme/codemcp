package credentialbroker

import (
	"bytes"
	"encoding/json"
	"io"
)

func decodeExactObject(data []byte, fields []string, output *map[string]json.RawMessage) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	start, err := decoder.Token()
	if err != nil || start != json.Delim('{') {
		return ErrProtocol
	}
	allowed := make(map[string]bool, len(fields))
	for _, f := range fields {
		allowed[f] = true
	}
	seen := make(map[string]json.RawMessage, len(fields))
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return ErrProtocol
		}
		field, ok := token.(string)
		if !ok || !allowed[field] {
			return ErrProtocol
		}
		if _, exists := seen[field]; exists {
			return ErrProtocol
		}
		var raw json.RawMessage
		if err := decoder.Decode(&raw); err != nil || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
			return ErrProtocol
		}
		seen[field] = raw
	}
	end, err := decoder.Token()
	if err != nil || end != json.Delim('}') {
		return ErrProtocol
	}
	if _, err := decoder.Token(); err != io.EOF || len(seen) != len(fields) {
		return ErrProtocol
	}
	if output != nil {
		*output = seen
	}
	return nil
}
