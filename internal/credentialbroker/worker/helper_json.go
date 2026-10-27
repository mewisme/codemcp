package worker

import (
	"encoding/json"
	"strings"
	"unicode"
)

func rejectDuplicateHelperKeys(decoder *json.Decoder, depth int) error {
	if depth > 32 {
		return ErrGrant
	}
	token, err := decoder.Token()
	if err != nil {
		return ErrGrant
	}
	delim, ok := token.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := map[string]bool{}
		for decoder.More() {
			name, err := decoder.Token()
			if err != nil {
				return ErrGrant
			}
			key, ok := name.(string)
			key = foldHelperJSONKey(key)
			if !ok || seen[key] {
				return ErrGrant
			}
			seen[key] = true
			if err := rejectDuplicateHelperKeys(decoder, depth+1); err != nil {
				return err
			}
		}
	case '[':
		for decoder.More() {
			if err := rejectDuplicateHelperKeys(decoder, depth+1); err != nil {
				return err
			}
		}
	default:
		return ErrGrant
	}
	closing, err := decoder.Token()
	if err != nil || (delim == '{' && closing != json.Delim('}')) ||
		(delim == '[' && closing != json.Delim(']')) {
		return ErrGrant
	}
	return nil
}

func foldHelperJSONKey(key string) string {
	return strings.Map(func(r rune) rune {
		smallest := r
		for next := unicode.SimpleFold(r); next != r; next = unicode.SimpleFold(next) {
			if next < smallest {
				smallest = next
			}
		}
		return smallest
	}, key)
}
