package ponytail

import (
	"errors"
	"strings"
	"sync"
)

type Mode string

const (
	Off    Mode = "off"
	Lite   Mode = "lite"
	Full   Mode = "full"
	Ultra  Mode = "ultra"
	Review Mode = "review"

	maxStates            = 1024
	fallbackControllerID = "unidentified-controller"
)

type State struct {
	Mode             Mode `json:"mode"`
	InstructionsSent bool `json:"-"`
}

type Result struct {
	Available          bool   `json:"available"`
	Mode               Mode   `json:"mode"`
	Active             bool   `json:"active"`
	ActiveInstructions string `json:"active_instructions,omitempty"`
	RefreshHint        string `json:"refresh_hint,omitempty"`
	Notice             string `json:"notice,omitempty"`
	OneShot            string `json:"one_shot,omitempty"`
}

type stateKey struct {
	Controller string
	Workspace  string
}

type Manager struct {
	mu            sync.Mutex
	defaultActive bool
	defaultMode   Mode
	states        map[stateKey]State
	stateOrder    []stateKey
}

func NewManager(defaultActive bool, defaultMode ...Mode) *Manager {
	mode := Full
	if len(defaultMode) > 0 {
		if value, ok := NormalizeRuntimeMode(string(defaultMode[0])); ok {
			mode = value
		}
	}
	return &Manager{defaultActive: defaultActive, defaultMode: mode, states: map[stateKey]State{}}
}

func (m *Manager) SetDefaults(active bool, mode Mode) {
	if value, ok := NormalizeRuntimeMode(string(mode)); ok {
		mode = value
	} else {
		mode = Full
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.defaultActive == active && m.defaultMode == mode {
		return
	}
	m.defaultActive = active
	m.defaultMode = mode
	m.states = map[stateKey]State{}
	m.stateOrder = nil
}

// Turn preserves the workspace-only calling convention for clients without trusted controller identity.
func (m *Manager) Turn(workspaceID, prompt, action string) (Result, error) {
	return m.TurnForController("", workspaceID, prompt, action)
}

func (m *Manager) TurnForController(controllerID, workspaceID, prompt, action string) (Result, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return Result{}, errors.New("workspace id is required")
	}
	if strings.TrimSpace(prompt) == "" {
		return Result{}, errors.New("prompt is required")
	}
	if action != "turn" && action != "refresh" && action != "status" {
		return Result{}, errors.New("action must be turn, refresh, or status")
	}
	controllerID = strings.TrimSpace(controllerID)
	if controllerID == "" {
		controllerID = fallbackControllerID
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	key := stateKey{Controller: controllerID, Workspace: workspaceID}
	state, exists := m.states[key]
	if !exists {
		state.Mode = Off
		if m.defaultActive {
			state.Mode = m.defaultMode
		}
	}
	result := Result{Available: true, Mode: state.Mode, Active: state.Mode != Off}
	if action == "status" {
		if state.InstructionsSent && result.Active {
			result.RefreshHint = "Use action refresh if earlier Ponytail instructions are no longer in context."
		}
		return result, nil
	}
	if command, ok := OneShotCommand(prompt); ok {
		result.OneShot = command
		if command == "review" {
			result.Mode = Review
			result.Active = true
			result.ActiveInstructions = Instructions(Review)
		} else if instructions := OneShotInstructions("ponytail-" + command); instructions != "" {
			result.Active = true
			result.ActiveInstructions = "PONYTAIL ONE-SHOT — " + command + "\n\n" + instructions
		}
		if command == "help" {
			result.Notice = "Use /ponytail [default|lite|full|ultra|off], or /ponytail-review for a one-shot review."
		}
		return result, nil
	}
	if isDefaultAssignment(prompt) {
		result.Notice = "Persistent Ponytail defaults must be changed using CodeMCP config settings (integrations.ponytail.active and integrations.ponytail.mode); session mode was not changed."
		return result, nil
	}
	if requested, ok := requestedMode(prompt, m.defaultMode); ok {
		state.Mode = requested
		state.InstructionsSent = false
		if requested == Off {
			result.Notice = "PONYTAIL MODE OFF — earlier Ponytail instructions no longer apply to this controller and workspace."
		}
	}
	if !exists {
		if len(m.states) >= maxStates && len(m.stateOrder) > 0 {
			m.evictForControllerLocked(controllerID)
		}
		m.stateOrder = append(m.stateOrder, key)
	}
	result.Mode = state.Mode
	result.Active = state.Mode != Off
	if result.Active {
		if action == "refresh" || !state.InstructionsSent {
			result.ActiveInstructions = Instructions(state.Mode)
			state.InstructionsSent = true
		} else {
			result.RefreshHint = "Use action refresh if earlier Ponytail instructions are no longer in context."
		}
	}
	m.states[key] = state
	return result, nil
}

func (m *Manager) evictForControllerLocked(controllerID string) {
	index := 0
	for candidateIndex, candidate := range m.stateOrder {
		if candidate.Controller == controllerID {
			index = candidateIndex
			break
		}
	}
	key := m.stateOrder[index]
	delete(m.states, key)
	m.stateOrder = append(m.stateOrder[:index], m.stateOrder[index+1:]...)
}

func RequestedMode(prompt string) (Mode, bool) {
	if command, ok := OneShotCommand(prompt); ok && command == "review" {
		return Review, true
	}
	return requestedMode(prompt, Full)
}

func requestedMode(prompt string, defaultMode Mode) (Mode, bool) {
	value := strings.TrimSpace(strings.ToLower(prompt))
	standalone := strings.TrimRight(value, ".!? \t\r\n")
	if standalone == "stop ponytail" || standalone == "normal mode" {
		return Off, true
	}
	fields := strings.Fields(value)
	if len(fields) == 0 {
		return "", false
	}
	switch fields[0] {
	case "/ponytail", "@ponytail", "$ponytail", "/ponytail:ponytail", "@ponytail:ponytail", "$ponytail:ponytail":
		if len(fields) < 2 || (fields[1] == "default" && len(fields) == 2) {
			if mode, ok := NormalizeRuntimeMode(string(defaultMode)); ok {
				return mode, true
			}
			return Full, true
		}
		if fields[1] == "off" {
			return Off, true
		}
		return NormalizeRuntimeMode(fields[1])
	default:
		return "", false
	}
}

func isDefaultAssignment(prompt string) bool {
	fields := strings.Fields(strings.ToLower(strings.TrimSpace(prompt)))
	if len(fields) < 3 || fields[1] != "default" {
		return false
	}
	switch fields[0] {
	case "/ponytail", "@ponytail", "$ponytail", "/ponytail:ponytail", "@ponytail:ponytail", "$ponytail:ponytail":
		return true
	default:
		return false
	}
}

func OneShotCommand(prompt string) (string, bool) {
	fields := strings.Fields(strings.ToLower(strings.TrimSpace(prompt)))
	if len(fields) == 0 {
		return "", false
	}
	for _, prefix := range []string{"/ponytail-", "@ponytail-", "$ponytail-", "/ponytail:ponytail-", "@ponytail:ponytail-", "$ponytail:ponytail-"} {
		for _, command := range []string{"review", "audit", "debt", "gain", "help"} {
			if fields[0] == prefix+command {
				return command, true
			}
		}
	}
	return "", false
}

func NormalizeRuntimeMode(value string) (Mode, bool) {
	switch Mode(strings.ToLower(strings.TrimSpace(value))) {
	case Lite:
		return Lite, true
	case Full:
		return Full, true
	case Ultra:
		return Ultra, true
	default:
		return "", false
	}
}

func NormalizeMode(value string) (Mode, bool) {
	if mode, ok := NormalizeRuntimeMode(value); ok {
		return mode, true
	}
	switch Mode(strings.ToLower(strings.TrimSpace(value))) {
	case Off:
		return Off, true
	case Review:
		return Review, true
	default:
		return "", false
	}
}
