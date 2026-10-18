package chatgptweb

import (
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// EffortIntent is the automatic fallback when an agent does not select an
// explicit ordinal level; classification uses the original task only.
type EffortIntent string

const (
	EffortAuto   EffortIntent = "auto"
	EffortLow    EffortIntent = "low"
	EffortMedium EffortIntent = "medium"
	EffortHigh   EffortIntent = "high"
)

const maxEffortClassificationBytes = 16 * 1024

var (
	quotedTaskMaterial      = regexp.MustCompile(`"[^"\n]*"|'[^'\n]*'|“[^”\n]*”|‘[^’\n]*’|\x60[^\x60\n]*\x60`)
	negatedTaskAction       = regexp.MustCompile(`(?i)\b(?:do not|don't|dont|never|without|avoid|no need to)\s+(?:(?:need to|try to|attempt to)\s+)?(?:implement|fix|refactor|restructure|migrate|debug|audit|build|modify|redesign)\b`)
	negatedVietnameseAction = regexp.MustCompile(`(?i)(?:không|đừng|chưa)\s+(?:cần\s+)?(?:triển khai|thực hiện|sửa|fix|refactor|tái cấu trúc|chuyển đổi|migrate|code)`)
	informationRequest      = regexp.MustCompile(`(?i)^\s*(?:what(?:\s+is|\s+are|\s+does|\s+would)?|why|how(?:\s+to|\s+would|\s+can)?|explain|describe|define|tell me|can you explain|compare|is it|giải thích|tại sao|là gì|thế nào|như thế nào|làm sao|cách nào|hướng dẫn|phân biệt|so sánh)(?:$|\s|[?!:,.])`)
	implementationAction    = regexp.MustCompile(`(?i)\b(?:implement|implementation|fix|debug|build|develop|modify|change|patch|code|repair|rewrite|redesign|overhaul|create|ship|deploy|refactor|restructure|migrate|migration)\b`)
	analysisAction          = regexp.MustCompile(`(?i)\b(?:audit|analy[sz]e|analysis|investigate|review|inspect|diagnose|debug|test|plan|design)\b`)
	highScope               = regexp.MustCompile(`(?i)\b(?:architecture|architectural|multi[- ]?module|cross[- ]?module|multi[- ]?service|cross[- ]?service|system[- ]?wide|codebase|entire repository|whole repository|entire project|distributed|end[- ]to[- ]end|large[- ]scale|breaking change|schema migration)\b`)
	highAction              = regexp.MustCompile(`(?i)\b(?:refactor|restructure|migrat(?:e|ion)|rearchitect|overhaul|redesign)\b`)
	analysisOnly            = regexp.MustCompile(`(?i)^\s*(?:audit|review|inspect|analy[sz]e|check|kiểm tra|đánh giá|phân tích|rà soát)(?:$|\s|[?!:,.])`)
)

func validEffortIntent(value EffortIntent) bool {
	switch value {
	case EffortAuto, EffortLow, EffortMedium, EffortHigh:
		return true
	default:
		return false
	}
}

// resolveEffortIntent applies an optional explicitly typed override before
// deterministic automatic classification. It never reads browser/account state
// and does not retain the original task in the driver.
func resolveEffortIntent(originalTask string, override EffortIntent) (EffortIntent, error) {
	if override == "" {
		override = EffortAuto
	}
	if !validEffortIntent(override) {
		return "", errors.New("ChatGPT Web effort must be auto, low, medium or high")
	}
	if override != EffortAuto {
		return override, nil
	}
	return classifyTaskEffort(originalTask), nil
}

// classificationText drops quoted examples, Markdown code, and quoted lines
// before inspecting only a bounded amount of task text. Bootstrap and
// connector prefixes are never passed into this function by the driver.
func classificationText(task string) string {
	if len(task) > maxEffortClassificationBytes {
		task = task[:maxEffortClassificationBytes]
		for !utf8.ValidString(task) {
			task = task[:len(task)-1]
		}
	}
	task = strings.ReplaceAll(task, "\r\n", "\n")
	var visible strings.Builder
	inFence := false
	for _, line := range strings.Split(task, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence || strings.HasPrefix(trimmed, ">") || strings.HasPrefix(trimmed, "|") {
			continue
		}
		if strings.HasPrefix(strings.ToLower(trimmed), "example:") || strings.HasPrefix(strings.ToLower(trimmed), "ví dụ:") {
			continue
		}
		visible.WriteString(quotedTaskMaterial.ReplaceAllString(line, " "))
		visible.WriteByte(' ')
	}
	cleaned := strings.ToLower(strings.Join(strings.Fields(visible.String()), " "))
	cleaned = negatedTaskAction.ReplaceAllString(cleaned, " ")
	cleaned = negatedVietnameseAction.ReplaceAllString(cleaned, " ")
	return strings.Join(strings.Fields(cleaned), " ")
}

// classifyTaskEffort classifies the *task*, not the composed bootstrap or
// provider prompt. It intentionally defaults uncertain/informational tasks to
// low, analysis/audit to medium, and broad implementations to high.
func classifyTaskEffort(originalTask string) EffortIntent {
	task := classificationText(originalTask)
	if task == "" || informationRequest.MatchString(task) {
		return EffortLow
	}
	hasImplementation := implementationAction.MatchString(task) ||
		containsAny(task, "triển khai", "thực hiện", "sửa lỗi", "sửa ", "khắc phục", "viết code", "tạo ", "xây dựng", "làm lại", "chỉnh sửa", "tái cấu trúc", "di chuyển")
	hasAnalysis := analysisAction.MatchString(task) ||
		containsAny(task, "kiểm tra", "phân tích", "đánh giá", "rà soát", "kiểm thử", "thiết kế", "lập kế hoạch", "xem xét")
	complexScope := highScope.MatchString(task) ||
		containsAny(task, "kiến trúc", "tái cấu trúc", "toàn bộ hệ thống", "toàn bộ dự án", "toàn bộ source", "nhiều module", "nhiều file", "đa module", "chuyển đổi hệ thống")
	complexAction := highAction.MatchString(task) || containsAny(task, "tái cấu trúc", "migrate", "chuyển đổi kiến trúc")
	if analysisOnly.MatchString(task) && !containsAny(task, " and fix ", " and implement ", " and refactor ", " rồi sửa ", " và sửa ", " và triển khai ") {
		return EffortMedium
	}
	if hasImplementation && (complexAction || complexScope) {
		return EffortHigh
	}
	if hasImplementation || hasAnalysis {
		return EffortMedium
	}
	return EffortLow
}

func containsAny(text string, fragments ...string) bool {
	for _, fragment := range fragments {
		if strings.Contains(text, fragment) {
			return true
		}
	}
	return false
}

// Free Think maps to a binary preference. Actual toggle interaction and
// post-click verification are handled by the later Free UI phase.
func effortThinkState(effort EffortIntent) (bool, bool) {
	switch effort {
	case EffortLow, EffortMedium, EffortHigh:
		return true, true
	default:
		return false, false
	}
}

// sliderTicks converts a slider's discovered ARIA bounds and optional step to
// a bounded ascending list of selectable numeric positions. Ambiguous or
// continuous/unbounded input is rejected rather than guessed.
func sliderTicks(minimum, maximum, step string) ([]float64, bool) {
	min, minErr := strconv.ParseFloat(strings.TrimSpace(minimum), 64)
	max, maxErr := strconv.ParseFloat(strings.TrimSpace(maximum), 64)
	if minErr != nil || maxErr != nil || math.IsNaN(min) || math.IsInf(min, 0) ||
		math.IsNaN(max) || math.IsInf(max, 0) || max <= min {
		return nil, false
	}
	stride := 1.0
	if strings.TrimSpace(step) != "" {
		var err error
		stride, err = strconv.ParseFloat(strings.TrimSpace(step), 64)
		if err != nil {
			return nil, false
		}
	}
	if stride <= 0 || math.IsNaN(stride) || math.IsInf(stride, 0) {
		return nil, false
	}
	count := (max - min) / stride
	if count < 1 || count > 63 || math.Abs(count-math.Round(count)) > 1e-7 {
		return nil, false
	}
	n := int(math.Round(count)) + 1
	ticks := make([]float64, n)
	for index := range ticks {
		ticks[index] = min + float64(index)*stride
	}
	ticks[n-1] = max
	return ticks, true
}

func selectableEffortTicks(ticks []float64) ([]float64, bool) {
	if len(ticks) < 2 || len(ticks) > 64 {
		return nil, false
	}
	for i, tick := range ticks {
		if math.IsNaN(tick) || math.IsInf(tick, 0) || (i > 0 && tick <= ticks[i-1]) {
			return nil, false
		}
	}
	return ticks[1:], true
}

// Never select the first slider position (Instant); discover all remaining
// positions from the live UI rather than assuming an account-specific count.
func effortSliderTarget(effort EffortIntent, ticks []float64) (float64, bool) {
	selectable, ok := selectableEffortTicks(ticks)
	if !ok {
		return 0, false
	}
	switch effort {
	case EffortLow:
		return selectable[0], true
	case EffortMedium:
		return selectable[(len(selectable)-1)/2], true
	case EffortHigh:
		return selectable[len(selectable)-1], true
	default:
		return 0, false
	}
}

func effortSliderTargetAtLevel(effort EffortIntent, level int, ticks []float64) (float64, bool) {
	if level == 0 {
		return effortSliderTarget(effort, ticks)
	}
	selectable, ok := selectableEffortTicks(ticks)
	if !ok || level < 2 || level > len(ticks) {
		return 0, false
	}
	return selectable[level-2], true
}
