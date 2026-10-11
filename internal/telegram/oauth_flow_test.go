package telegram

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
)

type telegramOAuthTestAPI struct {
	interactiveTestAPI
	mu            sync.Mutex
	nextMessageID int64
	prompts       []int64
	options       []RichMessageOptions
	deleted       []int64
	failDelete    bool
}

func (a *telegramOAuthTestAPI) SendRichMessage(_ context.Context, _ int64, screen Screen, opts RichMessageOptions) (int64, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.nextMessageID++
	id := a.nextMessageID
	a.prompts = append(a.prompts, id)
	a.options = append(a.options, opts)
	a.sent = append(a.sent, screen)
	return id, nil
}
func (a *telegramOAuthTestAPI) SendChatAction(context.Context, int64, string) error { return nil }
func (a *telegramOAuthTestAPI) DeleteMessage(_ context.Context, _ int64, id int64) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.deleted = append(a.deleted, id)
	if a.failDelete {
		return errors.New("Bot API deletion denied; SECRET_MUST_NOT_LEAK")
	}
	return nil
}

type telegramOAuthTestDispatcher struct {
	mu           sync.Mutex
	calls        []application.DispatchRequest
	values       map[capability.ID]any
	failComplete error
}

func (d *telegramOAuthTestDispatcher) Dispatch(_ context.Context, req application.DispatchRequest) (application.DispatchResult, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.calls = append(d.calls, req)
	if req.Operation == capability.UpstreamAuthComplete && d.failComplete != nil {
		return application.DispatchResult{}, d.failComplete
	}
	return application.DispatchResult{Operation: req.Operation, Value: d.values[req.Operation]}, nil
}
func (d *telegramOAuthTestDispatcher) count(id capability.ID) int {
	d.mu.Lock()
	defer d.mu.Unlock()
	n := 0
	for _, r := range d.calls {
		if r.Operation == id {
			n++
		}
	}
	return n
}

func newTelegramOAuthHarness(t *testing.T) (*Interface, *telegramOAuthTestAPI, *telegramOAuthTestDispatcher, ViewOwner, *[]string) {
	t.Helper()
	api := &telegramOAuthTestAPI{nextMessageID: 100}
	runtime := &Runtime{
		api: api, generation: 7, config: config.TelegramConfig{Enabled: true, AllowedUserIDs: []int64{42, 43}},
		health:           Health{Running: true, Enabled: true, AuthorizationConfigured: true},
		deliveryInterval: -1,
	}
	d := &telegramOAuthTestDispatcher{values: map[capability.ID]any{
		capability.UpstreamAuthComplete: mcpoauth.Status{ServerID: "alpha", Configured: true, HasRefreshToken: true},
	}}
	cancelled := []string{}
	ui, err := NewInterface(InterfaceOptions{Runtime: runtime, Dispatcher: d, OAuthCancel: func(s string) { cancelled = append(cancelled, s) }})
	if err != nil {
		t.Fatal(err)
	}
	return ui, api, d, ViewOwner{ChatID: 42, UserID: 42, Generation: 7}, &cancelled
}

func testTelegramOAuthFlow(id string) mcpoauth.FlowSession {
	return mcpoauth.FlowSession{
		ID:               id,
		AuthorizationURL: "https://login.example/authorize?state=test-state",
		ExpiresAt:        time.Now().Add(8 * time.Minute),
	}
}
func makeTelegramOAuthScreen(t *testing.T, ui *Interface, owner ViewOwner, id, session string) Screen {
	t.Helper()
	screen, err := ui.beginTelegramOAuth(t.Context(), owner, ActionState{
		Route: RouteOperation, Back: RouteUpstream, Operation: capability.UpstreamAuthLogin,
		ResourceID: id,
	}, testTelegramOAuthFlow(session))
	if err != nil {
		t.Fatal(err)
	}
	return screen
}
func sendTelegramOAuthReply(ui *Interface, owner ViewOwner, promptID, messageID int64, text string, document *Document) {
	ui.Handle(context.Background(), Update{Message: &Message{
		MessageID: messageID, Chat: Chat{ID: owner.ChatID, Type: "private"}, From: &User{ID: owner.UserID},
		Text: text, Document: document, ReplyToMessage: &Message{MessageID: promptID},
	}})
}

func TestTelegramOAuthLoginUsesOptionalExactRedirectURINotAdminOrigin(t *testing.T) {
	ui, _, _, _, _ := newTelegramOAuthHarness(t)
	desc, handled, err := ui.networkInputFlow(t.Context(), ActionState{InputKind: inputUpstreamOAuthLogin, ResourceID: "alpha"})
	if err != nil || !handled || len(desc.Fields) != 1 {
		t.Fatalf("unexpected OAuth login flow: handled=%t err=%v", handled, err)
	}
	field := desc.Fields[0]
	if field.Key != "redirect_uri" || field.Required || field.Secret {
		t.Fatalf("old redirect origin required: %#v", field)
	}
	got, err := desc.Build(inputFlowData{values: map[string]string{}, set: map[string]bool{}})
	if err != nil {
		t.Fatal(err)
	}
	if input := got.(application.UpstreamOAuthInput); input.RedirectOrigin != "" || input.RedirectURI != "" {
		t.Fatalf("OAuth login still references admin origin: %#v", input)
	}
	valid := "https://registered.example/callback"
	if err := field.Validate(valid); err != nil {
		t.Fatal(err)
	}
	got, err = desc.Build(inputFlowData{values: map[string]string{"redirect_uri": valid}, set: map[string]bool{"redirect_uri": true}})
	if err != nil || got.(application.UpstreamOAuthInput).RedirectURI != valid {
		t.Fatalf("custom redirect mismatch: %#v %v", got, err)
	}
	for _, invalid := range []string{"http://remote.example/callback", "https://registered.example/callback?token=x", "http://person@127.0.0.1/cb"} {
		if err := field.Validate(invalid); err == nil {
			t.Fatalf("unsafe redirect accepted: %q", invalid)
		}
	}
}

func TestTelegramOAuthPrivateSessionProtectedReplyCompletionNeverEchoesSecrets(t *testing.T) {
	ui, api, d, owner, cancelled := newTelegramOAuthHarness(t)
	screen := makeTelegramOAuthScreen(t, ui, owner, "alpha", "flow-a")
	if len(api.prompts) != 1 || !api.options[0].ProtectContent || api.options[0].ForceReplyPlaceholder == "" {
		t.Fatalf("callback prompt not protected: %#v", api.options)
	}
	if !strings.Contains(keyboardLabels(screen.Keyboard), "Cancel OAuth") ||
		!strings.Contains(keyboardLabels(screen.Keyboard), "Open authorization") {
		t.Fatalf("login guidance not actionable: %#v", screen.Keyboard)
	}
	if strings.Contains(screenText(screen), "flow-a") {
		t.Fatal("flow correlation ID leaked")
	}
	secret := "http://127.0.0.1:37423/oauth/callback?code=PRIVATE_CODE&state=PRIVATE_STATE"
	sendTelegramOAuthReply(ui, owner, api.prompts[0], 411, secret, nil)
	if d.count(capability.UpstreamAuthComplete) != 1 {
		t.Fatal("callback never dispatched")
	}
	typed, ok := d.calls[0].Input.(application.UpstreamOAuthCompleteInput)
	if !ok || typed.ID != "alpha" || typed.SessionID != "flow-a" || typed.CallbackURL != secret {
		t.Fatal("typed Go operation lost correlation")
	}
	if len(api.deleted) != 1 || api.deleted[0] != 411 {
		t.Fatalf("callback message not deleted: %v", api.deleted)
	}
	if len(api.edited) == 0 || !strings.Contains(screenText(api.edited[len(api.edited)-1]), "Upstream OAuth") {
		t.Fatalf("safe success screen missing: %#v", api.edited)
	}
	for _, s := range api.edited {
		if strings.Contains(screenText(s), secret) || strings.Contains(screenText(s), "PRIVATE_CODE") ||
			strings.Contains(screenText(s), "PRIVATE_STATE") {
			t.Fatal("callback data echoed to Telegram")
		}
	}
	if _, found := ui.oauthSession(owner, "alpha", "flow-a"); found {
		t.Fatal("completed session remains pending")
	}
	if len(*cancelled) != 1 || (*cancelled)[0] != "flow-a" {
		t.Fatalf("session cleanup not applied: %v", *cancelled)
	}
	// Repeated reply to the consumed protected prompt is not a second operation.
	sendTelegramOAuthReply(ui, owner, api.prompts[0], 412, secret, nil)
	if d.count(capability.UpstreamAuthComplete) != 1 {
		t.Fatal("replay dispatched twice")
	}
}

func TestTelegramOAuthForeignUserGroupAndWrongPromptCannotComplete(t *testing.T) {
	ui, api, d, owner, _ := newTelegramOAuthHarness(t)
	_ = makeTelegramOAuthScreen(t, ui, owner, "alpha", "flow-a")
	promptID := api.prompts[0]
	for _, tc := range []struct {
		name    string
		message Message
	}{
		{"other user", Message{MessageID: 501, Chat: Chat{ID: 42, Type: "private"}, From: &User{ID: 43}, ReplyToMessage: &Message{MessageID: promptID}, Text: "https://evil/callback?code=ABC"}},
		{"group chat", Message{MessageID: 502, Chat: Chat{ID: 42, Type: "supergroup"}, From: &User{ID: 42}, ReplyToMessage: &Message{MessageID: promptID}, Text: "https://evil/callback?code=ABC"}},
		{"other chat", Message{MessageID: 503, Chat: Chat{ID: 43, Type: "private"}, From: &User{ID: 42}, ReplyToMessage: &Message{MessageID: promptID}, Text: "https://evil/callback?code=ABC"}},
		{"wrong prompt", Message{MessageID: 504, Chat: Chat{ID: 42, Type: "private"}, From: &User{ID: 42}, ReplyToMessage: &Message{MessageID: 999}, Text: "https://evil/callback?code=ABC"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ui.Handle(t.Context(), Update{Message: &tc.message})
			if d.count(capability.UpstreamAuthComplete) != 0 {
				t.Fatal("foreign callback executed")
			}
		})
	}
	if _, ok := ui.oauthSession(owner, "alpha", "flow-a"); !ok {
		t.Fatal("foreign callback consumed session")
	}
}

func TestTelegramOAuthGroupCallbackButtonCannotBeginSession(t *testing.T) {
	ui, api, d, owner, _ := newTelegramOAuthHarness(t)
	state := ActionState{Route: RouteOperation, Operation: capability.UpstreamAuthLogin,
		Back: RouteUpstream, ResourceID: "alpha", InputKind: inputUpstreamOAuthLogin}
	btn, err := ui.stateButton(owner, "OAuth login", CallbackOpen, state)
	if err != nil {
		t.Fatal(err)
	}
	ui.handleCallback(t.Context(), Update{CallbackQuery: &CallbackQuery{
		ID: "callback-group", From: User{ID: 42},
		Message: &Message{MessageID: 888, Chat: Chat{ID: 42, Type: "supergroup"}},
		Data:    btn.CallbackData,
	}})
	if d.count(capability.UpstreamAuthLogin) != 0 || len(api.prompts) != 0 {
		t.Fatal("group OAuth callback attempted login")
	}
	if len(api.answers) == 0 || !strings.Contains(api.answers[len(api.answers)-1], "private chat") {
		t.Fatalf("group authorization was not denied: %v", api.answers)
	}
}

func TestTelegramOAuthRejectsCrossSessionAndSupportsMultipleUpstreams(t *testing.T) {
	ui, api, d, owner, _ := newTelegramOAuthHarness(t)
	_ = makeTelegramOAuthScreen(t, ui, owner, "alpha", "flow-a")
	_ = makeTelegramOAuthScreen(t, ui, owner, "beta", "flow-b")
	if len(api.prompts) != 2 {
		t.Fatal("multi-upstream login did not create two prompts")
	}
	for _, tc := range []struct {
		id, flow string
		prompt   int64
	}{
		{"alpha", "flow-a", api.prompts[0]}, {"beta", "flow-b", api.prompts[1]},
	} {
		p, ok := ui.oauthSession(owner, tc.id, tc.flow)
		if !ok || p.PromptID != tc.prompt {
			t.Fatalf("wrong upstream/session binding: %#v %t", p, ok)
		}
	}
	// One server's valid prompt cannot mutate another server.
	sendTelegramOAuthReply(ui, owner, api.prompts[1], 611, "https://callback.example?code=ONLY_BETA", nil)
	if d.count(capability.UpstreamAuthComplete) != 1 {
		t.Fatal("beta callback missing")
	}
	data := d.calls[0].Input.(application.UpstreamOAuthCompleteInput)
	if data.ID != "beta" || data.SessionID != "flow-b" {
		t.Fatalf("session misbound: %#v", data)
	}
	if _, exists := ui.oauthSession(owner, "alpha", "flow-a"); !exists {
		t.Fatal("alpha session lost during beta reply")
	}
}

func TestTelegramOAuthInvalidCallbackRetryAndExplicitCancellation(t *testing.T) {
	ui, api, d, owner, cancelled := newTelegramOAuthHarness(t)
	d.failComplete = errors.New("OAuth callback URL contains duplicate security parameters")
	screen := makeTelegramOAuthScreen(t, ui, owner, "alpha", "flow-a")
	sendTelegramOAuthReply(ui, owner, api.prompts[0], 720, "https://localhost/cb?state=x&state=x", nil)
	if d.count(capability.UpstreamAuthComplete) != 1 {
		t.Fatal("invalid callback never reached canonical parser")
	}
	if _, exists := ui.oauthSession(owner, "alpha", "flow-a"); !exists {
		t.Fatal("rejected callback destroyed valid session")
	}
	latest := api.edited[len(api.edited)-1]
	if !strings.Contains(keyboardLabels(latest.Keyboard), "Retry callback") {
		t.Fatal("missing callback retry")
	}
	if strings.Contains(screenText(latest), "state=x") || strings.Contains(screenText(latest), "duplicate security parameters") {
		t.Fatal("callback error was echoed")
	}
	// The signed Retry callback creates a NEW protected prompt for the SAME pending session.
	button := latest.Keyboard[0][0]
	ui.Handle(t.Context(), Update{CallbackQuery: &CallbackQuery{ID: "retry", From: User{ID: 42},
		Message: &Message{Chat: Chat{ID: 42, Type: "private"}, MessageID: 990}, Data: button.CallbackData}})
	if len(api.prompts) != 2 || !api.options[1].ProtectContent {
		t.Fatal("retry did not protect new prompt")
	}
	if p, _ := ui.oauthSession(owner, "alpha", "flow-a"); p.PromptID != api.prompts[1] {
		t.Fatal("retry did not replace stale prompt")
	}
	// Cancel the pending Go session AND disable any future Telegram reply.
	var cancel Button
	for _, row := range screen.Keyboard {
		for _, b := range row {
			if b.Text == "Cancel OAuth" {
				cancel = b
			}
		}
	}
	if cancel.CallbackData == "" {
		t.Fatal("missing cancel control")
	}
	ui.Handle(t.Context(), Update{CallbackQuery: &CallbackQuery{ID: "cancel", From: User{ID: 42},
		Message: &Message{Chat: Chat{ID: 42, Type: "private"}, MessageID: 990}, Data: cancel.CallbackData}})
	if len(*cancelled) != 1 || (*cancelled)[0] != "flow-a" {
		t.Fatalf("Go session not cancelled: %v", *cancelled)
	}
	if _, exists := ui.oauthSession(owner, "alpha", "flow-a"); exists {
		t.Fatal("cancelled session remains pending")
	}
	sendTelegramOAuthReply(ui, owner, api.prompts[1], 721, "https://callback.example?code=AFTER_CANCEL", nil)
	if d.count(capability.UpstreamAuthComplete) != 1 {
		t.Fatal("cancelled callback dispatched")
	}
}

func TestTelegramOAuthExpiredGenerationAndDeletionFailureFailClosed(t *testing.T) {
	ui, api, d, owner, _ := newTelegramOAuthHarness(t)
	_ = makeTelegramOAuthScreen(t, ui, owner, "alpha", "flow-a")
	ui.oauthMu.Lock()
	exp := ui.oauthPending["flow-a"]
	exp.ExpiresAt = time.Now().Add(-time.Second)
	ui.oauthPending["flow-a"] = exp
	ui.oauthMu.Unlock()
	sendTelegramOAuthReply(ui, owner, api.prompts[0], 802, "https://callback.example?code=EXPIRED", nil)
	if d.count(capability.UpstreamAuthComplete) != 0 {
		t.Fatal("expired session dispatched")
	}
	_ = makeTelegramOAuthScreen(t, ui, owner, "alpha", "flow-new")
	ui.runtime.generation++
	sendTelegramOAuthReply(ui, owner, api.prompts[1], 803, "https://callback.example?code=STALE", nil)
	if d.count(capability.UpstreamAuthComplete) != 0 {
		t.Fatal("stale runtime generation dispatched")
	}
	ui.runtime.generation--
	_ = makeTelegramOAuthScreen(t, ui, owner, "alpha", "flow-del")
	api.failDelete = true
	sendTelegramOAuthReply(ui, owner, api.prompts[2], 804, "https://callback.example?code=PRIVATE_DELETE_SECRET", nil)
	if d.count(capability.UpstreamAuthComplete) != 1 {
		t.Fatal("delete failure blocked unrelated credential exchange")
	}
	foundWarning := false
	for _, screen := range api.edited {
		if strings.Contains(screenText(screen), "PRIVATE_DELETE_SECRET") || strings.Contains(screenText(screen), "SECRET_MUST_NOT_LEAK") {
			t.Fatal("sensitive callback or API deletion error appeared in Telegram")
		}
		if strings.Contains(screenText(screen), "Delete callback message") {
			foundWarning = true
		}
	}
	if !foundWarning {
		t.Fatal("delete failure did not warn user to remove callback message")
	}
}

func TestTelegramOAuthExpiredPromptAfterInputStoreTTLEvictsIsStillDeleted(t *testing.T) {
	ui, api, dispatcher, owner, cancelled := newTelegramOAuthHarness(t)
	_ = makeTelegramOAuthScreen(t, ui, owner, "alpha", "flow-old")
	prompt := api.prompts[0]
	ui.inputs.mu.Lock()
	entry := ui.inputs.entries[prompt]
	entry.ExpiresAt = time.Now().Add(-time.Second)
	ui.inputs.entries[prompt] = entry
	ui.inputs.mu.Unlock()
	ui.oauthMu.Lock()
	session := ui.oauthPending["flow-old"]
	session.ExpiresAt = time.Now().Add(-time.Second)
	ui.oauthPending["flow-old"] = session
	ui.oauthMu.Unlock()
	secret := "http://127.0.0.1/oauth/callback?code=PRIVATE_EXPIRED_CODE"
	sendTelegramOAuthReply(ui, owner, prompt, 991, secret, nil)
	if dispatcher.count(capability.UpstreamAuthComplete) != 0 {
		t.Fatal("expired callback reached the operator")
	}
	if len(api.deleted) == 0 || api.deleted[0] != 991 {
		t.Fatalf("expired sensitive Telegram reply was not deleted: %#v", api.deleted)
	}
	if len(*cancelled) != 1 || (*cancelled)[0] != "flow-old" {
		t.Fatalf("expired Go session was not cancelled: %#v", *cancelled)
	}
	if _, ok := ui.oauthSession(owner, "alpha", "flow-old"); ok {
		t.Fatal("expired OAuth session remains active")
	}
	for _, screen := range api.edited {
		if strings.Contains(screenText(screen), secret) || strings.Contains(screenText(screen), "PRIVATE_EXPIRED_CODE") {
			t.Fatal("expired callback secret was echoed")
		}
	}
}

func TestTelegramOAuthDenialAfterConsumedFlowRequestsFreshLogin(t *testing.T) {
	ui, api, d, owner, _ := newTelegramOAuthHarness(t)
	d.failComplete = fmt.Errorf("OAuth authorization failed; start a new login session")
	_ = makeTelegramOAuthScreen(t, ui, owner, "alpha", "flow-a")
	sendTelegramOAuthReply(ui, owner, api.prompts[0], 911, "https://callback.example?error=access_denied", nil)
	if d.count(capability.UpstreamAuthComplete) != 1 {
		t.Fatal("OAuth denial never dispatched")
	}
	if _, ok := ui.oauthSession(owner, "alpha", "flow-a"); ok {
		t.Fatal("consumed flow still pending")
	}
	if strings.Contains(keyboardLabels(api.edited[len(api.edited)-1].Keyboard), "Retry callback") {
		t.Fatal("consumed code was incorrectly made retryable")
	}
}
