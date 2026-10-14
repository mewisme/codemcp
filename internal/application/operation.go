package application

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/capability"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

type ErrorCode string

const (
	ErrorInvalidArgument ErrorCode = "invalid_argument"
	ErrorNotFound        ErrorCode = "not_found"
	ErrorConflict        ErrorCode = "conflict"
	ErrorUnavailable     ErrorCode = "unavailable"
	ErrorInternal        ErrorCode = "internal"
	ErrorUnsupported     ErrorCode = "unsupported"
)

type OperationError struct {
	Operation capability.ID
	Code      ErrorCode
	Retryable bool
	Stale     bool
	Err       error
}

func (err *OperationError) Error() string {
	if err == nil || err.Err == nil {
		return "operation failed"
	}
	return err.Err.Error()
}

func (err *OperationError) Unwrap() error {
	if err == nil {
		return nil
	}
	return err.Err
}

func ErrorCodeOf(err error) ErrorCode {
	var operationErr *OperationError
	if errors.As(err, &operationErr) {
		return operationErr.Code
	}
	return ErrorInternal
}

type ErrorSemantics struct {
	Code      ErrorCode `json:"code"`
	Retryable bool      `json:"retryable,omitempty"`
	Stale     bool      `json:"stale,omitempty"`
}

func ErrorSemanticsOf(err error) ErrorSemantics {
	if err == nil {
		return ErrorSemantics{}
	}
	var operationErr *OperationError
	if !errors.As(err, &operationErr) || operationErr == nil {
		return ErrorSemantics{Code: ErrorInternal}
	}
	retryable := operationErr.Retryable || operationErr.Code == ErrorUnavailable
	if errors.Is(operationErr.Err, context.Canceled) {
		retryable = false
	}
	return ErrorSemantics{Code: operationErr.Code, Retryable: retryable, Stale: operationErr.Stale}
}

type Result[T any] struct {
	Operation capability.ID
	Value     T
}

type DispatchRequest struct {
	Operation capability.ID
	Input     any
}

type DispatchResult struct {
	Operation capability.ID
	Metadata  capability.Spec
	Semantics OperationSemantics
	Value     any
}

type OperationSemantics struct {
	Kind          capability.Kind
	Authorization capability.AuthorizationClass
	Risk          capability.MutationRisk
	Confirmation  capability.ConfirmationPolicy
	Effects       capability.SemanticEffects
}

func OperationSemanticsFor(id capability.ID) (OperationSemantics, bool) {
	spec, ok := capability.Lookup(id)
	if !ok {
		return OperationSemantics{}, false
	}
	return operationSemantics(spec), true
}

func operationSemantics(spec capability.Spec) OperationSemantics {
	return OperationSemantics{
		Kind: spec.Kind, Authorization: spec.Authorization, Risk: spec.Risk,
		Confirmation: spec.Confirmation, Effects: spec.Effects,
	}
}

type OperationHandler func(context.Context, any) (any, error)

type OperationDispatcher interface {
	Dispatch(context.Context, DispatchRequest) (DispatchResult, error)
}

type Dispatcher struct {
	mu       sync.RWMutex
	handlers map[capability.ID]OperationHandler
	observer OperationObserver
}

func NewDispatcher() *Dispatcher {
	return &Dispatcher{handlers: map[capability.ID]OperationHandler{}}
}

func (dispatcher *Dispatcher) SetObserver(observer OperationObserver) {
	if dispatcher == nil {
		return
	}
	dispatcher.mu.Lock()
	dispatcher.observer = observer
	dispatcher.mu.Unlock()
}

func (dispatcher *Dispatcher) Register(id capability.ID, handler OperationHandler) error {
	if dispatcher == nil {
		return errors.New("operation dispatcher is nil")
	}
	if _, ok := capability.Lookup(id); !ok {
		return fmt.Errorf("unknown canonical operation: %s", id)
	}
	if handler == nil {
		return fmt.Errorf("operation %s handler is required", id)
	}
	dispatcher.mu.Lock()
	defer dispatcher.mu.Unlock()
	if _, exists := dispatcher.handlers[id]; exists {
		return fmt.Errorf("operation %s already has an application handler", id)
	}
	dispatcher.handlers[id] = handler
	return nil
}

func (dispatcher *Dispatcher) Bound(id capability.ID) bool {
	if dispatcher == nil {
		return false
	}
	dispatcher.mu.RLock()
	defer dispatcher.mu.RUnlock()
	return dispatcher.handlers[id] != nil
}

func decodeJSONInput[T any](operation capability.ID, raw json.RawMessage) (T, error) {
	var value T
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		trimmed = []byte("{}")
	}
	normalized, err := normalizeApplicationInput[T](trimmed)
	if err != nil {
		return value, operationError(operation, ErrorInvalidArgument, err)
	}
	decoder := json.NewDecoder(bytes.NewReader(normalized))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&value); err != nil {
		return value, operationError(operation, ErrorInvalidArgument, fmt.Errorf("invalid JSON input for %s: %w", operation, err))
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		if err == nil {
			err = errors.New("multiple JSON values")
		}
		return value, operationError(operation, ErrorInvalidArgument, fmt.Errorf("invalid JSON input for %s: %w", operation, err))
	}
	return value, nil
}

func (dispatcher *Dispatcher) Dispatch(ctx context.Context, request DispatchRequest) (DispatchResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	spec, ok := capability.Lookup(request.Operation)
	if !ok {
		return DispatchResult{}, operationError(request.Operation, ErrorUnsupported, fmt.Errorf("unknown canonical operation: %s", request.Operation))
	}
	if dispatcher == nil {
		return DispatchResult{}, operationError(request.Operation, ErrorUnavailable, errors.New("operation dispatcher is unavailable"))
	}
	dispatcher.mu.RLock()
	handler := dispatcher.handlers[request.Operation]
	observer := dispatcher.observer
	dispatcher.mu.RUnlock()
	if handler == nil {
		return DispatchResult{}, operationError(request.Operation, ErrorUnsupported, fmt.Errorf("canonical operation is not bound to an application handler: %s", request.Operation))
	}

	started := time.Now()
	value, err := handler(ctx, request.Input)
	if err != nil {
		normalized := normalizeOperationError(request.Operation, err)
		if observer != nil {
			observer(ctx, OperationObservation{
				Operation: request.Operation,
				Interface: OperationInterfaceFromContext(ctx),
				Duration:  time.Since(started),
				Success:   false,
				ErrorCode: ProductErrorCode(normalized),
			})
			markOperationObserved(ctx)
		}
		return DispatchResult{}, normalized
	}
	if observer != nil {
		observer(ctx, OperationObservation{
			Operation: request.Operation,
			Interface: OperationInterfaceFromContext(ctx),
			Duration:  time.Since(started),
			Success:   true,
		})
		markOperationObserved(ctx)
	}
	return DispatchResult{Operation: request.Operation, Metadata: spec, Semantics: operationSemantics(spec), Value: value}, nil
}

func normalizeOperationError(id capability.ID, err error) error {
	if err == nil {
		return nil
	}
	var operationErr *OperationError
	if errors.As(err, &operationErr) {
		if operationErr.Operation == "" {
			operationErr.Operation = id
		}
		return operationErr
	}
	code := ErrorInternal
	switch {
	case errors.Is(err, managedagent.ErrAgentNotFound):
		code = ErrorNotFound
	case errors.Is(err, managedagent.ErrAgentBusy), errors.Is(err, managedagent.ErrAgentNotIdle):
		code = ErrorConflict
	case errors.Is(err, managedagent.ErrManagerClosed):
		code = ErrorUnavailable
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		code = ErrorUnavailable
	}
	return &OperationError{Operation: id, Code: code, Err: err}
}

func operationError(id capability.ID, code ErrorCode, err error) error {
	if err == nil {
		return nil
	}
	return &OperationError{Operation: id, Code: code, Err: err}
}

func staleOperationError(id capability.ID, err error) error {
	if err == nil {
		return nil
	}
	return &OperationError{Operation: id, Code: ErrorConflict, Retryable: true, Stale: true, Err: err}
}

func retryableOperationError(id capability.ID, code ErrorCode, err error) error {
	if err == nil {
		return nil
	}
	return &OperationError{Operation: id, Code: code, Retryable: true, Err: err}
}

func runOperation[T any](ctx context.Context, component string, id capability.ID, message string, fields []tracepkg.Field, fn func() (T, error)) (Result[T], error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var zero T
	span := tracepkg.Start(ctx, component, string(id), message, fields...)
	value, err := fn()
	if err != nil {
		err = normalizeOperationError(id, err)
		span.FailMessage(message+" failed", err, tracepkg.String("operation_id", string(id)), tracepkg.String("error_code", string(ErrorCodeOf(err))))
		return Result[T]{Operation: id, Value: zero}, err
	}
	span.EndMessage(message+" completed", tracepkg.String("operation_id", string(id)))
	return Result[T]{Operation: id, Value: value}, nil
}
