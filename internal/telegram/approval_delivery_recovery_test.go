package telegram

import (
	"context"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/notification"
)

func approvalRecoveryRuntime(root string, api *topicTestAPI, topics bool) *Runtime {
	var topicStore *topicStore
	if topics {
		topicStore = newTopicStore(root)
	}
	return &Runtime{
		root: root, api: api, topics: topicStore,
		config: config.TelegramConfig{Enabled: true, AllowedUserIDs: []int64{42}, TopicsEnabled: topics},
		health: Health{Running: true, Enabled: true, AuthorizationConfigured: true, TopicsEffective: topics},
		notificationRenderer: func(_ context.Context, _ int64, message notification.Message) (Screen, bool, error) {
			return Screen{
				Rich:     BuildRichPresentation(RichBlock{Kind: RichHeading, Title: "Approval detail: " + string(message.Kind)}),
				Keyboard: [][]Button{{{Text: "Review", CallbackData: "opaque"}}},
			}, true, nil
		},
	}
}

func TestTelegramApprovalExplanationFallsBackAfterMissingOriginalAndPersistsReplacement(t *testing.T) {
	root := t.TempDir()
	store := newTopicStore(root)
	if err := store.put(42, TopicRequests, 312); err != nil {
		t.Fatal(err)
	}
	api := &topicTestAPI{}
	runtime := approvalRecoveryRuntime(root, api, true)
	message := notification.Message{Kind: notification.KindApprovalUpdated, RequestID: "approval_missing", Title: "Explanation ready"}
	if err := runtime.SendNotification(t.Context(), message); err != nil {
		t.Fatal(err)
	}
	if len(api.richThreadScreens) != 1 || len(api.richThreadIDs) != 1 || api.richThreadIDs[0] != 312 {
		t.Fatalf("missing approval message was not replaced in Requests topic: screens=%d threads=%v",
			len(api.richThreadScreens), api.richThreadIDs)
	}
	if len(api.richThreadScreens[0].Keyboard) == 0 {
		t.Fatal("fresh approval card lost its review control")
	}
	if id := runtime.approvalMessages.get(42, message.RequestID); id != 1 {
		t.Fatalf("replacement ID was not committed: %d", id)
	}
	restarted := approvalRecoveryRuntime(root, api, true)
	if err := restarted.SendNotification(t.Context(), message); err != nil {
		t.Fatal(err)
	}
	if len(api.richThreadScreens) != 1 || len(api.editedMessageIDs) != 1 || api.editedMessageIDs[0] != 1 {
		t.Fatalf("restart did not edit persisted replacement ID: sends=%d edits=%v", len(api.richThreadScreens), api.editedMessageIDs)
	}
}

func TestTelegramApprovalStaleOriginalIsReplacedAndLaterEdited(t *testing.T) {
	root := t.TempDir()
	store := newApprovalMessageStore(root)
	if err := store.put(42, "approval_deleted", 99); err != nil {
		t.Fatal(err)
	}
	api := &topicTestAPI{editErr: &transportError{Class: transportErrorStaleMessage}}
	runtime := approvalRecoveryRuntime(root, api, false)
	updated := notification.Message{Kind: notification.KindApprovalUpdated, RequestID: "approval_deleted"}
	if err := runtime.SendNotification(t.Context(), updated); err != nil {
		t.Fatal(err)
	}
	if len(api.editedMessageIDs) != 1 || api.editedMessageIDs[0] != 99 || len(api.richGeneralScreens) != 1 {
		t.Fatalf("deleted card was not replaced: edits=%v sends=%d", api.editedMessageIDs, len(api.richGeneralScreens))
	}
	if stored := runtime.approvalMessages.get(42, updated.RequestID); stored != 1 {
		t.Fatalf("replacement reference=%d want=1", stored)
	}
	api.editErr = nil
	restarted := approvalRecoveryRuntime(root, api, false)
	if err := restarted.SendNotification(t.Context(), updated); err != nil {
		t.Fatal(err)
	}
	if len(api.richGeneralScreens) != 1 || len(api.editedMessageIDs) != 2 || api.editedMessageIDs[1] != 1 {
		t.Fatalf("later explanation update sent duplicate: edits=%v sends=%d", api.editedMessageIDs, len(api.richGeneralScreens))
	}
}

func TestTelegramApprovalUncertainEditFailureRetainsReferenceAndDoesNotResend(t *testing.T) {
	root := t.TempDir()
	store := newApprovalMessageStore(root)
	if err := store.put(42, "approval_retry", 97); err != nil {
		t.Fatal(err)
	}
	api := &topicTestAPI{editErr: &transportError{Class: transportErrorTransport}}
	runtime := approvalRecoveryRuntime(root, api, false)
	message := notification.Message{Kind: notification.KindApprovalUpdated, RequestID: "approval_retry"}
	if err := runtime.SendNotification(t.Context(), message); err == nil {
		t.Fatal("ambiguous edit failure was treated as delivered")
	}
	if id := runtime.approvalMessages.get(42, message.RequestID); id != 97 {
		t.Fatalf("uncertain delivery lost original message reference: %d", id)
	}
	if len(api.richGeneralScreens) != 0 {
		t.Fatalf("uncertain edit outcome caused duplicate send: %d", len(api.richGeneralScreens))
	}
}

func TestTelegramCompletedBackgroundNoticeHasFallbackWithoutOldReference(t *testing.T) {
	root := t.TempDir()
	api := &topicTestAPI{}
	runtime := approvalRecoveryRuntime(root, api, false)
	runtime.notificationRenderer = func(_ context.Context, _ int64, message notification.Message) (Screen, bool, error) {
		return Screen{Rich: BuildRichPresentation(RichBlock{Kind: RichHeading, Title: "Process completed"})}, true, nil
	}
	message := notification.Message{
		ID: "completion-for-process", Kind: notification.KindBackgroundJobFinished, Update: true,
	}
	if err := runtime.SendNotification(t.Context(), message); err != nil {
		t.Fatal(err)
	}
	if len(api.richGeneralScreens) != 1 {
		t.Fatalf("completion was dropped when previous progress card was gone: %d", len(api.richGeneralScreens))
	}
}
