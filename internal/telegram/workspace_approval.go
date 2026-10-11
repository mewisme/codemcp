package telegram

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/notification"
)

const domainPageSize = 3

const (
	inputWorkspaceRegister        = "workspace.register.path"
	inputWorkspaceRelocate        = "workspace.relocate.path"
	inputWorkspaceAccessAdd       = "workspace.access.add.path"
	inputWorkspaceContainerCreate = "workspace.container.create.name"
	inputWorkspaceContainerRename = "workspace.container.rename.name"
)

func (ui *Interface) dispatch(ctx context.Context, operation capability.ID, input any) (any, error) {
	if ui == nil || ui.dispatcher == nil {
		return nil, errors.New("operation dispatcher is unavailable")
	}
	spec, ok := capability.Lookup(operation)
	if !ok {
		return nil, fmt.Errorf("unknown operation %q", operation)
	}
	contract, ok := spec.Surface(capability.SurfaceTelegram)
	if !ok || contract.State != capability.SurfaceRequired || !capability.TelegramAdapterOperationLive(operation) {
		return nil, fmt.Errorf("operation %s is not exposed through Telegram", operation)
	}
	result, err := ui.dispatcher.Dispatch(application.WithOperationInterface(ctx, application.OperationInterfaceTelegram), application.DispatchRequest{Operation: operation, Input: input})
	if err != nil {
		return nil, err
	}
	return result.Value, nil
}

func (ui *Interface) handleWorkspaces(ctx context.Context, update Update) {
	owner, ok := ownerFromUpdate(ui.runtime, update)
	if !ok {
		return
	}
	state := ActionState{Route: RouteWorkspaces, Back: RouteHome, Operation: capability.WorkspaceList}
	screen := ui.routeScreen(ctx, owner, state)
	_ = ui.runtime.SendScreen(ctx, owner.ChatID, screen)
}

func (ui *Interface) handleRequests(ctx context.Context, update Update) {
	owner, ok := ownerFromUpdate(ui.runtime, update)
	if !ok {
		return
	}
	state := ActionState{Route: RouteRequests, Back: RouteHome, Operation: capability.RequestList}
	screen := ui.routeScreen(ctx, owner, state)
	_, _ = ui.runtime.SendRichMessageToTopic(ctx, owner.ChatID, TopicRequests, screen, RichMessageOptions{})
}

func (ui *Interface) workspaceListScreen(ctx context.Context, owner ViewOwner, state ActionState) (Screen, error) {
	value, err := ui.dispatch(ctx, capability.WorkspaceList, nil)
	if err != nil {
		return Screen{}, err
	}
	items, ok := value.([]application.WorkspaceView)
	if !ok {
		return Screen{}, errors.New("workspace list returned an unexpected result")
	}
	sort.Slice(items, func(i, j int) bool { return strings.ToLower(items[i].Path) < strings.ToLower(items[j].Path) })
	start, end, page, pages := PageBounds(len(items), state.Page, domainPageSize)
	buttons := make([]Button, 0, end-start)
	list := make([]string, 0, end-start)
	for _, item := range items[start:end] {
		label := item.ID
		if label == "" {
			label = item.Path
		}
		button, buttonErr := ui.stateButton(owner, CompactResourceLabel(label), CallbackOpen, ActionState{
			Route: RouteWorkspace, Back: RouteWorkspaces, Operation: capability.WorkspaceShow,
			ResourceID: item.ID, Input: application.WorkspaceIDInput{ID: item.ID},
		})
		if buttonErr != nil {
			return Screen{}, buttonErr
		}
		button.Role = ButtonRoleResource
		buttons = append(buttons, button)
		availability := "available"
		if !item.Available {
			availability = "unavailable"
		}
		list = append(list, fmt.Sprintf("%s\n%s · %s", item.ID, item.Path, displayState(availability)))
	}
	register, err := ui.stateButton(owner, "Register", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteWorkspaces, Operation: capability.WorkspaceRegister, InputKind: inputWorkspaceRegister})
	if err != nil {
		return Screen{}, err
	}
	register.Role = ButtonRolePositive
	containers, err := ui.stateButton(owner, "Containers", CallbackOpen, ActionState{Route: RouteContainers, Back: RouteWorkspaces, Operation: capability.WorkspaceContainerList})
	if err != nil {
		return Screen{}, err
	}
	navigation, err := ui.domainPaginationButtons(owner, state, page, pages)
	if err != nil {
		return Screen{}, err
	}
	rich := BuildRichPresentation(
		RichBlock{Kind: RichHeading, Title: "Workspaces", Text: fmt.Sprintf("%d registered · page %d/%d", len(items), page+1, max(1, pages))},
		RichBlock{Kind: RichList, Items: list},
	)
	return Screen{Rich: rich, Keyboard: BoundedActionGroups(ActionGroups{Primary: []Button{register, containers}, Secondary: buttons, Navigation: navigation})}, nil
}

func (ui *Interface) workspaceDetailScreen(ctx context.Context, owner ViewOwner, state ActionState) (Screen, error) {
	id := strings.TrimSpace(state.ResourceID)
	if id == "" {
		if input, ok := state.Input.(application.WorkspaceIDInput); ok {
			id = strings.TrimSpace(input.ID)
		}
	}
	value, err := ui.dispatch(ctx, capability.WorkspaceShow, application.WorkspaceIDInput{ID: id})
	if err != nil {
		return Screen{}, err
	}
	item, ok := value.(application.WorkspaceView)
	if !ok {
		return Screen{}, errors.New("workspace view returned an unexpected result")
	}
	relocate, err := ui.stateButton(owner, "Relocate", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteWorkspaces, Operation: capability.WorkspaceRelocate, ResourceID: item.ID, InputKind: inputWorkspaceRelocate})
	if err != nil {
		return Screen{}, err
	}
	access, err := ui.stateButton(owner, "Access", CallbackOpen, ActionState{Route: RouteAccess, Back: RouteWorkspaces, Operation: capability.WorkspaceAccessList, ResourceID: item.ID, Input: application.WorkspaceIDInput{ID: item.ID}})
	if err != nil {
		return Screen{}, err
	}
	containers, err := ui.stateButton(owner, "Containers", CallbackOpen, ActionState{Route: RouteContainers, Back: RouteWorkspaces, Operation: capability.WorkspaceContainerMembershipList, ResourceID: item.ID})
	if err != nil {
		return Screen{}, err
	}
	processes, err := ui.stateButton(owner, "Processes", CallbackOpen, ActionState{Route: RouteProcesses, Back: RouteWorkspace, Operation: capability.ProcessList, ResourceID: item.ID})
	if err != nil {
		return Screen{}, err
	}
	codeGraph, err := ui.stateButton(owner, "CodeGraph", CallbackOpen, ActionState{Route: RouteCodeGraphWS, Back: RouteWorkspace, Operation: capability.IntegrationCodeGraphWorkspaceStatus, ResourceID: item.ID})
	if err != nil {
		return Screen{}, err
	}
	unregister, err := ui.stateButton(owner, "Unregister", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteWorkspaces, Operation: capability.WorkspaceUnregister, ResourceID: item.ID, Input: application.WorkspaceIDInput{ID: item.ID}})
	if err != nil {
		return Screen{}, err
	}
	unregister.Role = ButtonRoleDestructive
	purge, err := ui.stateButton(owner, "Purge", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteWorkspaces, Operation: capability.WorkspacePurge, ResourceID: item.ID, Input: application.WorkspacePurgeInput{Target: item.ID, Confirm: true}})
	if err != nil {
		return Screen{}, err
	}
	purge.Role = ButtonRoleDestructive
	back, err := ui.backButton(owner, RouteWorkspaces)
	if err != nil {
		return Screen{}, err
	}
	home, err := ui.homeButton(owner)
	if err != nil {
		return Screen{}, err
	}
	secondary := []Button{access, containers}
	rich := BuildRichPresentation(
		RichBlock{Kind: RichHeading, Title: "Workspace"},
		StateBlock(stateTone(item.Available), stateLabel(item.Available, "Available", "Unavailable"), ""),
		RichBlock{Kind: RichCopy, Title: "ID", Text: item.ID, CopyText: item.ID},
		FieldsBlock("Workspace", []string{"Path", item.Path}, []string{"Allowed roots", fmt.Sprint(len(item.AllowDirs))}),
	)
	return Screen{Rich: rich, Keyboard: BoundedActionGroups(ActionGroups{Primary: []Button{relocate, processes, codeGraph}, Secondary: secondary, Destructive: []Button{unregister, purge}, Navigation: []Button{back, home}})}, nil
}

func (ui *Interface) workspaceAccessScreen(ctx context.Context, owner ViewOwner, state ActionState) (Screen, error) {
	id := strings.TrimSpace(state.ResourceID)
	value, err := ui.dispatch(ctx, capability.WorkspaceAccessList, application.WorkspaceIDInput{ID: id})
	if err != nil {
		return Screen{}, err
	}
	paths, ok := value.([]string)
	if !ok {
		return Screen{}, errors.New("workspace access list returned an unexpected result")
	}
	sort.Strings(paths)
	start, end, page, pages := PageBounds(len(paths), state.Page, domainPageSize)
	removeButtons := make([]Button, 0, end-start)
	list := make([]string, 0, end-start)
	for _, path := range paths[start:end] {
		button, buttonErr := ui.stateButton(owner, "Remove "+CompactResourceLabel(path), CallbackOpen, ActionState{
			Route: RouteOperation, Back: RouteWorkspaces, Operation: capability.WorkspaceAccessRemove,
			ResourceID: id, Input: application.WorkspaceAccessInput{ID: id, Path: path},
		})
		if buttonErr != nil {
			return Screen{}, buttonErr
		}
		button.Role = ButtonRoleDestructive
		removeButtons = append(removeButtons, button)
		list = append(list, path)
	}
	add, err := ui.stateButton(owner, "Add root", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteWorkspaces, Operation: capability.WorkspaceAccessAdd, ResourceID: id, InputKind: inputWorkspaceAccessAdd})
	if err != nil {
		return Screen{}, err
	}
	add.Role = ButtonRolePositive
	navigation, err := ui.domainPaginationButtons(owner, state, page, pages)
	if err != nil {
		return Screen{}, err
	}
	rich := BuildRichPresentation(
		RichBlock{Kind: RichHeading, Title: "Workspace access", Text: "Allowed roots"},
		RichBlock{Kind: RichCopy, Title: "Workspace ID", Text: id, CopyText: id},
		RichBlock{Kind: RichList, Items: list},
	)
	return Screen{Rich: rich, Keyboard: BoundedActionGroups(ActionGroups{Primary: []Button{add}, Destructive: removeButtons, Navigation: navigation})}, nil
}

func (ui *Interface) containerListScreen(ctx context.Context, owner ViewOwner, state ActionState) (Screen, error) {
	operation := capability.WorkspaceContainerList
	var input any
	title := "Containers"
	if strings.TrimSpace(state.ResourceID) != "" {
		operation = capability.WorkspaceContainerMembershipList
		input = application.WorkspaceMembershipQueryInput{WorkspaceID: state.ResourceID}
		title = "Workspace containers"
	}
	value, err := ui.dispatch(ctx, operation, input)
	if err != nil {
		return Screen{}, err
	}
	items, ok := value.([]application.WorkspaceContainerView)
	if !ok {
		return Screen{}, errors.New("workspace container list returned an unexpected result")
	}
	sort.Slice(items, func(i, j int) bool { return strings.ToLower(items[i].Name) < strings.ToLower(items[j].Name) })
	start, end, page, pages := PageBounds(len(items), state.Page, domainPageSize)
	buttons := make([]Button, 0, end-start)
	list := make([]string, 0, end-start)
	for _, item := range items[start:end] {
		button, buttonErr := ui.stateButton(owner, CompactResourceLabel(item.Name), CallbackOpen, ActionState{Route: RouteContainer, Back: RouteContainers, Operation: capability.WorkspaceContainerShow, ResourceID: item.ID, Input: application.WorkspaceIDInput{ID: item.ID}})
		if buttonErr != nil {
			return Screen{}, buttonErr
		}
		button.Role = ButtonRoleResource
		buttons = append(buttons, button)
		list = append(list, fmt.Sprintf("%s\n%d workspace(s)", item.Name, len(item.WorkspaceIDs)))
	}
	primary := []Button{}
	if state.ResourceID == "" {
		create, createErr := ui.stateButton(owner, "Create", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteContainers, Operation: capability.WorkspaceContainerCreate, InputKind: inputWorkspaceContainerCreate})
		if createErr != nil {
			return Screen{}, createErr
		}
		create.Role = ButtonRolePositive
		primary = append(primary, create)
	}
	navigation, err := ui.domainPaginationButtons(owner, state, page, pages)
	if err != nil {
		return Screen{}, err
	}
	rich := BuildRichPresentation(RichBlock{Kind: RichHeading, Title: title, Text: fmt.Sprintf("%d items", len(items))}, RichBlock{Kind: RichList, Items: list})
	return Screen{Rich: rich, Keyboard: BoundedActionGroups(ActionGroups{Primary: primary, Secondary: buttons, Navigation: navigation})}, nil
}

func (ui *Interface) containerDetailScreen(ctx context.Context, owner ViewOwner, state ActionState) (Screen, error) {
	id := strings.TrimSpace(state.ResourceID)
	value, err := ui.dispatch(ctx, capability.WorkspaceContainerShow, application.WorkspaceIDInput{ID: id})
	if err != nil {
		return Screen{}, err
	}
	item, ok := value.(application.WorkspaceContainerView)
	if !ok {
		return Screen{}, errors.New("workspace container view returned an unexpected result")
	}
	if state.Detail {
		return ui.containerMembersScreen(ctx, owner, state, item)
	}
	rename, err := ui.stateButton(owner, "Rename", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteContainers, Operation: capability.WorkspaceContainerRename, ResourceID: id, InputKind: inputWorkspaceContainerRename})
	if err != nil {
		return Screen{}, err
	}
	members, err := ui.stateButton(owner, "Members", CallbackOpen, ActionState{Route: RouteContainer, Back: RouteContainers, Operation: capability.WorkspaceContainerMembershipList, ResourceID: id, Detail: true})
	if err != nil {
		return Screen{}, err
	}
	remove, err := ui.stateButton(owner, "Delete", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteContainers, Operation: capability.WorkspaceContainerDelete, ResourceID: id, Input: application.WorkspaceIDInput{ID: id}})
	if err != nil {
		return Screen{}, err
	}
	remove.Role = ButtonRoleDestructive
	back, err := ui.backButton(owner, RouteContainers)
	if err != nil {
		return Screen{}, err
	}
	home, err := ui.homeButton(owner)
	if err != nil {
		return Screen{}, err
	}
	rich := BuildRichPresentation(
		RichBlock{Kind: RichHeading, Title: item.Name, Text: "Workspace container"},
		RichBlock{Kind: RichCopy, Title: "ID", Text: item.ID, CopyText: item.ID},
		FieldsBlock("Container", []string{"Members", fmt.Sprint(len(item.WorkspaceIDs))}),
	)
	return Screen{Rich: rich, Keyboard: BoundedActionGroups(ActionGroups{Primary: []Button{rename}, Secondary: []Button{members}, Destructive: []Button{remove}, Navigation: []Button{back, home}})}, nil
}

func (ui *Interface) containerMembersScreen(ctx context.Context, owner ViewOwner, state ActionState, container application.WorkspaceContainerView) (Screen, error) {
	membersValue, err := ui.dispatch(ctx, capability.WorkspaceContainerMembershipList, application.WorkspaceMembershipQueryInput{ContainerID: container.ID})
	if err != nil {
		return Screen{}, err
	}
	members, ok := membersValue.([]application.WorkspaceView)
	if !ok {
		return Screen{}, errors.New("container membership list returned an unexpected result")
	}
	allValue, err := ui.dispatch(ctx, capability.WorkspaceList, nil)
	if err != nil {
		return Screen{}, err
	}
	all, ok := allValue.([]application.WorkspaceView)
	if !ok {
		return Screen{}, errors.New("workspace list returned an unexpected result")
	}
	memberSet := map[string]bool{}
	for _, item := range members {
		memberSet[item.ID] = true
	}
	sort.Slice(all, func(i, j int) bool { return all[i].ID < all[j].ID })
	start, end, page, pages := PageBounds(len(all), state.Page, domainPageSize)
	buttons := make([]Button, 0, end-start)
	list := make([]string, 0, end-start)
	for _, workspace := range all[start:end] {
		member := memberSet[workspace.ID]
		op := capability.WorkspaceContainerAdd
		label := "Add " + CompactResourceLabel(workspace.ID)
		role := ButtonRolePositive
		if member {
			op = capability.WorkspaceContainerRemove
			label = "Remove " + CompactResourceLabel(workspace.ID)
			role = ButtonRoleDestructive
		}
		button, buttonErr := ui.stateButton(owner, label, CallbackOpen, ActionState{Route: RouteOperation, Back: RouteContainers, Operation: op, ResourceID: container.ID, Input: application.WorkspaceContainerMembershipInput{ContainerID: container.ID, WorkspaceIDs: []string{workspace.ID}}})
		if buttonErr != nil {
			return Screen{}, buttonErr
		}
		button.Role = role
		buttons = append(buttons, button)
		status := "not a member"
		if member {
			status = "member"
		}
		list = append(list, workspace.ID+" — "+status)
	}
	navigation, err := ui.domainPaginationButtons(owner, state, page, pages)
	if err != nil {
		return Screen{}, err
	}
	rich := BuildRichPresentation(RichBlock{Kind: RichHeading, Title: container.Name + " members", Text: fmt.Sprintf("%d current members", len(members))}, RichBlock{Kind: RichList, Items: list})
	return Screen{Rich: rich, Keyboard: BoundedActionGroups(ActionGroups{Secondary: buttons, Navigation: navigation})}, nil
}

func (ui *Interface) requestListScreen(ctx context.Context, owner ViewOwner, state ActionState) (Screen, error) {
	value, err := ui.dispatch(ctx, capability.RequestList, nil)
	if err != nil {
		return Screen{}, err
	}
	all, ok := value.([]approval.Request)
	if !ok {
		return Screen{}, errors.New("approval request list returned an unexpected result")
	}
	pending := make([]approval.Request, 0, len(all))
	for _, request := range all {
		if request.Status == approval.StatusPending {
			pending = append(pending, request)
		}
	}
	sort.Slice(pending, func(i, j int) bool { return pending[i].CreatedAt.After(pending[j].CreatedAt) })
	start, end, page, pages := PageBounds(len(pending), state.Page, domainPageSize)
	buttons := make([]Button, 0, end-start)
	list := make([]string, 0, end-start)
	for _, request := range pending[start:end] {
		label := request.Title
		if strings.TrimSpace(label) == "" {
			label = request.TargetTool
		}
		button, buttonErr := ui.stateButton(owner, CompactResourceLabel(label), CallbackOpen, ActionState{Route: RouteRequest, Back: RouteRequests, Operation: capability.RequestView, ResourceID: request.ID, Input: application.RequestIDInput{ID: request.ID}})
		if buttonErr != nil {
			return Screen{}, buttonErr
		}
		button.Role = ButtonRoleResource
		buttons = append(buttons, button)
		list = append(list, fmt.Sprintf("%s\n%s · %s", request.ID, request.TargetTool, request.WorkspaceID))
	}
	navigation, err := ui.domainPaginationButtons(owner, state, page, pages)
	if err != nil {
		return Screen{}, err
	}
	grants, err := ui.stateButton(owner, "Runtime grants", CallbackOpen, ActionState{Route: RouteGrants, Back: RouteRequests, Operation: capability.RequestGrantList})
	if err != nil {
		return Screen{}, err
	}
	stream, err := ui.stateButton(owner, "Live snapshot", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteRequests, Operation: capability.RequestStream})
	if err != nil {
		return Screen{}, err
	}
	rich := BuildRichPresentation(RichBlock{Kind: RichHeading, Title: "Approval requests", Text: fmt.Sprintf("%d pending", len(pending))}, RichBlock{Kind: RichList, Items: list})
	return Screen{Rich: rich, Keyboard: BoundedActionGroups(ActionGroups{Primary: []Button{grants, stream}, Secondary: buttons, Navigation: navigation})}, nil
}

func (ui *Interface) requestDetailScreen(ctx context.Context, owner ViewOwner, state ActionState) (Screen, error) {
	id := strings.TrimSpace(state.ResourceID)
	value, err := ui.dispatch(ctx, capability.RequestView, application.RequestIDInput{ID: id})
	if err != nil {
		return Screen{}, err
	}
	request, ok := value.(approval.Request)
	if !ok {
		return Screen{}, errors.New("approval request view returned an unexpected result")
	}
	return ui.requestCard(ctx, owner, request)
}

func (ui *Interface) requestCard(ctx context.Context, owner ViewOwner, request approval.Request) (Screen, error) {
	return ui.requestCardWithOptions(ctx, owner, request, false)
}

func (ui *Interface) requestNotificationCard(ctx context.Context, owner ViewOwner, request approval.Request) (Screen, error) {
	return ui.requestCardWithOptions(ctx, owner, request, true)
}

func (ui *Interface) requestCardWithOptions(ctx context.Context, owner ViewOwner, request approval.Request, includeReview bool) (Screen, error) {
	projection := application.ProjectApprovalReview(request, time.Now())
	request = projection.Request
	explainStatus, explanation, explainErr := ui.approvalExplanationState(ctx, request.ID)
	agentSummary := strings.TrimSpace(request.Title)
	if agentSummary == "" {
		agentSummary = "No agent summary was provided."
	}
	blocks := []RichBlock{
		{Kind: RichHeading, Title: "Approval request"},
		StateBlock(statusTone(string(request.Status)), displayState(string(request.Status)), ""),
		{Kind: RichCopy, Title: "ID", Text: request.ID, CopyText: request.ID},
		FieldsBlock("Request", []string{"Workspace", request.WorkspaceID}, []string{"Tool", request.TargetTool}, []string{"Guard", string(request.GuardCode)}, []string{"Expires", request.ExpiresAt.UTC().Format("2006-01-02 15:04:05Z")}),
		{Kind: RichSection, Title: "Agent summary", Text: agentSummary},
		{Kind: RichDetails, Title: "Summary source", Text: "This summary was supplied by the requesting agent and is not CodeMCP command truth."},
	}
	if strings.TrimSpace(request.GuardReason) != "" {
		blocks = append(blocks, NoticeBlock(ToneWarning, "Policy reason", request.GuardReason))
	}
	if strings.TrimSpace(request.Command) != "" {
		blocks = append(blocks, RichBlock{Kind: RichCode, Title: "CodeMCP command", Text: request.Command})
	}
	blocks = append(blocks, approvalExplanationBlocks(explainStatus, explanation, explainErr)...)
	var approveButton, denyButton Button
	secondary := []Button{}
	if projection.Actionable() {
		approve, err := ui.stateButton(owner, "Approve once", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteRequests, Operation: capability.RequestApprove, ResourceID: request.ID, Input: application.RequestResolutionInput{ID: request.ID}})
		if err != nil {
			return Screen{}, err
		}
		approve.Role = ButtonRolePositive
		approveButton = approve
		deny, err := ui.stateButton(owner, "Deny", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteRequests, Operation: capability.RequestDeny, ResourceID: request.ID, Input: application.RequestResolutionInput{ID: request.ID}})
		if err != nil {
			return Screen{}, err
		}
		deny.Role = ButtonRoleDestructive
		denyButton = deny
		if strings.TrimSpace(request.SimilarCommandPattern) != "" {
			allow, err := ui.stateButton(owner, "Allow similar", CallbackOpen, ActionState{Route: RouteOperation, Back: RouteRequests, Operation: capability.RequestApprove, ResourceID: request.ID, Input: application.RequestResolutionInput{ID: request.ID, AllowSimilar: true}})
			if err != nil {
				return Screen{}, err
			}
			allow.Role = ButtonRolePositive
			secondary = append(secondary, allow)
		}
		if explainErr == nil && explainStatus.Available && explanation.State != application.ApprovalExplanationPending && explanation.State != application.ApprovalExplanationReady {
			retry := explanation.State == application.ApprovalExplanationFailed
			label := "Explain"
			if retry {
				label = "Retry explain"
			}
			explain, err := ui.stateButton(owner, label, CallbackOpen, ActionState{
				Route: RouteOperation, Back: RouteRequest, Operation: capability.RequestExplain, ResourceID: request.ID,
				Input: application.ApprovalExplainInput{ID: request.ID, Retry: retry},
			})
			if err != nil {
				return Screen{}, err
			}
			secondary = append(secondary, explain)
		}
	}
	if includeReview {
		review, err := ui.stateButton(owner, "Review", CallbackOpen, ActionState{Route: RouteRequest, Back: RouteRequests, Operation: capability.RequestView, ResourceID: request.ID, Input: application.RequestIDInput{ID: request.ID}})
		if err != nil {
			return Screen{}, err
		}
		review.Role = ButtonRoleView
		secondary = append([]Button{review}, secondary...)
	}
	back, err := ui.backButton(owner, RouteRequests)
	if err != nil {
		return Screen{}, err
	}
	home, err := ui.homeButton(owner)
	if err != nil {
		return Screen{}, err
	}
	rows := make([][]Button, 0, 3)
	if approveButton.Text != "" && denyButton.Text != "" {
		rows = append(rows, []Button{approveButton, denyButton})
	}
	if len(secondary) > 0 {
		rows = append(rows, secondary)
	}
	rows = append(rows, []Button{back, home})
	return Screen{Rich: BuildRichPresentation(blocks...), Keyboard: rows}, nil
}

func (ui *Interface) renderApprovalNotification(ctx context.Context, chatID int64, message notification.Message) (Screen, bool, error) {
	if ui == nil || ui.runtime == nil || strings.TrimSpace(message.RequestID) == "" {
		return Screen{}, false, nil
	}
	if message.Kind != notification.KindApprovalPending && message.Kind != notification.KindApprovalResolved && message.Kind != notification.KindApprovalUpdated {
		return Screen{}, false, nil
	}
	owner := ViewOwner{ChatID: chatID, UserID: chatID, Generation: ui.runtime.Generation()}
	value, err := ui.dispatch(ctx, capability.RequestView, application.RequestIDInput{ID: message.RequestID})
	if err != nil {
		if message.Kind == notification.KindApprovalResolved {
			return approvalResolvedFallbackScreen(message), true, nil
		}
		return Screen{}, true, err
	}
	request, ok := value.(approval.Request)
	if !ok {
		if message.Kind == notification.KindApprovalResolved {
			return approvalResolvedFallbackScreen(message), true, nil
		}
		return Screen{}, true, errors.New("approval request view returned an unexpected result")
	}
	screen, err := ui.requestNotificationCard(ctx, owner, request)
	return screen, true, err
}

func approvalResolvedFallbackScreen(message notification.Message) Screen {
	title := strings.TrimSpace(message.Title)
	if title == "" {
		title = "Approval resolved"
	}
	body := strings.TrimSpace(message.Body)
	if body == "" {
		body = "The approval request is no longer pending."
	}
	blocks := []RichBlock{{Kind: RichHeading, Title: title}}
	if status := strings.TrimSpace(message.Status); status != "" {
		blocks = append(blocks, StateBlock(statusTone(status), displayState(status), ""))
	}
	blocks = append(blocks, RichBlock{Kind: RichSection, Title: "Result", Text: body})
	return Screen{Rich: BuildRichPresentation(blocks...)}
}

func (ui *Interface) domainOperationResultScreen(ctx context.Context, owner ViewOwner, state ActionState, spec capability.Spec, value any) (Screen, bool, error) {
	switch result := value.(type) {
	case approval.Request:
		screen, err := ui.requestCard(ctx, owner, result)
		return screen, true, err
	case application.LLMProviderResult:
		screen, err := ui.llmProviderScreen(ctx, owner, ActionState{Route: RouteLLMProvider, Back: RouteLLM, ResourceID: string(result.ID)})
		return screen, true, err
	case application.LLMCredentialResult:
		screen, err := ui.llmProviderScreen(ctx, owner, ActionState{Route: RouteLLMProvider, Back: RouteLLM, ResourceID: string(result.ProviderID)})
		return screen, true, err
	case application.LLMProbeResult:
		screen, err := ui.llmProviderScreen(ctx, owner, ActionState{Route: RouteLLMProvider, Back: RouteLLM, ResourceID: string(result.ProviderID)})
		return screen, true, err
	case application.LLMProviderRemoveResult:
		screen, err := ui.llmScreen(ctx, owner, ActionState{Route: RouteLLM})
		return screen, true, err
	case application.LLMModelPage:
		screen, err := ui.llmModelPageScreen(owner, state, result)
		return screen, true, err
	case application.ApprovalExplanationResult:
		value, err := ui.dispatch(ctx, capability.RequestView, application.RequestIDInput{ID: result.RequestID})
		if err != nil {
			return Screen{}, true, err
		}
		request, ok := value.(approval.Request)
		if !ok {
			return Screen{}, true, errors.New("approval request view returned an unexpected result")
		}
		screen, err := ui.requestCard(ctx, owner, request)
		return screen, true, err
	case application.WorkspaceView:
		keyboard, err := ui.terminalOperationKeyboard(owner, state, spec, value)
		if err != nil {
			return Screen{}, true, err
		}
		rich := BuildRichPresentation(
			RichBlock{Kind: RichHeading, Title: "Workspace updated"},
			StateBlock(ToneSuccess, "Updated", ""),
			RichBlock{Kind: RichCopy, Title: "ID", Text: result.ID, CopyText: result.ID},
			FieldsBlock("Workspace", []string{"Path", result.Path}, []string{"Availability", stateLabel(result.Available, "Available", "Unavailable")}, []string{"Allowed roots", fmt.Sprint(len(result.AllowDirs))}),
		)
		return Screen{Rich: rich, Keyboard: keyboard}, true, nil
	case application.WorkspaceRelocation:
		keyboard, err := ui.terminalOperationKeyboard(owner, state, spec, value)
		if err != nil {
			return Screen{}, true, err
		}
		rich := BuildRichPresentation(
			RichBlock{Kind: RichHeading, Title: "Workspace relocated"},
			StateBlock(ToneSuccess, "Relocated", ""),
			RichBlock{Kind: RichCopy, Title: "ID", Text: result.After.ID, CopyText: result.After.ID},
			FieldsBlock("Location", []string{"Previous root", result.Before.Path}, []string{"Current root", result.After.Path}, []string{"Availability", stateLabel(result.After.Available, "Available", "Unavailable")}),
		)
		return Screen{Rich: rich, Keyboard: keyboard}, true, nil
	case application.WorkspaceContainerView:
		keyboard, err := ui.terminalOperationKeyboard(owner, state, spec, value)
		if err != nil {
			return Screen{}, true, err
		}
		rich := BuildRichPresentation(
			RichBlock{Kind: RichHeading, Title: result.Name},
			StateBlock(ToneSuccess, "Container updated", ""),
			RichBlock{Kind: RichCopy, Title: "ID", Text: result.ID, CopyText: result.ID},
			FieldsBlock("Container", []string{"Members", fmt.Sprint(len(result.WorkspaceIDs))}),
		)
		return Screen{Rich: rich, Keyboard: keyboard}, true, nil
	default:
		return Screen{}, false, nil
	}
}

func (ui *Interface) beginActionInput(ctx context.Context, owner ViewOwner, state ActionState) error {
	if ui == nil || ui.inputs == nil || ui.runtime == nil {
		return errors.New("telegram input workflow is unavailable")
	}
	title, prompt, placeholder := inputPrompt(state.InputKind)
	if title == "" {
		return errors.New("telegram action input is unsupported")
	}
	screen, err := ui.inputPromptScreen(owner, state, title, prompt)
	if err != nil {
		return err
	}
	// ForceReply and an inline keyboard cannot coexist in the Bot API reply markup.
	// Legacy direct inputs are read-only query filters now, so keep this prompt reply-only.
	screen.Keyboard = nil
	secret := state.SecretInput
	promptID, err := ui.runtime.SendRichMessage(ctx, owner.ChatID, screen, RichMessageOptions{ForceReplyPlaceholder: placeholder, ProtectContent: secret})
	if err != nil {
		return err
	}
	if err := ui.inputs.PutAction(owner, promptID, secret, state); err != nil {
		_ = ui.runtime.DeleteMessage(ctx, owner.ChatID, promptID)
		return err
	}
	return nil
}

func (ui *Interface) handleActionInput(ctx context.Context, update Update) bool {
	if ui == nil || ui.runtime == nil || ui.inputs == nil || update.Message == nil {
		return false
	}
	owner, ok := ownerFromUpdate(ui.runtime, update)
	if !ok {
		return false
	}
	pending, ok := ui.inputs.Match(owner, *update.Message)
	if !ok {
		return ui.discardExpiredOAuthReply(ctx, owner, *update.Message)
	}
	if pending.Action == nil {
		return true
	}
	if pending.Action.InputKind == inputUpstreamOAuthCallback {
		ui.handleOAuthCallbackReply(ctx, owner, pending, *update.Message)
		return true
	}
	value, err := InputValue(*update.Message)
	if err != nil || value.Document != nil {
		if pending.Secret && update.Message.MessageID > 0 {
			_ = ui.runtime.DeleteMessage(ctx, owner.ChatID, update.Message.MessageID)
		}
		if err == nil {
			err = errors.New("this operation requires text input")
		}
		if pending.Action != nil && pending.Action.InputFlow != nil {
			_ = ui.failInputFlowReply(ctx, owner, pending, err)
			return true
		}
		_ = ui.editInputFailure(ctx, owner, pending.PromptMessageID, *pending.Action, err)
		return true
	}
	state := *pending.Action
	if state.InputFlow != nil {
		_ = ui.handleInputFlowReply(ctx, owner, pending, *update.Message, value)
		return true
	}
	state.Input, err = actionInput(state, value.Text)
	if err != nil {
		if pending.Secret && update.Message.MessageID > 0 {
			_ = ui.runtime.DeleteMessage(ctx, owner.ChatID, update.Message.MessageID)
		}
		_ = ui.editInputFailure(ctx, owner, pending.PromptMessageID, state, err)
		return true
	}
	state.InputKind = ""
	screen, err := ui.renderState(ctx, owner, state)
	if err != nil {
		errorState := state
		if pending.Secret {
			errorState.Input = nil
			errorState.InputKind = pending.Action.InputKind
			errorState.SecretInput = true
		}
		screen, _ = ui.operationErrorScreen(owner, errorState, err)
	}
	_ = ui.completeInput(ctx, owner, pending.PromptMessageID, update.Message.MessageID, pending.Secret, screen)
	return true
}

func inputPrompt(kind string) (title, prompt, placeholder string) {
	if title, prompt, placeholder := llmInputPrompt(kind); title != "" {
		return title, prompt, placeholder
	}
	if title, prompt, placeholder := settingsInputPrompt(ActionState{InputKind: kind}); title != "" {
		return title, prompt, placeholder
	}
	if title, prompt, placeholder := systemInputPrompt(ActionState{InputKind: kind}); title != "" {
		return title, prompt, placeholder
	}
	return "", "", ""
}

func workspaceInputFlow(state ActionState) (inputFlowDescriptor, bool) {
	textField := func(label, description, placeholder, example string) inputFlowField {
		return inputFlowField{
			Key: "value", Label: label, Description: description, Kind: inputFlowText,
			Required: true, Placeholder: placeholder, Example: example,
		}
	}
	switch state.InputKind {
	case inputWorkspaceRegister:
		return inputFlowDescriptor{
			Title: "Register workspace", Description: "Register an existing local workspace directory.", SubmitLabel: "Register workspace",
			Fields: []inputFlowField{textField("Workspace directory", "Absolute path to the workspace root.", "/path/to/workspace", "/home/me/projects/app")},
			Build: func(data inputFlowData) (any, error) {
				return application.WorkspaceRegisterInput{Path: data.Value("value")}, nil
			},
		}, true
	case inputWorkspaceRelocate:
		return inputFlowDescriptor{
			Title: "Relocate workspace", Description: "Update the registered root for this workspace.", SubmitLabel: "Relocate workspace",
			Fields: []inputFlowField{textField("New workspace directory", "Absolute path to the workspace at its new location.", "/new/path", "/home/me/projects/app")},
			Build: func(data inputFlowData) (any, error) {
				return application.WorkspaceRelocateRequest{ID: state.ResourceID, Path: data.Value("value")}, nil
			},
		}, true
	case inputWorkspaceAccessAdd:
		return inputFlowDescriptor{
			Title: "Add workspace root", Description: "Allow an additional directory for this workspace.", SubmitLabel: "Add root",
			Fields: []inputFlowField{textField("Allowed directory", "Absolute directory path to add to this workspace's allowed roots.", "/allowed/path", "/home/me/shared")},
			Build: func(data inputFlowData) (any, error) {
				return application.WorkspaceAccessInput{ID: state.ResourceID, Path: data.Value("value")}, nil
			},
		}, true
	case inputWorkspaceContainerCreate:
		return inputFlowDescriptor{
			Title: "Create container", Description: "Create a workspace container.", SubmitLabel: "Create container",
			Fields: []inputFlowField{textField("Container name", "Human-readable name for the new workspace container.", "Container name", "Backend")},
			Build: func(data inputFlowData) (any, error) {
				return application.WorkspaceContainerInput{Name: data.Value("value")}, nil
			},
		}, true
	case inputWorkspaceContainerRename:
		return inputFlowDescriptor{
			Title: "Rename container", Description: "Change this workspace container's display name.", SubmitLabel: "Rename container",
			Fields: []inputFlowField{textField("Container name", "New human-readable name for this workspace container.", "Container name", "Backend")},
			Build: func(data inputFlowData) (any, error) {
				return application.WorkspaceContainerInput{ID: state.ResourceID, Name: data.Value("value")}, nil
			},
		}, true
	default:
		return inputFlowDescriptor{}, false
	}
}

func actionInput(state ActionState, text string) (any, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, errors.New("input must not be empty")
	}
	if value, handled, err := llmActionInput(state, text); handled {
		return value, err
	}
	if value, handled, err := settingsActionInput(state, text); handled {
		return value, err
	}
	if value, handled, err := systemActionInput(state, text); handled {
		return value, err
	}
	return nil, errors.New("unsupported action input")
}

func (ui *Interface) domainPaginationButtons(owner ViewOwner, state ActionState, page, pages int) ([]Button, error) {
	buttons := make([]Button, 0, 3)
	if page > 0 {
		previous := state
		previous.Page = page - 1
		button, err := ui.stateButton(owner, previousNavigationLabel("Newer"), CallbackOpen, previous)
		if err != nil {
			return nil, err
		}
		button.Role = ButtonRoleNavigation
		buttons = append(buttons, button)
	}
	if page+1 < pages {
		next := state
		next.Page = page + 1
		button, err := ui.stateButton(owner, nextNavigationLabel("Older"), CallbackOpen, next)
		if err != nil {
			return nil, err
		}
		button.Role = ButtonRoleNavigation
		buttons = append(buttons, button)
	}
	home, err := ui.homeButton(owner)
	if err != nil {
		return nil, err
	}
	buttons = append(buttons, home)
	return buttons, nil
}

func (ui *Interface) workspaceRelocationConflictScreen(owner ViewOwner, state ActionState, err error) (Screen, bool) {
	conflict, ok := application.WorkspaceRelocationConflictOf(err)
	if !ok {
		return Screen{}, false
	}
	resolutions := make([]string, 0, len(conflict.Resolutions))
	for _, resolution := range conflict.Resolutions {
		resolutions = append(resolutions, string(resolution))
	}
	back, backErr := ui.backButton(owner, RouteWorkspaces)
	if backErr != nil {
		return ErrorScreen(backErr), true
	}
	home, homeErr := ui.homeButton(owner)
	if homeErr != nil {
		return ErrorScreen(homeErr), true
	}
	rich := BuildRichPresentation(
		RichBlock{Kind: RichHeading, Title: "Duplicate workspace identity", Text: "Local resolution required"},
		NoticeBlock(ToneWarning, "Workspace conflict", "The destination resolves to an already registered workspace identity."),
		RichBlock{Kind: RichCopy, Title: "Workspace ID", Text: conflict.WorkspaceID, CopyText: conflict.WorkspaceID},
		FieldsBlock("Locations", []string{"Registered root", conflict.RegisteredRoot}, []string{"Destination root", conflict.DestinationRoot}),
		RichBlock{Kind: RichList, Title: "Local resolution choices", Items: resolutions},
		RichBlock{Kind: RichDetails, Title: "How to resolve", Text: "Resolve this conflict locally with cm workspace relocate. Telegram does not choose a resolution automatically."},
	)
	return Screen{Rich: rich, Keyboard: BoundedActionGroups(ActionGroups{Navigation: []Button{back, home}})}, true
}
