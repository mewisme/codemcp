package event

import (
	"fmt"

	"github.com/charmbracelet/x/ansi"

	"go.mewis.me/codemcp/internal/logger"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

// PublicEvent returns the presentation-neutral runtime event projection used by
// remote operator surfaces. Verbose/debug-only fields are removed and all text
// is re-sanitized at the projection boundary.
func PublicEvent(value Event) Event {
	value.Message = publicText(value.Message)
	value.Error = publicText(value.Error)
	value.RunID = publicText(value.RunID)
	value.WorkspaceID = publicText(value.WorkspaceID)
	value.Tool = publicText(value.Tool)
	value.Method = publicText(value.Method)
	value.Source = publicText(value.Source)
	value.Status = publicText(value.Status)
	value.Component = publicText(value.Component)
	value.Name = publicText(value.Name)
	value.ServiceID = publicText(value.ServiceID)
	value.ServiceScope = publicText(value.ServiceScope)
	fields := make([]Field, 0, len(value.Fields))
	for _, field := range value.Fields {
		if field.Visibility > logger.VisibilityDefault {
			continue
		}
		field.Key = publicText(field.Key)
		field.Value = publicValue(field.Key, field.Value)
		fields = append(fields, field)
	}
	value.Fields = fields
	return value
}

func PublicEvents(values []Event) []Event {
	result := make([]Event, len(values))
	for index := range values {
		result[index] = PublicEvent(values[index])
	}
	return result
}

func publicText(value string) string {
	return ansi.Strip(tracepkg.SanitizeText(value))
}

func publicValue(key string, value any) any {
	value = tracepkg.SanitizeValue(key, value)
	switch typed := value.(type) {
	case string:
		return ansi.Strip(typed)
	case []string:
		result := make([]string, len(typed))
		for index := range typed {
			result[index] = ansi.Strip(tracepkg.SanitizeText(typed[index]))
		}
		return result
	case []any:
		result := make([]any, len(typed))
		for index := range typed {
			result[index] = publicValue(key, typed[index])
		}
		return result
	case map[string]any:
		result := make(map[string]any, len(typed))
		for nestedKey, nestedValue := range typed {
			result[publicText(nestedKey)] = publicValue(nestedKey, nestedValue)
		}
		return result
	case fmt.Stringer:
		return ansi.Strip(tracepkg.SanitizeText(typed.String()))
	default:
		return value
	}
}
