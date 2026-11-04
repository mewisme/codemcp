package agent

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"go.mewis.me/codemcp/internal/idgen"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const (
	MaxPromptBytes   = 64 * 1024
	MaxResultBytes   = 256 * 1024
	MaxErrorBytes    = 4 * 1024
	MaxModelBytes    = 128
	MaxTitleBytes    = 256
	InitialMaxDepth  = 1
	MaxParallelLimit = 128
)

var managedIDPattern = regexp.MustCompile(`^agent_[0-9a-f]{16}$`)

type ID string

func NewID() (ID, error) {
	value, err := idgen.New("agent", 8)
	if err != nil {
		return "", fmt.Errorf("generate managed agent id: %w", err)
	}
	return ID(value), nil
}

func ValidateID(id ID) error {
	if !managedIDPattern.MatchString(string(id)) {
		return errors.New("managed agent id must use agent_<16 lowercase hex characters>")
	}
	return nil
}

type State string

const (
	StateStarting          State = "starting"
	StateWorking           State = "working"
	StateIdle              State = "idle"
	StateCompletionPending State = "completion_pending"
	StateCompleted         State = "completed"
	StatePartial           State = "partial"
	StateBlocked           State = "blocked"
	StateCancelled         State = "cancelled"
	StateFailed            State = "failed"
	StateExpired           State = "expired"
)

func (state State) Valid() bool {
	switch state {
	case StateStarting, StateWorking, StateIdle, StateCompletionPending,
		StateCompleted, StatePartial, StateBlocked, StateCancelled,
		StateFailed, StateExpired:
		return true
	default:
		return false
	}
}

func (state State) Terminal() bool {
	switch state {
	case StateCompleted, StatePartial, StateBlocked, StateCancelled, StateFailed, StateExpired:
		return true
	default:
		return false
	}
}

func CanTransition(from, to State) bool {
	if !from.Valid() || !to.Valid() {
		return false
	}
	if from == to {
		return true
	}
	switch from {
	case StateStarting:
		return to == StateWorking || to == StateFailed || to == StateCancelled
	case StateWorking:
		return to == StateIdle || to == StateCompletionPending || to == StateFailed || to == StateCancelled
	case StateIdle:
		return to == StateWorking || to == StateExpired || to == StateFailed || to == StateCancelled
	case StateCompletionPending:
		return to == StateCompleted || to == StatePartial || to == StateBlocked || to == StateCancelled || to == StateFailed || to == StateExpired
	default:
		return false
	}
}

func ValidateTransition(from, to State) error {
	if !CanTransition(from, to) {
		return fmt.Errorf("invalid managed agent state transition %q -> %q", from, to)
	}
	return nil
}

type SpawnInput struct {
	WorkspaceID   string    `json:"workspace_id"`
	Prompt        string    `json:"prompt"`
	Backend       BackendID `json:"backend,omitempty"`
	Model         string    `json:"model,omitempty"`
	Effort        string    `json:"effort,omitempty"`
	ConnectorName string    `json:"connector_name,omitempty"`
}

// ResultFormat identifies the canonical agent result representation.
// An omitted value retains the legacy plaintext interpretation.
type ResultFormat string

const (
	ResultFormatPlaintext ResultFormat = "plaintext"
	ResultFormatMarkdown  ResultFormat = "markdown"
)

func (format ResultFormat) Valid() bool {
	return format == "" || format == ResultFormatPlaintext || format == ResultFormatMarkdown
}

// BoundResultFormat prevents truncated or malformed Markdown from being
// advertised as a complete source-format result.
func BoundResultFormat(result string, format ResultFormat) ResultFormat {
	if !format.Valid() || result == "" || len(result) > MaxResultBytes || !utf8.ValidString(result) {
		return ""
	}
	return format
}

func NormalizeSpawnInput(input SpawnInput) (SpawnInput, error) {
	input.WorkspaceID = strings.TrimSpace(input.WorkspaceID)
	if err := workspacestate.ValidateIdentityID(input.WorkspaceID); err != nil {
		return SpawnInput{}, fmt.Errorf("workspace_id: %w", err)
	}
	if err := validateRequiredText("prompt", input.Prompt, MaxPromptBytes); err != nil {
		return SpawnInput{}, err
	}
	if input.Backend != "" {
		backend, err := NormalizeBackendID(string(input.Backend))
		if err != nil {
			return SpawnInput{}, err
		}
		input.Backend = backend
	}
	var err error
	if input.Model, err = normalizeOptionalText("model", input.Model, MaxModelBytes); err != nil {
		return SpawnInput{}, err
	}
	if input.ConnectorName, err = normalizeOptionalText("connector_name", input.ConnectorName, MaxModelBytes); err != nil {
		return SpawnInput{}, err
	}
	input.Effort = strings.ToLower(strings.TrimSpace(input.Effort))
	switch input.Effort {
	case "", "auto", "low", "medium", "high":
	default:
		return SpawnInput{}, errors.New("effort must be auto, low, medium or high")
	}
	return input, nil
}

type Record struct {
	ID                 ID            `json:"id"`
	Backend            BackendID     `json:"backend"`
	WorkspaceID        string        `json:"workspace_id"`
	ParentID           ID            `json:"parent_id,omitempty"`
	Depth              int           `json:"depth"`
	Model              string        `json:"model,omitempty"`
	Title              string        `json:"title,omitempty"`
	State              State         `json:"state"`
	CreatedAt          time.Time     `json:"created_at"`
	UpdatedAt          time.Time     `json:"updated_at"`
	Turn               uint64        `json:"turn"`
	Revision           uint64        `json:"revision"`
	AttemptGeneration  uint64        `json:"attempt_generation,omitempty"`
	AttemptStartedAt   time.Time     `json:"-"`
	ClaimedAt          time.Time     `json:"-"`
	LastActivityAt     time.Time     `json:"-"`
	ProviderActive     bool          `json:"-"`
	ProviderObservedAt time.Time     `json:"-"`
	ProviderProgressAt time.Time     `json:"-"`
	InflightToolCalls  int           `json:"-"`
	RecoveryState      RecoveryState `json:"-"`
	RecoveryReason     string        `json:"-"`
	Result             string        `json:"result,omitempty"`
	ResultFormat       ResultFormat  `json:"result_format,omitempty"`
	// ResultFromCompletion identifies trusted, unbounded result_markdown from
	// agent_complete. Browser/other backend results remain size bounded.
	ResultFromCompletion bool       `json:"-"`
	Error                string     `json:"error,omitempty"`
	Owner                Controller `json:"-"`
}

type Snapshot struct {
	ID                 ID            `json:"id"`
	Backend            BackendID     `json:"backend"`
	WorkspaceID        string        `json:"workspace_id"`
	ParentID           ID            `json:"parent_id,omitempty"`
	Depth              int           `json:"depth"`
	Model              string        `json:"model,omitempty"`
	Title              string        `json:"title,omitempty"`
	State              State         `json:"state"`
	CreatedAt          time.Time     `json:"created_at"`
	UpdatedAt          time.Time     `json:"updated_at"`
	Turn               uint64        `json:"turn"`
	Revision           uint64        `json:"revision"`
	AttemptGeneration  uint64        `json:"attempt_generation,omitempty"`
	AttemptStartedAt   *time.Time    `json:"attempt_started_at,omitempty"`
	ClaimedAt          *time.Time    `json:"claimed_at,omitempty"`
	LastActivityAt     *time.Time    `json:"last_activity_at,omitempty"`
	ProviderActive     bool          `json:"provider_active,omitempty"`
	ProviderObservedAt *time.Time    `json:"provider_observed_at,omitempty"`
	ProviderProgressAt *time.Time    `json:"provider_progress_at,omitempty"`
	InflightToolCalls  int           `json:"inflight_tool_calls,omitempty"`
	RecoveryState      RecoveryState `json:"recovery_state,omitempty"`
	RecoveryReason     string        `json:"recovery_reason,omitempty"`
	Result             string        `json:"result,omitempty"`
	ResultFormat       ResultFormat  `json:"result_format,omitempty"`
	Error              string        `json:"error,omitempty"`
}

func (record Record) Snapshot() Snapshot {
	result := BoundResult(record.Result)
	format := BoundResultFormat(record.Result, record.ResultFormat)
	if record.ResultFromCompletion {
		// A claimed agent_complete payload is canonical, verbatim Markdown.
		// No application-level byte limit applies to this source.
		result, format = record.Result, ResultFormatMarkdown
	}
	snapshot := Snapshot{
		ID: record.ID, Backend: record.Backend, WorkspaceID: record.WorkspaceID,
		ParentID: record.ParentID, Depth: record.Depth, Model: record.Model, Title: record.Title,
		State:     record.State,
		CreatedAt: record.CreatedAt, UpdatedAt: record.UpdatedAt, Turn: record.Turn, Revision: record.Revision,
		AttemptGeneration: record.AttemptGeneration, InflightToolCalls: record.InflightToolCalls,
		ProviderActive: record.ProviderActive,
		RecoveryState:  record.RecoveryState, RecoveryReason: BoundErrorText(record.RecoveryReason),
		Result: result, ResultFormat: format,
		Error: BoundErrorText(record.Error),
	}
	if !record.AttemptStartedAt.IsZero() {
		started := record.AttemptStartedAt.UTC()
		snapshot.AttemptStartedAt = &started
	}
	if !record.ProviderObservedAt.IsZero() {
		observed := record.ProviderObservedAt.UTC()
		snapshot.ProviderObservedAt = &observed
	}
	if !record.ProviderProgressAt.IsZero() {
		progress := record.ProviderProgressAt.UTC()
		snapshot.ProviderProgressAt = &progress
	}
	if !record.ClaimedAt.IsZero() {
		claimed := record.ClaimedAt.UTC()
		snapshot.ClaimedAt = &claimed
	}
	if !record.LastActivityAt.IsZero() {
		activity := record.LastActivityAt.UTC()
		snapshot.LastActivityAt = &activity
	}
	return snapshot
}

// RecoveryState describes the current attempt lifecycle, not a new agent state.
// Attempts may recover without changing the controller-visible AgentID or Turn.
type RecoveryState string

const (
	RecoveryNone     RecoveryState = ""
	RecoveryFencing  RecoveryState = "fencing"
	RecoveryBackoff  RecoveryState = "backoff"
	RecoverySpawning RecoveryState = "spawning"
)

func BoundResult(value string) string {
	return boundUTF8(value, MaxResultBytes)
}

func BoundError(err error) string {
	if err == nil {
		return ""
	}
	return BoundErrorText(err.Error())
}

func BoundErrorText(value string) string {
	return boundUTF8(strings.TrimSpace(value), MaxErrorBytes)
}

// NormalizeTitle bounds untrusted browser page text before exposing it as
// presentation-only agent metadata.
func NormalizeTitle(value string) string {
	value = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return ' '
		}
		return r
	}, value)
	return boundUTF8(strings.Join(strings.Fields(value), " "), MaxTitleBytes)
}

func ValidateDelegation(parentID ID, depth int) error {
	if depth < 1 || depth > InitialMaxDepth {
		return fmt.Errorf("managed agent depth must be between 1 and %d", InitialMaxDepth)
	}
	if parentID != "" {
		if err := ValidateID(parentID); err != nil {
			return fmt.Errorf("parent_id: %w", err)
		}
		if depth <= 1 {
			return errors.New("managed parent requires nested delegation depth")
		}
	}
	return nil
}

func validateRequiredText(field, value string, limit int) error {
	if strings.TrimSpace(value) == "" {
		return fmt.Errorf("%s is required", field)
	}
	if !utf8.ValidString(value) {
		return fmt.Errorf("%s must be valid UTF-8", field)
	}
	if len(value) > limit {
		return fmt.Errorf("%s exceeds %d-byte limit", field, limit)
	}
	return nil
}

func normalizeOptionalText(field, value string, limit int) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", nil
	}
	if !utf8.ValidString(value) {
		return "", fmt.Errorf("%s must be valid UTF-8", field)
	}
	if len(value) > limit {
		return "", fmt.Errorf("%s exceeds %d-byte limit", field, limit)
	}
	return value, nil
}

func boundUTF8(value string, limit int) string {
	if limit <= 0 || value == "" {
		return ""
	}
	if !utf8.ValidString(value) {
		value = strings.ToValidUTF8(value, "")
	}
	if len(value) <= limit {
		return value
	}
	value = value[:limit]
	for value != "" && !utf8.ValidString(value) {
		value = value[:len(value)-1]
	}
	return value
}
