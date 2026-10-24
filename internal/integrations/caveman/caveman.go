package caveman

import (
	"errors"
	"regexp"
	"strings"
	"sync"
	"unicode"
)

type Mode string

const (
	Off         Mode = "off"
	Lite        Mode = "lite"
	Full        Mode = "full"
	Ultra       Mode = "ultra"
	WenyanLite  Mode = "wenyan-lite"
	WenyanFull  Mode = "wenyan-full"
	WenyanUltra Mode = "wenyan-ultra"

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

var (
	stopPattern  = regexp.MustCompile(`^(please\s+)?((stop|disable|deactivate|quit|exit|kill)\s+(the\s+)?caveman(\s+mode)?|turn\s+off\s+(the\s+)?caveman(\s+mode)?|caveman(\s+mode)?\s+(off|stop|disable|disabled)|(go\s+|back\s+to\s+|switch\s+(back\s+)?to\s+|return\s+to\s+)?normal\s+mode)[.!]*$`)
	startPattern = regexp.MustCompile(`^(please\s+)?((activate|enable|start|turn\s+on|use|switch\s+to)\s+(the\s+)?caveman(\s+mode)?|talk\s+like\s+(a\s+)?caveman|caveman(\s+mode)?(\s+(on|please|now))?)[.!]*$`)
	briefPattern = regexp.MustCompile(`^(please\s+)?(be\s+brief|be\s+terse|(use\s+)?(less|fewer)\s+tokens|shorter\s+answers)[.!]*$`)
)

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
	if action == "status" || isStatusCommand(prompt) {
		if state.InstructionsSent && result.Active {
			result.RefreshHint = "Use action refresh if earlier Caveman instructions are no longer in context."
		}
		return result, nil
	}
	if command, ok := OneShotCommand(prompt); ok {
		result.OneShot = command
		if instructions := OneShotInstructions(command); instructions != "" {
			result.Active = true
			result.ActiveInstructions = "CAVEMAN ONE-SHOT — " + command + "\n\n" + instructions
		}
		return result, nil
	}
	if isDefaultAssignment(prompt) {
		result.Notice = "Persistent Caveman defaults must be changed using CodeMCP config settings (integrations.caveman.active and integrations.caveman.mode); session mode was not changed."
		return result, nil
	}
	if requested, ok := RequestedMode(prompt, m.defaultMode); ok {
		state.Mode = requested
		state.InstructionsSent = false
		if requested == Off {
			result.Notice = "CAVEMAN MODE OFF — earlier Caveman instructions no longer apply to this controller and workspace."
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
			result.RefreshHint = "Use action refresh if earlier Caveman instructions are no longer in context."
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

func RequestedMode(prompt string, defaultMode Mode) (Mode, bool) {
	if mode, ok := NormalizeRuntimeMode(string(defaultMode)); ok {
		defaultMode = mode
	} else {
		defaultMode = Full
	}
	value := strings.ToLower(strings.TrimSpace(prompt))
	value = strings.Join(strings.Fields(value), " ")
	if value == "" {
		return "", false
	}
	if isStatusCommand(value) || isDefaultAssignment(value) {
		return "", false
	}
	if mode, ok := commandMode(value, defaultMode); ok {
		return mode, true
	}
	if strings.HasPrefix(value, "/") || strings.HasPrefix(value, "@") || strings.HasPrefix(value, "$") {
		return "", false
	}
	natural := strings.Join(strings.Fields(blankQuotedSpans(value)), " ")
	if stopPattern.MatchString(natural) {
		return Off, true
	}
	if startPattern.MatchString(natural) || briefPattern.MatchString(natural) {
		return defaultMode, true
	}
	return "", false
}

func commandMode(value string, defaultMode Mode) (Mode, bool) {
	fields := strings.Fields(value)
	if len(fields) == 0 {
		return "", false
	}
	if !isCavemanCommand(fields[0]) {
		switch fields[0] {
		case "/ultracave", "@ultracave", "$ultracave":
			return Ultra, true
		case "/megacave", "@megacave", "$megacave":
			return WenyanFull, true
		}
		return "", false
	}
	if len(fields) == 1 {
		return defaultMode, true
	}
	arg := normalizeModeArg(fields[1])
	switch arg {
	case "default":
		return defaultMode, true
	case "off", "stop", "disable":
		return Off, true
	case "wenyan":
		return WenyanFull, true
	}
	return NormalizeRuntimeMode(arg)
}

func isCavemanCommand(value string) bool {
	switch value {
	case "/caveman", "@caveman", "$caveman", "/caveman:caveman", "@caveman:caveman", "$caveman:caveman":
		return true
	}
	return false
}

func isStatusCommand(prompt string) bool {
	fields := strings.Fields(strings.ToLower(strings.TrimSpace(prompt)))
	return len(fields) >= 2 && isCavemanCommand(fields[0]) && normalizeModeArg(fields[1]) == "status"
}

func isDefaultAssignment(prompt string) bool {
	fields := strings.Fields(strings.ToLower(strings.TrimSpace(prompt)))
	return len(fields) > 2 && isCavemanCommand(fields[0]) && normalizeModeArg(fields[1]) == "default"
}

func normalizeModeArg(value string) string {
	return strings.TrimFunc(strings.ToLower(value), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '-' })
}

func NormalizeRuntimeMode(value string) (Mode, bool) {
	switch Mode(strings.ToLower(strings.TrimSpace(value))) {
	case Lite:
		return Lite, true
	case Full:
		return Full, true
	case Ultra:
		return Ultra, true
	case WenyanLite:
		return WenyanLite, true
	case WenyanFull:
		return WenyanFull, true
	case WenyanUltra:
		return WenyanUltra, true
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
	case "wenyan":
		return WenyanFull, true
	default:
		return "", false
	}
}

func blankQuotedSpans(value string) string {
	runes := []rune(value)
	for index := 0; index < len(runes); index++ {
		quote := runes[index]
		if quote != '"' && quote != '`' && quote != '\'' {
			continue
		}
		if quote == '\'' && index > 0 && (unicode.IsLetter(runes[index-1]) || unicode.IsDigit(runes[index-1])) {
			continue
		}
		if quote == '`' && index+2 < len(runes) && runes[index+1] == '`' && runes[index+2] == '`' {
			end := index + 3
			for end+2 < len(runes) && !(runes[end] == '`' && runes[end+1] == '`' && runes[end+2] == '`') {
				end++
			}
			if end+2 >= len(runes) {
				for cursor := index; cursor < len(runes); cursor++ {
					runes[cursor] = ' '
				}
				break
			}
			end += 2
			for cursor := index; cursor <= end; cursor++ {
				runes[cursor] = ' '
			}
			index = end
			continue
		}
		end := index + 1
		for end < len(runes) && runes[end] != quote {
			end++
		}
		if end >= len(runes) {
			continue
		}
		for cursor := index; cursor <= end; cursor++ {
			runes[cursor] = ' '
		}
		index = end
	}
	return string(runes)
}
