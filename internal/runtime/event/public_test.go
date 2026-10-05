package event

import (
	"fmt"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/logger"
)

func TestPublicEventRemovesPresentationAndPrivateVisibility(t *testing.T) {
	secret := "sk-test-secret-1234567890"
	value := PublicEvent(Event{
		Message:     "\x1b[31mapi_key=" + secret + "\x1b[0m",
		Error:       "Bearer " + secret,
		WorkspaceID: "\x1b[32mws_public\x1b[0m",
		Fields: []Field{
			{Key: "status", Value: "\x1b[33mok\x1b[0m", Visibility: logger.VisibilityDefault},
			{Key: "api_key", Value: secret, Visibility: logger.VisibilityDefault},
			{Key: "meta", Value: map[string]any{"label": "\x1b[34mnested\x1b[0m"}, Visibility: logger.VisibilityDefault},
			{Key: "debug_route", Value: "private", Visibility: logger.VisibilityDebug},
		},
	})
	encoded := value.Message + value.Error + value.WorkspaceID
	for _, field := range value.Fields {
		encoded += field.Key + fmt.Sprint(field.Value)
	}
	if strings.Contains(encoded, "\x1b[") || strings.Contains(encoded, secret) {
		t.Fatalf("public runtime event leaked ANSI or secret: %#v", value)
	}
	if len(value.Fields) != 3 || value.Fields[1].Value != "<redacted>" ||
		value.Fields[2].Value.(map[string]any)["label"] != "nested" {
		t.Fatalf("public fields=%#v", value.Fields)
	}
}
