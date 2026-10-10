package application

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
)

// normalizeApplicationInput accepts only known legacy Go field names and their
// snake_case equivalents. It preserves strict unknown-field rejection, never
// maps json:"-" fields, and rejects duplicate spellings of the same field.
// Existing PascalCase callers remain compatible as contracts acquire tags.
func normalizeApplicationInput[T any](raw []byte) ([]byte, error) {
	typ := reflect.TypeOf((*T)(nil)).Elem()
	return normalizeWireValue(raw, typ)
}

func normalizeWireValue(raw []byte, typ reflect.Type) ([]byte, error) {
	for typ.Kind() == reflect.Pointer {
		typ = typ.Elem()
	}
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return raw, nil
	}
	switch typ.Kind() {
	case reflect.Struct:
		if bytes.TrimSpace(raw)[0] != '{' {
			return raw, nil
		}
		var values map[string]json.RawMessage
		if err := json.Unmarshal(raw, &values); err != nil {
			return raw, nil
		}
		normalized := make(map[string]json.RawMessage, len(values))
		for key, value := range values {
			target, fieldType, found := wireInputField(typ, key)
			if !found {
				normalized[key] = value // strict decoder still rejects this key
				continue
			}
			if _, duplicate := normalized[target]; duplicate {
				return nil, fmt.Errorf("duplicate input field aliases for %q", target)
			}
			next, err := normalizeWireValue(value, fieldType)
			if err != nil {
				return nil, err
			}
			normalized[target] = next
		}
		return json.Marshal(normalized)
	case reflect.Slice, reflect.Array:
		if bytes.TrimSpace(raw)[0] != '[' {
			return raw, nil
		}
		var items []json.RawMessage
		if err := json.Unmarshal(raw, &items); err != nil {
			return raw, nil
		}
		for i, item := range items {
			normalized, err := normalizeWireValue(item, typ.Elem())
			if err != nil {
				return nil, err
			}
			items[i] = normalized
		}
		return json.Marshal(items)
	case reflect.Map:
		if bytes.TrimSpace(raw)[0] != '{' {
			return raw, nil
		}
		var items map[string]json.RawMessage
		if err := json.Unmarshal(raw, &items); err != nil {
			return raw, nil
		}
		for key, value := range items {
			normalized, err := normalizeWireValue(value, typ.Elem())
			if err != nil {
				return nil, err
			}
			items[key] = normalized
		}
		return json.Marshal(items)
	}
	return raw, nil
}

func wireInputField(typ reflect.Type, input string) (string, reflect.Type, bool) {
	// Prefer the exact declared JSON field before considering aliases.
	for pass := 0; pass < 3; pass++ {
		for i := 0; i < typ.NumField(); i++ {
			field := typ.Field(i)
			if !field.IsExported() {
				continue
			}
			tag := strings.Split(field.Tag.Get("json"), ",")[0]
			if tag == "-" {
				continue
			}
			canonical := tag
			if canonical == "" {
				canonical = field.Name
			}
			switch pass {
			case 0:
				if input == canonical {
					return canonical, field.Type, true
				}
			case 1:
				if strings.EqualFold(input, canonical) {
					return canonical, field.Type, true
				}
			case 2:
				// workspace_id <-> WorkspaceID; expected_fingerprint <->
				// ExpectedFingerprint. Do not alias unknown or hidden fields.
				if strings.EqualFold(strings.ReplaceAll(input, "_", ""), field.Name) {
					return canonical, field.Type, true
				}
			}
		}
	}
	return "", nil, false
}
