package desktoptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
)

func TestDesktopTelegramSetupAcceptsOnlyProtectedConfirmedTypedCredential(t *testing.T) {
	const token = "123456:desktop-protected-bot-token-NEVER-RETURN"
	configured := true
	var calls []application.TelegramSetupInput
	dispatcher := application.NewDispatcher()
	if err := dispatcher.Register(capability.TelegramSetup, func(_ context.Context, input any) (any, error) {
		typed, ok := input.(application.TelegramSetupInput)
		if !ok {
			t.Fatalf("telegram owner received %T", input)
		}
		calls = append(calls, typed)
		return application.TelegramSetupResult{
			Token:           application.SettingResult{Value: "123456:••••", Configured: &configured},
			Enabled:         true,
			AuthorizedUsers: []int64{typed.UserID},
		}, nil
	}); err != nil {
		t.Fatal(err)
	}
	protected := func(input string, confirmed bool) (any, error) {
		return dispatchDesktopTelegramSetup(t.Context(), dispatcher, mustJSON(t, InvokePayload{Input: json.RawMessage(input), Confirmed: confirmed}))
	}
	for _, tc := range []struct {
		name, input string
		confirmed   bool
	}{
		{"without confirmation", `{"token":"abc","user_id":7}`, false},
		{"missing user", `{"token":"abc"}`, true},
		{"zero user", `{"token":"abc","user_id":0}`, true},
		{"negative user", `{"token":"abc","user_id":-4}`, true},
		{"missing token", `{"user_id":7}`, true},
		{"blank token", `{"token":"   ","user_id":7}`, true},
		{"oversize token", `{"token":"` + strings.Repeat("X", maxTelegramBotTokenBytes+1) + `","user_id":7}`, true},
		{"unknown property", `{"token":"abc","user_id":7,"enabled":true}`, true},
		{"generic credential alias", `{"credential":"abc","user_id":7}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := protected(tc.input, tc.confirmed)
			if err == nil {
				t.Fatalf("unsafe Telegram setup succeeded: %#v", result)
			}
			if application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
				t.Fatalf("setup error code=%q err=%v", application.ErrorCodeOf(err), err)
			}
		})
	}
	if len(calls) != 0 {
		t.Fatalf("rejected input reached the Telegram owner: %#v", calls)
	}

	value, err := protected(`{"token":"  `+token+`  ","user_id":42}`, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(calls) != 1 || calls[0].Token != token || calls[0].UserID != 42 {
		t.Fatalf("owner input=%#v", calls)
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(encoded, []byte(token)) {
		t.Fatalf("setup result leaked the bot token: %s", encoded)
	}
	var result DesktopTelegramSetupResult
	if err := json.Unmarshal(encoded, &result); err != nil {
		t.Fatal(err)
	}
	if !result.Token.Configured || result.Token.Masked != "123456:••••" || !result.Enabled || len(result.AuthorizedUsers) != 1 || result.AuthorizedUsers[0] != 42 {
		t.Fatalf("masked setup projection=%s", encoded)
	}
}

func TestDesktopTelegramSetupRedactsEchoedTokenAndPropagatesOwnerRollback(t *testing.T) {
	const token = "999:echoed-token-NEVER-RETURN"
	configured := true
	failing := false
	dispatcher := application.NewDispatcher()
	if err := dispatcher.Register(capability.TelegramSetup, func(_ context.Context, _ any) (any, error) {
		if failing {
			return nil, errors.Join(errors.New("authorization update failed"), application.ErrConfigMutationRolledBack)
		}
		return application.TelegramSetupResult{Token: application.SettingResult{Value: token, Configured: &configured}, Enabled: true}, nil
	}); err != nil {
		t.Fatal(err)
	}
	payload := mustJSON(t, InvokePayload{Input: mustJSON(t, map[string]any{"token": token, "user_id": 5}), Confirmed: true})
	value, err := dispatchDesktopTelegramSetup(t.Context(), dispatcher, payload)
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(value)
	if bytes.Contains(encoded, []byte(token)) {
		t.Fatalf("owner echo reached the Desktop response: %s", encoded)
	}
	failing = true
	if value, err := dispatchDesktopTelegramSetup(t.Context(), dispatcher, payload); err == nil || value != nil || !errors.Is(err, application.ErrConfigMutationRolledBack) || strings.Contains(err.Error(), token) {
		t.Fatalf("owner rollback failure was not surfaced safely: value=%#v err=%v", value, err)
	}
}

func TestDesktopGenericDispatchRefusesRawTelegramCredentialAndStreamOperations(t *testing.T) {
	dispatcher := application.NewDispatcher()
	for _, id := range []capability.ID{capability.TelegramSetup, capability.ActivityStream, capability.ExecutionStream, capability.RequestStream, capability.LogsFollow} {
		if err := dispatcher.Register(id, func(context.Context, any) (any, error) {
			t.Fatalf("%s reached an owner through generic Desktop dispatch", id)
			return nil, nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	payload := mustJSON(t, InvokePayload{Input: json.RawMessage(`{"token":"123:raw","user_id":7}`), Confirmed: true})
	for _, name := range []string{string(capability.TelegramSetup), ProtectedTelegramSetupRequest, string(capability.ActivityStream), string(capability.ExecutionStream), string(capability.RequestStream), string(capability.LogsFollow)} {
		if _, err := dispatchDesktopOperation(t.Context(), dispatcher, name, payload); application.ErrorCodeOf(err) != application.ErrorUnsupported {
			t.Fatalf("generic %s dispatch err=%v", name, err)
		}
	}
}

func TestDesktopStreamOperationReadinessFollowsOwnerStreamAvailability(t *testing.T) {
	dispatcher := application.NewDispatcher()
	empty := buildOperationCatalog(dispatcher, StreamSources{})
	for _, id := range []capability.ID{capability.ActivityStream, capability.ExecutionStream, capability.RequestStream, capability.LogsFollow} {
		found := false
		for _, operation := range empty.Operations {
			if operation.ID == id {
				found = true
				if operation.Readiness.Ready || !strings.Contains(operation.Readiness.UnavailableReason, "stream is unavailable") {
					t.Fatalf("%s ready without an owner stream: %#v", id, operation.Readiness)
				}
			}
		}
		if !found {
			t.Fatalf("%s missing from Desktop catalog", id)
		}
	}
}
