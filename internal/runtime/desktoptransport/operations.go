package desktoptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/productadapter"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

const OperationInventoryRequest = "desktop.operations"

const (
	defaultOperationCatalogLimit = 24
	maxOperationCatalogLimit     = 32
)

type OperationDispatcher interface {
	application.OperationDispatcher
	Bound(capability.ID) bool
}

type OperationReadiness struct {
	Ready             bool   `json:"ready"`
	UnavailableReason string `json:"unavailable_reason,omitempty"`
}

type OperationDescriptor struct {
	ID            capability.ID                        `json:"id"`
	Kind          capability.Kind                      `json:"kind"`
	Audience      capability.Audience                  `json:"audience"`
	Authorization capability.AuthorizationClass        `json:"authorization"`
	Risk          capability.MutationRisk              `json:"risk"`
	Confirmation  capability.ConfirmationPolicy        `json:"confirmation"`
	Effects       capability.SemanticEffects           `json:"effects"`
	Surface       capability.SurfaceContract           `json:"surface"`
	Presentation  productadapter.OperationPresentation `json:"presentation"`
	Readiness     OperationReadiness                   `json:"readiness"`
}

type OperationCatalog struct {
	Version                    int                                             `json:"version"`
	CapabilityInventoryVersion int                                             `json:"capability_inventory_version"`
	Surface                    capability.Surface                              `json:"surface"`
	Operations                 []OperationDescriptor                           `json:"operations"`
	Lifecycle                  map[string]productadapter.LifecyclePresentation `json:"lifecycle"`
	Navigation                 map[string]string                               `json:"navigation"`
	TimestampFormat            string                                          `json:"timestamp_format"`
}

type OperationCatalogRequest struct {
	Offset int `json:"offset,omitempty"`
	Limit  int `json:"limit,omitempty"`
}

type OperationCatalogPage struct {
	Version                    int                                             `json:"version"`
	CapabilityInventoryVersion int                                             `json:"capability_inventory_version"`
	Surface                    capability.Surface                              `json:"surface"`
	Offset                     int                                             `json:"offset"`
	Total                      int                                             `json:"total"`
	NextOffset                 int                                             `json:"next_offset,omitempty"`
	Operations                 []OperationDescriptor                           `json:"operations"`
	Lifecycle                  map[string]productadapter.LifecyclePresentation `json:"lifecycle"`
	Navigation                 map[string]string                               `json:"navigation"`
	TimestampFormat            string                                          `json:"timestamp_format"`
}

type InvokePayload struct {
	Input     json.RawMessage `json:"input,omitempty"`
	Confirmed bool            `json:"confirmed,omitempty"`
}

func BuildOperationCatalog(dispatcher OperationDispatcher) OperationCatalog {
	generated := productadapter.GeneratedContract()
	catalog := OperationCatalog{
		Version:                    1,
		CapabilityInventoryVersion: capability.InventoryVersion,
		Surface:                    capability.SurfaceDesktop,
		Lifecycle:                  generated.Lifecycle,
		Navigation:                 generated.Navigation,
		TimestampFormat:            generated.TimestampFormat,
	}
	for _, spec := range capability.All() {
		if spec.Audience != capability.AudienceOperator && spec.Audience != capability.AudienceReviewer {
			continue
		}
		contract, ok := spec.Surface(capability.SurfaceDesktop)
		if !ok {
			continue
		}
		presentation, _ := productadapter.PresentationFor(spec.ID, "")
		readiness := desktopOperationReadiness(dispatcher, spec, contract)
		catalog.Operations = append(catalog.Operations, OperationDescriptor{
			ID: spec.ID, Kind: spec.Kind, Audience: spec.Audience, Authorization: spec.Authorization,
			Risk: spec.Risk, Confirmation: spec.Confirmation, Effects: spec.Effects,
			Surface: contract, Presentation: presentation, Readiness: readiness,
		})
	}
	sort.Slice(catalog.Operations, func(i, j int) bool { return catalog.Operations[i].ID < catalog.Operations[j].ID })
	return catalog
}

func BuildOperationCatalogPage(dispatcher OperationDispatcher, request OperationCatalogRequest) OperationCatalogPage {
	catalog := BuildOperationCatalog(dispatcher)
	offset := request.Offset
	if offset < 0 {
		offset = 0
	}
	if offset > len(catalog.Operations) {
		offset = len(catalog.Operations)
	}
	limit := request.Limit
	if limit <= 0 {
		limit = defaultOperationCatalogLimit
	}
	if limit > maxOperationCatalogLimit {
		limit = maxOperationCatalogLimit
	}
	end := min(len(catalog.Operations), offset+limit)
	next := 0
	if end < len(catalog.Operations) {
		next = end
	}
	return OperationCatalogPage{
		Version:                    catalog.Version,
		CapabilityInventoryVersion: catalog.CapabilityInventoryVersion,
		Surface:                    catalog.Surface,
		Offset:                     offset,
		Total:                      len(catalog.Operations),
		NextOffset:                 next,
		Operations:                 append([]OperationDescriptor(nil), catalog.Operations[offset:end]...),
		Lifecycle:                  catalog.Lifecycle,
		Navigation:                 catalog.Navigation,
		TimestampFormat:            catalog.TimestampFormat,
	}
}

func decodeOperationCatalogRequest(raw json.RawMessage) (OperationCatalogRequest, error) {
	if len(raw) == 0 {
		return OperationCatalogRequest{}, nil
	}
	request, err := decodeStrictJSON[OperationCatalogRequest](raw)
	if err != nil {
		return OperationCatalogRequest{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	if request.Offset < 0 || request.Limit < 0 {
		return OperationCatalogRequest{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	return request, nil
}

func desktopOperationReadiness(dispatcher OperationDispatcher, spec capability.Spec, contract capability.SurfaceContract) OperationReadiness {
	if spec.ID == capability.AuthMCPRotate {
		return OperationReadiness{UnavailableReason: "MCP token rotation requires a trusted one-time credential delivery path"}
	}
	if legacyCloudflareAssetAction(spec.ID) {
		return OperationReadiness{UnavailableReason: "Cloudflare is a linked transport; standalone asset installation and removal are unavailable"}
	}
	if contract.State == capability.SurfaceExempt {
		reason := strings.TrimSpace(contract.Reason)
		if reason == "" {
			reason = "operation is not available on the Desktop surface"
		}
		return OperationReadiness{UnavailableReason: reason}
	}
	if dispatcher == nil || !dispatcher.Bound(spec.ID) {
		return OperationReadiness{UnavailableReason: "canonical operation is not bound in this runtime"}
	}
	return OperationReadiness{Ready: true}
}

func dispatchDesktopOperation(ctx context.Context, dispatcher OperationDispatcher, name string, raw json.RawMessage) (any, error) {
	operation := capability.ID(strings.TrimSpace(name))
	if operation == capability.AuthMCPRotate || legacyCloudflareAssetAction(operation) {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}
	spec, ok := capability.Lookup(operation)
	if !ok {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}
	if spec.Audience != capability.AudienceOperator && spec.Audience != capability.AudienceReviewer {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}
	if spec.Authorization != capability.AuthorizationOperator && spec.Authorization != capability.AuthorizationReviewer {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}
	contract, ok := spec.Surface(capability.SurfaceDesktop)
	if !ok || contract.State == capability.SurfaceExempt {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}
	if dispatcher == nil || !dispatcher.Bound(operation) {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}

	payload, err := decodeStrictJSON[InvokePayload](raw)
	if err != nil {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	if requiresDesktopConfirmation(spec) && !payload.Confirmed {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	if operation == capability.IntegrationTypeSafeEnable || operation == capability.IntegrationTypeSafeDisable {
		if _, err := decodeStrictJSON[struct{}](payload.Input); err != nil {
			return nil, applicationOperationError(application.ErrorInvalidArgument)
		}
	}
	result, err := dispatcher.Dispatch(
		application.WithOperationInterface(ctx, application.OperationInterfaceDesktop),
		application.DispatchRequest{Operation: operation, Input: payload.Input},
	)
	if err != nil {
		return nil, err
	}
	if operation == capability.VersionAbout {
		about, ok := result.Value.(application.AboutInfo)
		if !ok {
			return nil, applicationOperationError(application.ErrorUnavailable)
		}
		return desktopVersionAbout{
			Version: about.Version, Commit: about.Commit, BuildTime: about.BuildTime,
			RuntimeRunning: about.RuntimeRunning, MachineUptimeOK: about.MachineUptimeOK,
			ServerUptime: about.ServerUptime.String(), MachineUptime: about.MachineUptime.String(),
		}, nil
	}
	return result.Value, nil
}

func legacyCloudflareAssetAction(id capability.ID) bool {
	return id == capability.IntegrationCFInstall || id == capability.IntegrationCFUpdate || id == capability.IntegrationCFRemove
}

type desktopVersionAbout struct {
	Version         string `json:"version"`
	Commit          string `json:"commit"`
	BuildTime       string `json:"build_time"`
	RuntimeRunning  bool   `json:"runtime_running"`
	MachineUptimeOK bool   `json:"machine_uptime_ok"`
	ServerUptime    string `json:"server_uptime"`
	MachineUptime   string `json:"machine_uptime"`
}

type desktopProtectedLLMCredential struct {
	ID         string `json:"id"`
	Credential string `json:"credential"`
}

func dispatchDesktopLLMCredentialSet(ctx context.Context, dispatcher OperationDispatcher, raw json.RawMessage) (any, error) {
	const id = capability.LLMProviderCredentialSet
	spec, ok := capability.Lookup(id)
	if !ok || spec.Audience != capability.AudienceOperator ||
		spec.Authorization != capability.AuthorizationOperator || dispatcher == nil || !dispatcher.Bound(id) {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}
	payload, err := decodeStrictJSON[InvokePayload](raw)
	if err != nil || !payload.Confirmed {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	input, err := decodeStrictJSON[desktopProtectedLLMCredential](payload.Input)
	if err != nil || strings.TrimSpace(input.ID) == "" ||
		strings.TrimSpace(input.Credential) == "" || len(input.Credential) > 8192 {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	result, err := dispatcher.Dispatch(
		application.WithOperationInterface(ctx, application.OperationInterfaceDesktop),
		application.DispatchRequest{Operation: id, Input: application.LLMProviderCredentialInput{
			ID: input.ID, APIKey: input.Credential,
		}},
	)
	if err != nil {
		return nil, err
	}
	return result.Value, nil
}

func decodeStrictJSON[T any](raw json.RawMessage) (T, error) {
	var value T
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		trimmed = []byte("{}")
	}
	decoder := json.NewDecoder(bytes.NewReader(trimmed))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&value); err != nil {
		return value, err
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		if err == nil {
			err = fmt.Errorf("multiple JSON values")
		}
		return value, err
	}
	return value, nil
}

func requiresDesktopConfirmation(spec capability.Spec) bool {
	return spec.Confirmation.Mode == capability.ConfirmationRequired ||
		spec.Confirmation.Mode == capability.ConfirmationReview ||
		spec.Effects.Destructive || spec.ID == capability.SkillInstall || spec.ID == capability.SkillUpdate ||
		spec.ID == capability.TunnelEnable || spec.ID == capability.TunnelDisable ||
		spec.ID == capability.TunnelConfigure || spec.ID == capability.TunnelUse ||
		spec.ID == capability.TunnelUpdate || spec.ID == capability.TunnelAdminKeyVerify ||
		spec.ID == capability.AuthMCPEnable || spec.ID == capability.AuthMCPDisable ||
		spec.ID == capability.ConfigSet ||
		spec.ID == capability.IntegrationCodeGraphWorkspaceInit ||
		spec.ID == capability.IntegrationCodeGraphWorkspaceSync ||
		spec.ID == capability.ManagedAgentCancel ||
		spec.ID == capability.IntegrationTypeSafeEnable || spec.ID == capability.IntegrationTypeSafeDisable
}

func applicationOperationError(code application.ErrorCode) error {
	return &application.OperationError{Code: code, Err: errors.New("desktop operation rejected")}
}

func protocolErrorFromApplication(err error) *desktopprotocol.ProtocolError {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.Canceled) {
		return &desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorCancelled, Message: "operation was cancelled"}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorTimeout, Message: "operation timed out", Retryable: true}
	}
	semantics := application.ErrorSemanticsOf(err)
	protocolErr := &desktopprotocol.ProtocolError{Retryable: semantics.Retryable, Stale: semantics.Stale}
	switch semantics.Code {
	case application.ErrorInvalidArgument:
		protocolErr.Code = desktopprotocol.ErrorInvalidArgument
		protocolErr.Message = "operation input is invalid"
	case application.ErrorNotFound:
		protocolErr.Code = desktopprotocol.ErrorNotFound
		protocolErr.Message = "requested resource was not found"
	case application.ErrorConflict:
		protocolErr.Code = desktopprotocol.ErrorConflict
		protocolErr.Message = "operation conflicts with current state"
	case application.ErrorUnavailable:
		protocolErr.Code = desktopprotocol.ErrorUnavailable
		protocolErr.Message = "operation is unavailable"
	case application.ErrorUnsupported:
		protocolErr.Code = desktopprotocol.ErrorUnsupported
		protocolErr.Message = "operation is unsupported"
	default:
		protocolErr.Code = desktopprotocol.ErrorInternal
		protocolErr.Message = "operation failed"
	}
	return protocolErr
}

func desktopProtocolError(code desktopprotocol.ErrorCode, message string) error {
	return &desktopprotocol.ValidationError{Code: code, Detail: message}
}

func protocolErrorFromDesktopProtocol(err error) *desktopprotocol.ProtocolError {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.Canceled) {
		return &desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorCancelled, Message: "request was cancelled"}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorTimeout, Message: "request timed out", Retryable: true}
	}
	if validation, ok := desktopprotocol.AsValidationError(err); ok {
		message := "desktop request failed"
		switch validation.Code {
		case desktopprotocol.ErrorTooLarge:
			message = "desktop request is too large"
			if strings.HasPrefix(validation.Detail, "response payload exceeds") ||
				strings.HasPrefix(validation.Detail, "project context exceeds") ||
				strings.HasPrefix(validation.Detail, "desktop transfer exceeded") {
				message = "desktop response is too large"
			}
		case desktopprotocol.ErrorConflict:
			message = "desktop request conflicts with current state"
		case desktopprotocol.ErrorUnavailable:
			message = "desktop request is unavailable"
		case desktopprotocol.ErrorStaleSession:
			message = "desktop session is stale"
		case desktopprotocol.ErrorInvalidRequest, desktopprotocol.ErrorMalformed:
			message = "desktop request is invalid"
		}
		return &desktopprotocol.ProtocolError{
			Code:      validation.Code,
			Message:   message,
			Retryable: validation.Code == desktopprotocol.ErrorUnavailable || validation.Code == desktopprotocol.ErrorTimeout,
			Stale:     validation.Code == desktopprotocol.ErrorStaleSession,
		}
	}
	return &desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorInternal, Message: "desktop request failed"}
}
