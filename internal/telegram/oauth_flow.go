package telegram

import (
	"context"
	"errors"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
)

// telegramOAuthSession holds only safe correlation data. OAuth code, state,
// PKCE verifier and tokens remain exclusively in Go's FlowManager/secretstore.
type telegramOAuthSession struct {
	Owner     ViewOwner
	ServerID  string
	SessionID string
	PromptID  int64
	ExpiresAt time.Time
	Busy      bool
}

const maxTelegramOAuthSessionsPerOwner = 4

func telegramPrivateOwner(owner ViewOwner, chat Chat) bool {
	return chat.Type == "private" && owner.ChatID > 0 && owner.ChatID == owner.UserID && chat.ID == owner.ChatID
}

func (ui *Interface) cancelOAuthSession(sessionID string) {
	if ui != nil && ui.oauthCancel != nil && sessionID != "" {
		ui.oauthCancel(sessionID)
	}
}

func (ui *Interface) beginTelegramOAuth(ctx context.Context, owner ViewOwner, state ActionState, flow mcpoauth.FlowSession) (Screen, error) {
	if owner.ChatID <= 0 || owner.ChatID != owner.UserID || flow.ID == "" || state.ResourceID == "" || !flow.ExpiresAt.After(time.Now()) {
		ui.cancelOAuthSession(flow.ID)
		return Screen{}, errors.New("OAuth authorization requires a valid private-chat session")
	}
	spec, _ := capability.Lookup(capability.UpstreamAuthLogin)
	screen, _, err := ui.networkOperationResultScreen(owner, state, spec, flow)
	if err != nil {
		ui.cancelOAuthSession(flow.ID)
		return Screen{}, err
	}
	pending := telegramOAuthSession{
		Owner: owner, ServerID: state.ResourceID, SessionID: flow.ID, ExpiresAt: flow.ExpiresAt,
	}
	ui.oauthMu.Lock()
	count := 0
	for id, active := range ui.oauthPending {
		if !active.ExpiresAt.After(time.Now()) || active.Owner.Generation != ui.runtime.Generation() {
			delete(ui.oauthPending, id)
			ui.inputs.Delete(active.PromptID)
			continue
		}
		if active.Owner == owner && active.ExpiresAt.After(time.Now()) {
			count++
		}
	}
	if count >= maxTelegramOAuthSessionsPerOwner {
		ui.oauthMu.Unlock()
		ui.cancelOAuthSession(flow.ID)
		return Screen{}, errors.New("too many pending OAuth sessions; cancel a session before starting another")
	}
	// Reserve while holding the lock: parallel logins cannot bypass the
	// per-owner cap while sending their protected ForceReply prompts.
	ui.oauthPending[flow.ID] = pending
	ui.oauthMu.Unlock()
	cancel, err := ui.stateButton(owner, "Cancel OAuth", CallbackCancel, ActionState{
		Route: RouteOperation, Back: RouteUpstream, Operation: capability.UpstreamAuthLogin,
		ResourceID: state.ResourceID, ParentID: flow.ID, InputKind: inputUpstreamOAuthCancel,
	})
	if err != nil {
		ui.cancelOAuthSession(flow.ID)
		return Screen{}, err
	}
	promptID, err := ui.promptOAuthCallback(ctx, pending)
	if err != nil {
		ui.oauthMu.Lock()
		delete(ui.oauthPending, flow.ID)
		ui.oauthMu.Unlock()
		ui.cancelOAuthSession(flow.ID)
		return Screen{}, err
	}
	pending.PromptID = promptID
	ui.oauthMu.Lock()
	ui.oauthPending[flow.ID] = pending
	ui.oauthMu.Unlock()
	screen.Keyboard = append(screen.Keyboard, []Button{cancel})
	return screen, nil
}

// An expired ForceReply can contain a callback URL even after InputStore has
// evicted its TTL. Delete that reply without dispatching or echoing it.
func (ui *Interface) discardExpiredOAuthReply(ctx context.Context, owner ViewOwner, message Message) bool {
	if ui == nil || message.ReplyToMessage == nil || !telegramPrivateOwner(owner, message.Chat) {
		return false
	}
	var session telegramOAuthSession
	ui.oauthMu.Lock()
	for _, pending := range ui.oauthPending {
		if pending.Owner == owner && pending.PromptID == message.ReplyToMessage.MessageID &&
			!pending.ExpiresAt.After(time.Now()) {
			session = pending
			delete(ui.oauthPending, pending.SessionID)
			break
		}
	}
	ui.oauthMu.Unlock()
	if session.SessionID == "" {
		return false
	}
	ui.inputs.Delete(session.PromptID)
	ui.cancelOAuthSession(session.SessionID)
	deleted := ui.runtime.DeleteMessage(ctx, owner.ChatID, message.MessageID) == nil
	messageText := "OAuth session expired. Start a new login before pasting another callback URL."
	if !deleted {
		messageText += " Delete the callback message manually because Telegram did not confirm deletion."
	}
	_ = ui.runtime.EditScreen(ctx, owner.ChatID, session.PromptID, Screen{Rich: BuildRichPresentation(
		NoticeBlock(ToneWarning, "OAuth expired", messageText),
	)})
	return true
}

func (ui *Interface) promptOAuthCallback(ctx context.Context, pending telegramOAuthSession) (int64, error) {
	if ui == nil || ui.inputs == nil || ui.runtime == nil || !pending.ExpiresAt.After(time.Now()) {
		return 0, errors.New("OAuth login session is expired")
	}
	screen := Screen{Rich: BuildRichPresentation(
		RichBlock{Kind: RichHeading, Title: "OAuth callback", Text: "Reply privately with the COMPLETE callback URL shown in your browser address bar."},
		RichBlock{Kind: RichDetails, Title: "Security", Text: "The callback contains a single-use authorization code. Do not send it to groups or other users. This bot will attempt to delete your reply immediately. The callback is never echoed."},
	)}
	promptID, err := ui.runtime.SendRichMessage(ctx, pending.Owner.ChatID, screen, RichMessageOptions{
		ForceReplyPlaceholder: "Paste full OAuth callback URL", ProtectContent: true,
	})
	if err != nil {
		return 0, err
	}
	err = ui.inputs.PutAction(pending.Owner, promptID, true, ActionState{
		Route: RouteOperation, Back: RouteUpstream, Operation: capability.UpstreamAuthComplete,
		ResourceID: pending.ServerID, ParentID: pending.SessionID,
		InputKind: inputUpstreamOAuthCallback, SecretInput: true,
	})
	if err != nil {
		_ = ui.runtime.DeleteMessage(ctx, pending.Owner.ChatID, promptID)
		return 0, err
	}
	return promptID, nil
}

func (ui *Interface) oauthSession(owner ViewOwner, serverID, sessionID string) (telegramOAuthSession, bool) {
	if ui == nil || sessionID == "" {
		return telegramOAuthSession{}, false
	}
	ui.oauthMu.Lock()
	defer ui.oauthMu.Unlock()
	pending, ok := ui.oauthPending[sessionID]
	return pending, ok && pending.Owner == owner && pending.ServerID == serverID && pending.ExpiresAt.After(time.Now())
}

func (ui *Interface) discardOAuthSession(ctx context.Context, owner ViewOwner, sessionID string, cancel bool) bool {
	if ui == nil {
		return false
	}
	ui.oauthMu.Lock()
	pending, ok := ui.oauthPending[sessionID]
	if !ok || pending.Owner != owner || pending.Busy {
		ui.oauthMu.Unlock()
		return false
	}
	delete(ui.oauthPending, sessionID)
	ui.oauthMu.Unlock()
	ui.inputs.Delete(pending.PromptID)
	if cancel {
		ui.cancelOAuthSession(sessionID)
	}
	_ = ui.runtime.DeleteMessage(ctx, pending.Owner.ChatID, pending.PromptID)
	return true
}

func (ui *Interface) handleOAuthControl(ctx context.Context, owner ViewOwner, messageID int64, state ActionState) {
	if ui == nil || ui.runtime == nil || owner.ChatID != owner.UserID {
		return
	}
	pending, ok := ui.oauthSession(owner, state.ResourceID, state.ParentID)
	if !ok {
		_ = ui.runtime.EditScreen(ctx, owner.ChatID, messageID, ErrorScreen(errors.New("OAuth session expired or cancelled; start a new login")))
		return
	}
	if state.InputKind == inputUpstreamOAuthCancel {
		if !ui.discardOAuthSession(ctx, owner, pending.SessionID, true) {
			return
		}
		_ = ui.runtime.EditScreen(ctx, owner.ChatID, messageID, Screen{Rich: BuildRichPresentation(
			RichBlock{Kind: RichHeading, Title: "OAuth cancelled"},
			NoticeBlock(ToneWarning, "Authorization cancelled", "Start a new login to authorize this upstream."),
		)})
		return
	}
	if state.InputKind != inputUpstreamOAuthRetry {
		return
	}
	ui.oauthMu.Lock()
	current, exists := ui.oauthPending[pending.SessionID]
	if !exists || current.Owner != owner || current.Busy {
		ui.oauthMu.Unlock()
		return
	}
	ui.oauthMu.Unlock()
	promptID, err := ui.promptOAuthCallback(ctx, pending)
	if err != nil {
		_ = ui.runtime.EditScreen(ctx, owner.ChatID, messageID, ErrorScreen(errors.New("could not create protected callback prompt; start a new login")))
		return
	}
	ui.oauthMu.Lock()
	current, exists = ui.oauthPending[pending.SessionID]
	if !exists || current.Owner != owner || current.Busy {
		ui.oauthMu.Unlock()
		ui.inputs.Delete(promptID)
		_ = ui.runtime.DeleteMessage(ctx, owner.ChatID, promptID)
		return
	}
	ui.inputs.Delete(current.PromptID)
	current.PromptID = promptID
	ui.oauthPending[pending.SessionID] = current
	ui.oauthMu.Unlock()
	_ = ui.runtime.EditScreen(ctx, owner.ChatID, messageID, Screen{Rich: BuildRichPresentation(
		RichBlock{Kind: RichHeading, Title: "OAuth callback retry"},
		NoticeBlock(TonePending, "Protected reply ready", "Reply to the new protected prompt with the callback URL for this same login session."),
	)})
}

func (ui *Interface) handleOAuthCallbackReply(ctx context.Context, owner ViewOwner, pendingInput PendingInput, message Message) {
	// Delete first, including on document, invalid URL or dispatcher errors.
	// Telegram deletion is best-effort; messages are not copied to logs/UI.
	deletionFailed := ui.runtime.DeleteMessage(ctx, owner.ChatID, message.MessageID) != nil
	action := pendingInput.Action
	if action == nil || !telegramPrivateOwner(owner, message.Chat) {
		return
	}
	pending, ok := ui.oauthSession(owner, action.ResourceID, action.ParentID)
	if !ok || pending.PromptID != pendingInput.PromptMessageID {
		_ = ui.runtime.EditScreen(ctx, owner.ChatID, pendingInput.PromptMessageID,
			ErrorScreen(errors.New("OAuth session expired or cancelled; start a new login")))
		return
	}
	ui.oauthMu.Lock()
	current, exists := ui.oauthPending[pending.SessionID]
	if !exists || current.Busy || current.PromptID != pendingInput.PromptMessageID {
		ui.oauthMu.Unlock()
		return
	}
	current.Busy = true
	ui.oauthPending[pending.SessionID] = current
	ui.oauthMu.Unlock()

	var result any
	var completionErr error
	callback := strings.TrimSpace(message.Text)
	if message.Document != nil || callback == "" || len(callback) > 16*1024 {
		completionErr = errors.New("invalid callback")
	} else if ui.dispatcher == nil {
		completionErr = errors.New("operator runtime unavailable")
	} else {
		output, err := ui.dispatcher.Dispatch(
			application.WithOperationInterface(ctx, application.OperationInterfaceTelegram),
			application.DispatchRequest{
				Operation: capability.UpstreamAuthComplete,
				Input: application.UpstreamOAuthCompleteInput{
					ID: pending.ServerID, SessionID: pending.SessionID, CallbackURL: callback,
				},
			},
		)
		completionErr = err
		if err == nil {
			result = output.Value
		}
	}
	// The backend operation is the only authority for URL parsing/exchange.
	callback = ""
	safeState := ActionState{Route: RouteOperation, Back: RouteUpstream, ResourceID: pending.ServerID, Operation: capability.UpstreamAuthComplete}
	spec, _ := capability.Lookup(capability.UpstreamAuthComplete)
	success := false
	var screen Screen
	if completionErr == nil {
		status, ok := result.(mcpoauth.Status)
		if ok && status.Configured && status.ServerID == pending.ServerID {
			screen, _, completionErr = ui.networkOperationResultScreen(owner, safeState, spec, status)
			success = completionErr == nil
		} else {
			completionErr = errors.New("invalid credential status")
		}
	}
	terminal := completionErr != nil && (strings.Contains(completionErr.Error(), "start a new login session") ||
		strings.Contains(completionErr.Error(), "not found or expired"))
	if success || terminal {
		ui.oauthMu.Lock()
		delete(ui.oauthPending, pending.SessionID)
		ui.oauthMu.Unlock()
		ui.cancelOAuthSession(pending.SessionID)
	} else {
		ui.oauthMu.Lock()
		if existing, ok := ui.oauthPending[pending.SessionID]; ok {
			existing.Busy = false
			ui.oauthPending[pending.SessionID] = existing
		}
		ui.oauthMu.Unlock()
	}
	if !success {
		message := "Callback was not accepted. Confirm the complete URL, then retry using a new protected reply."
		if terminal {
			message = "This OAuth session cannot be reused. Start a new login."
		}
		buttons := [][]Button{}
		if !terminal && pending.ExpiresAt.After(time.Now()) {
			retry, err := ui.stateButton(owner, "Retry callback", CallbackRetry, ActionState{
				Route: RouteOperation, Back: RouteUpstream, Operation: capability.UpstreamAuthComplete,
				ResourceID: pending.ServerID, ParentID: pending.SessionID, InputKind: inputUpstreamOAuthRetry,
			})
			if err == nil {
				buttons = append(buttons, []Button{retry})
			}
		}
		screen = Screen{Rich: BuildRichPresentation(
			RichBlock{Kind: RichHeading, Title: "OAuth callback"},
			NoticeBlock(ToneWarning, "Authorization pending", message),
		), Keyboard: buttons}
	}
	if deletionFailed {
		screen.Rich.Blocks = append(screen.Rich.Blocks, NoticeBlock(ToneWarning,
			"Delete callback message", "Telegram did not confirm removal of the message containing your callback URL. Delete it manually."))
	}
	_ = ui.runtime.EditScreen(ctx, owner.ChatID, pendingInput.PromptMessageID, screen)
}
