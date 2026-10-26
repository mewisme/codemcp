package telegram

import (
	"context"
	"slices"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
)

type settingsTestAPI struct {
	screens     []Screen
	richOptions []RichMessageOptions
	deleted     []int64
}

func (*settingsTestAPI) GetMe(context.Context) (User, error) {
	return User{ID: 1, Username: "bot"}, nil
}
func (*settingsTestAPI) SendMessage(context.Context, int64, string) error { return nil }
func (api *settingsTestAPI) SendScreen(_ context.Context, _ int64, screen Screen) error {
	api.screens = append(api.screens, screen)
	return nil
}
func (*settingsTestAPI) EditScreen(context.Context, int64, int64, Screen) error     { return nil }
func (*settingsTestAPI) AnswerCallback(context.Context, string, string, bool) error { return nil }
func (api *settingsTestAPI) SendRichMessage(_ context.Context, _ int64, _ Screen, options RichMessageOptions) (int64, error) {
	api.richOptions = append(api.richOptions, options)
	return 100, nil
}
func (*settingsTestAPI) SendChatAction(context.Context, int64, string) error { return nil }
func (api *settingsTestAPI) DeleteMessage(_ context.Context, _ int64, messageID int64) error {
	api.deleted = append(api.deleted, messageID)
	return nil
}

func TestConfigToolsDoNotExposeRemovedImportExport(t *testing.T) {
	ui, owner := newDomainTestInterface(t, &domainTestDispatcher{})
	screen, err := ui.configToolsScreen(owner, ActionState{Route: RouteSettings})
	if err != nil {
		t.Fatal(err)
	}
	text := RichFallback(screen.Rich).Text + keyboardLabels(screen.Keyboard)
	if strings.Contains(strings.ToLower(text), "export") || strings.Contains(strings.ToLower(text), "import") {
		t.Fatalf("removed config transfer action is still displayed: %s", text)
	}
}

func TestAuthScreenSeparatesTransportCredentialsWithoutRevealingSecrets(t *testing.T) {
	dispatcher := &domainTestDispatcher{values: map[capability.ID]any{
		capability.AuthStatus: application.AuthStatus{
			MCPEnabled: false, MCPConfigured: true, CloudflareEnabled: true,
			CloudflareConfigured: true, CloudflareLegacyBearer: true,
		},
		capability.ConfigGet: application.SettingResult{Value: "<redacted>"},
	}}
	ui, owner := newDomainTestInterface(t, dispatcher)
	screen, err := ui.authScreen(t.Context(), owner)
	if err != nil {
		t.Fatal(err)
	}
	display := RichFallback(screen.Rich).Text
	for _, want := range []string{"HTTP MCP auth", "Cloudflare MCP auth", "Cloudflare MCP credential", "transports.cloudflare.auth.", "Configured"} {
		if !strings.Contains(display, want) {
			t.Fatalf("authentication screen missing %q: %s", want, display)
		}
	}
	if strings.Contains(display, "token_hash") || strings.Contains(display, "PRIVATE_CREDENTIAL") {
		t.Fatalf("authentication screen exposed credential internals: %s", display)
	}
	labels := keyboardLabels(screen.Keyboard)
	if !strings.Contains(labels, "Enable HTTP MCP auth") || !strings.Contains(labels, "Rotate HTTP MCP credential") || strings.Contains(labels, "Rotate Cloudflare") {
		t.Fatalf("transport action scope is ambiguous: %s", labels)
	}
}

func TestSettingDetailUsesCanonicalCapabilityMetadata(t *testing.T) {
	writable := config.FieldSpec{
		Key: "example.value", Label: "Example", Description: "Canonical example",
		Kind: config.FieldString, ApplicationOwner: "settings", Writable: true,
		Clearable: true, Rotatable: true, Revealable: true, Verifiable: true, Secret: true,
	}
	dispatcher := &domainTestDispatcher{values: map[capability.ID]any{
		capability.ConfigGet: application.SettingResult{Spec: writable, Value: "sec********alue"},
	}}
	ui, owner := newDomainTestInterface(t, dispatcher)
	screen, err := ui.settingDetailScreen(t.Context(), owner, ActionState{Route: RouteSetting, ResourceID: writable.Key})
	if err != nil {
		t.Fatal(err)
	}
	labels := keyboardLabels(screen.Keyboard)
	for _, want := range []string{"Set", "Clear", "Rotate", "Reveal", "Verify"} {
		if !strings.Contains(labels, want) {
			t.Fatalf("metadata-driven setting control %q missing: %s", want, labels)
		}
	}

	readonly := writable
	readonly.Key = "example.readonly"
	readonly.Writable, readonly.Clearable, readonly.Rotatable, readonly.Revealable, readonly.Verifiable = false, false, false, false, false
	dispatcher.values[capability.ConfigGet] = application.SettingResult{Spec: readonly, Value: "derived"}
	screen, err = ui.settingDetailScreen(t.Context(), owner, ActionState{Route: RouteSetting, ResourceID: readonly.Key})
	if err != nil {
		t.Fatal(err)
	}
	labels = keyboardLabels(screen.Keyboard)
	for _, forbidden := range []string{"Set", "Clear", "Rotate", "Reveal", "Verify"} {
		if strings.Contains(labels, forbidden) {
			t.Fatalf("read-only setting exposed %q: %s", forbidden, labels)
		}
	}
}

func TestTelemetryScreenNeverRendersEndpointOrIdentityValue(t *testing.T) {
	ui, owner := newDomainTestInterface(t, &domainTestDispatcher{})
	screen, err := ui.telemetryScreen(owner, application.TelemetryStatus{
		PersistedEnabled: true, EffectiveEnabled: false, Source: "environment",
		EnvironmentOverride: true, EndpointAvailable: true, EndpointHost: "secret.telemetry.example",
		Product: "codemcp", IdentityPresent: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	text := RichFallback(screen.Rich).Text
	if strings.Contains(text, "secret.telemetry.example") {
		t.Fatalf("telemetry endpoint leaked: %q", text)
	}
	for _, want := range []string{"Configured", "Effective", "Source", "Transport", "Identity"} {
		if !strings.Contains(text, want) {
			t.Fatalf("telemetry status missing %q: %q", want, text)
		}
	}
}

func TestTypeSafeScreenUsesCanonicalMaskedCredentialPreview(t *testing.T) {
	dispatcher := &domainTestDispatcher{values: map[capability.ID]any{
		capability.IntegrationTypeSafeStatus: application.TypeSafeStatus{
			Enabled: true, APIKeyConfigured: true, State: application.TypeSafeReady, Model: "jev", TimeoutMS: 3000,
		},
		capability.ConfigGet: application.SettingResult{
			Spec:  config.FieldSpec{Key: "integrations.typesafe.api_key", Label: "TypeSafe API key", Secret: true},
			Value: "sk-t********cret",
		},
	}}
	ui, owner := newDomainTestInterface(t, dispatcher)
	screen, err := ui.integrationScreen(t.Context(), owner, ActionState{Route: RouteIntegration, ResourceID: "typesafe"})
	if err != nil {
		t.Fatal(err)
	}
	text := RichFallback(screen.Rich).Text
	if !strings.Contains(text, "sk-t********cret") || strings.Contains(text, "configured") {
		t.Fatalf("TypeSafe credential presentation=%q", text)
	}
}

func TestIntegrationsScreenKeepsEveryIntegrationReachable(t *testing.T) {
	dispatcher := &domainTestDispatcher{errors: map[capability.ID]error{
		capability.ConfigList:                 context.Canceled,
		capability.IntegrationRTKStatus:       context.Canceled,
		capability.IntegrationCodeGraphStatus: context.Canceled,
		capability.IntegrationCFStatus:        context.Canceled,
		capability.IntegrationTypeSafeStatus:  context.Canceled,
		capability.TelemetryStatus:            context.Canceled,
	}}
	ui, owner := newDomainTestInterface(t, dispatcher)
	screen, err := ui.integrationsScreen(t.Context(), owner)
	if err != nil {
		t.Fatal(err)
	}
	wantRows := [][]string{
		{"Ponytail", "Caveman", "Fanout"},
		{"RTK", "CodeGraph", "TypeSafe"},
		{"Telemetry"},
		{"« Back", "⌂ Home"},
	}
	if len(screen.Keyboard) != len(wantRows) {
		t.Fatalf("integration keyboard rows=%d want=%d: %#v", len(screen.Keyboard), len(wantRows), screen.Keyboard)
	}
	for rowIndex, want := range wantRows {
		row := screen.Keyboard[rowIndex]
		if len(row) != len(want) {
			t.Fatalf("integration keyboard row %d len=%d want=%d: %#v", rowIndex, len(row), len(want), row)
		}
		for buttonIndex, label := range want {
			if row[buttonIndex].Text != label {
				t.Fatalf("integration keyboard[%d][%d]=%q want=%q", rowIndex, buttonIndex, row[buttonIndex].Text, label)
			}
			if rowIndex < len(wantRows)-1 && row[buttonIndex].Role != ButtonRoleResource {
				t.Fatalf("integration resource button role=%q want=%q", row[buttonIndex].Role, ButtonRoleResource)
			}
		}
	}
	if err := validateKeyboard(screen.Keyboard); err != nil {
		t.Fatalf("integration keyboard invalid: %v", err)
	}
}

func TestFanoutIntegrationScreenUsesCanonicalSettings(t *testing.T) {
	dispatcher := &domainTestDispatcher{values: map[capability.ID]any{
		capability.ConfigList: []application.SettingResult{
			{Spec: config.FieldSpec{Key: "integrations.fanout.active", Label: "Fanout active"}, Value: "true"},
			{Spec: config.FieldSpec{Key: "integrations.fanout.mode", Label: "Fanout mode"}, Value: "aggressive"},
		},
	}}
	ui, owner := newDomainTestInterface(t, dispatcher)
	screen, err := ui.integrationScreen(t.Context(), owner, ActionState{Route: RouteIntegration, ResourceID: "fanout"})
	if err != nil {
		t.Fatal(err)
	}
	text := RichFallback(screen.Rich).Text
	for _, want := range []string{"Fanout", "Fanout active", "Enabled", "Fanout mode", "Aggressive"} {
		if !strings.Contains(text, want) {
			t.Fatalf("Fanout integration screen missing %q: %q", want, text)
		}
	}
	labels := keyboardLabels(screen.Keyboard)
	if !strings.Contains(labels, "Disable") || !strings.Contains(labels, "Mode") {
		t.Fatalf("Fanout integration actions=%q", labels)
	}
}

func TestAuthorizedUsersUsesManualIDInputOnly(t *testing.T) {
	dispatcher := &domainTestDispatcher{values: map[capability.ID]any{
		capability.ConfigGet: application.SettingResult{Value: "42"},
	}}
	ui, owner := newDomainTestInterface(t, dispatcher)
	screen, err := ui.authorizedUsersScreen(t.Context(), owner)
	if err != nil {
		t.Fatal(err)
	}
	labels := keyboardLabels(screen.Keyboard)
	if !strings.Contains(labels, "Add by ID") {
		t.Fatalf("manual authorization action missing: %s", labels)
	}
	if strings.Contains(strings.ToLower(labels), "select user") {
		t.Fatalf("native user selection action remains: %s", labels)
	}
}

func TestSecretSettingResultUsesProtectedMessage(t *testing.T) {
	api := &settingsTestAPI{}
	runtime := &Runtime{api: api, generation: 7, health: Health{Running: true, Enabled: true, AuthorizationConfigured: true}}
	ui, err := NewInterface(InterfaceOptions{Runtime: runtime, Dispatcher: &domainTestDispatcher{}})
	if err != nil {
		t.Fatal(err)
	}
	owner := ViewOwner{ChatID: 42, UserID: 42, Generation: 7}
	_, handled, err := ui.settingsOperationResultScreen(t.Context(), owner, ActionState{Back: RouteSettings, SecretInput: true}, capability.Spec{}, application.SettingResult{
		Spec: config.FieldSpec{Key: "secret.key", Label: "Secret", Secret: true}, Value: "prefix********suffix",
	})
	if err != nil || !handled {
		t.Fatalf("handled=%v err=%v", handled, err)
	}
	if len(api.richOptions) != 1 || !api.richOptions[0].ProtectContent {
		t.Fatalf("secret result options=%#v", api.richOptions)
	}
}

func TestSecretSettingInputIsProtectedAndReplyIsDeleted(t *testing.T) {
	api := &settingsTestAPI{}
	runtime := &Runtime{api: api, generation: 7, health: Health{Running: true, Enabled: true, AuthorizationConfigured: true}}
	dispatcher := &domainTestDispatcher{values: map[capability.ID]any{
		capability.ConfigGet: application.SettingResult{
			Spec: config.FieldSpec{
				Key: "telegram.token", Label: "Telegram bot token", Description: "Token used to authenticate the Telegram bot.",
				Kind: config.FieldString, Editable: true, Writable: true, Secret: true,
			},
			Value: "123********xyz",
		},
		capability.ConfigSet: application.SettingResult{
			Spec:  config.FieldSpec{Key: "telegram.token", Label: "Telegram bot token", Secret: true},
			Value: "123********xyz",
		},
	}}
	ui, err := NewInterface(InterfaceOptions{Runtime: runtime, Dispatcher: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	owner := ViewOwner{ChatID: 42, UserID: 42, Generation: 7}
	state := ActionState{
		Route: RouteOperation, Back: RouteAuth, Operation: capability.ConfigSet,
		ResourceID: "telegram.token", InputKind: inputSettingSet, SecretInput: true,
	}
	descriptor, handled, err := ui.settingsInputFlow(t.Context(), state)
	if err != nil || !handled {
		t.Fatalf("secret setting flow handled=%v err=%v", handled, err)
	}
	state.InputFlow = newInputFlowState(descriptor)
	if err := ui.beginInputFlowReply(t.Context(), owner, 99, state); err != nil {
		t.Fatal(err)
	}
	if len(api.richOptions) != 1 || !api.richOptions[0].ProtectContent {
		t.Fatalf("secret input prompt options=%#v", api.richOptions)
	}
	if !ui.handleActionInput(t.Context(), Update{Message: &Message{
		MessageID: 101, Chat: Chat{ID: 42, Type: "private"}, From: &User{ID: 42}, Text: "raw-secret-value",
		ReplyToMessage: &Message{MessageID: 100},
	}}) {
		t.Fatal("secret input was not consumed")
	}
	if !slices.Contains(api.deleted, int64(101)) {
		t.Fatalf("secret reply was not deleted: %#v", api.deleted)
	}
}

func TestWritableManagedSecretInventoryUsesProtectedTelegramInputState(t *testing.T) {
	api := &settingsTestAPI{}
	dispatcher := &domainTestDispatcher{values: map[capability.ID]any{}}
	runtime := &Runtime{api: api, generation: 7, health: Health{Running: true, Enabled: true, AuthorizationConfigured: true}}
	ui, err := NewInterface(InterfaceOptions{Runtime: runtime, Dispatcher: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	owner := ViewOwner{ChatID: 42, UserID: 42, Generation: 7}
	count := 0
	for _, spec := range config.Settings() {
		if !spec.Secret || !spec.Writable {
			continue
		}
		count++
		key := spec.Key
		if spec.Selector != nil {
			key = strings.Replace(spec.Selector.Template, "<id>", "ollama", 1)
			spec.Key = key
		}
		configured := true
		dispatcher.values[capability.ConfigGet] = application.SettingResult{Spec: spec, Value: "prefix********suffix", Configured: &configured}
		screen, err := ui.settingDetailScreen(t.Context(), owner, ActionState{Route: RouteSettings, Back: RouteSettings, ResourceID: key})
		if err != nil {
			t.Fatalf("setting detail %s: %v", key, err)
		}
		var set Button
		for _, row := range screen.Keyboard {
			for _, button := range row {
				if button.Text == "Set" {
					set = button
				}
			}
		}
		if set.CallbackData == "" {
			t.Fatalf("managed secret %s has no set action", key)
		}
		ref, err := ui.callbacks.Decode(set.CallbackData)
		if err != nil {
			t.Fatalf("decode %s set action: %v", key, err)
		}
		stored, err := ui.states.Get(ref.Token, owner)
		if err != nil {
			t.Fatalf("load %s set state: %v", key, err)
		}
		state, ok := stored.(ActionState)
		if !ok || !state.SecretInput || state.InputKind != inputSettingSet || state.ResourceID != key {
			t.Fatalf("managed secret %s state=%#v", key, stored)
		}
	}
	if count == 0 {
		t.Fatal("writable managed-secret inventory unexpectedly empty")
	}

	for _, key := range []string{"transports.http.mcp.auth.token"} {
		spec, ok := config.SettingByKey(key)
		if !ok || spec.Writable || !spec.Rotatable || spec.ValueRole != config.SettingValueGenerated {
			t.Fatalf("generated credential metadata drift for %s: %#v", key, spec)
		}
	}
}

func TestRemovingLastAuthorizedUserAtomicallyDisablesTelegram(t *testing.T) {
	dispatcher := &domainTestDispatcher{values: map[capability.ID]any{
		capability.ConfigGet: application.SettingResult{
			Spec:  config.FieldSpec{Key: "telegram.allowed_user_ids", Label: "Telegram authorized users"},
			Value: "42",
		},
	}}
	ui, owner := newDomainTestInterface(t, dispatcher)
	screen, err := ui.authorizedUsersScreen(t.Context(), owner)
	if err != nil {
		t.Fatal(err)
	}
	var remove Button
	for _, row := range screen.Keyboard {
		for _, button := range row {
			if button.Text == "Remove 42" {
				remove = button
			}
		}
	}
	if remove.CallbackData == "" {
		t.Fatal("last-user remove action missing")
	}
	ref, err := ui.callbacks.Decode(remove.CallbackData)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := ui.states.Get(ref.Token, owner)
	if err != nil {
		t.Fatal(err)
	}
	state := stored.(ActionState)
	input := state.Input.(application.ConfigSetInput)
	if input.Action != "apply" || len(input.Changes) != 2 || input.Changes[0].Key != "telegram.allowed_user_ids" || input.Changes[1].Key != "telegram.enabled" || input.Changes[1].Value != "false" {
		t.Fatalf("last-user removal input=%#v", input)
	}
}
