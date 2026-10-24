package readless

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxInputBytes = 1 << 20
	minBudget     = 1 << 10
	maxBudget     = 64 << 10
)

type Result struct {
	Text          string
	OriginalBytes int
	OutputBytes   int
	Reduced       bool
	Format        string
	Complete      bool
	Notice        string
}

type excerptUnit struct {
	text      string
	important bool
	required  bool
}

type jsonField struct {
	excerptUnit
	containers []int
	identifier bool
}

func Summarize(input []byte, format string, maxBytes int) (Result, error) {
	name := normalizeFormat(format)
	result := Result{OriginalBytes: len(input), Format: name}
	if maxBytes < minBudget || maxBytes > maxBudget {
		return result, fmt.Errorf("readless: output budget must be between %d and %d bytes", minBudget, maxBudget)
	}
	if len(input) > maxInputBytes {
		return result, fmt.Errorf("readless: input exceeds %d bytes", maxInputBytes)
	}
	if !utf8.Valid(input) || bytes.IndexByte(input, 0) >= 0 {
		return result, errors.New("readless: input must be UTF-8 text without NUL bytes")
	}
	if len(input) <= maxBytes {
		result.Text = string(input)
		result.OutputBytes = len(input)
		result.Complete = true
		return result, nil
	}

	var text, notice string
	var err error
	switch name {
	case "json":
		text, notice, err = summarizeJSON(input, maxBytes)
	case "csv":
		text, notice, err = summarizeCSV(input, maxBytes)
	case "yaml":
		text, notice, err = summarizeLines(input, maxBytes, "unparsed YAML preview")
	case "test":
		text, notice, err = summarizeLines(input, maxBytes, "test output")
	case "log":
		text, notice, err = summarizeLines(input, maxBytes, "log")
	default:
		text, notice, err = summarizeLines(input, maxBytes, "unrecognized-format preview")
	}
	if err != nil {
		return result, err
	}
	if len(text) == 0 || len(text) > maxBytes || len(text) >= len(input) || notice == "" {
		return result, errors.New("readless: could not produce a smaller, explicitly incomplete output")
	}
	result.Text = text
	result.Notice = notice
	result.OutputBytes = len(text)
	result.Reduced = true
	return result, nil
}

func normalizeFormat(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "log", "logs", "text/plain":
		return "log"
	case "test", "tests", "test-output", "go-test":
		return "test"
	case "json", "application/json":
		return "json"
	case "csv", "text/csv":
		return "csv"
	case "yaml", "yml", "application/yaml", "text/yaml":
		return "yaml"
	default:
		return "unknown"
	}
}

func summarizeLines(input []byte, budget int, label string) (string, string, error) {
	lines := strings.SplitAfter(string(input), "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	units := make([]excerptUnit, len(lines))
	for index, line := range lines {
		units[index] = excerptUnit{text: line, important: isSignal(line)}
	}
	text, notice, count, err := selectExcerpt(units, budget, label, "lines")
	if err != nil {
		return "", "", err
	}
	if count == 0 {
		return boundedPreview(input, budget, label)
	}
	return text, notice, nil
}

func summarizeCSV(input []byte, budget int) (string, string, error) {
	reader := csv.NewReader(bytes.NewReader(input))
	reader.FieldsPerRecord = 0
	var units []excerptUnit
	var offset int64
	for {
		record, err := reader.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return summarizeLines(input, budget, "unparsed CSV preview")
		}
		end := reader.InputOffset()
		if end <= offset || end > int64(len(input)) {
			return "", "", errors.New("readless: invalid CSV record boundary")
		}
		important := false
		for _, cell := range record {
			important = important || isSignal(cell)
		}
		units = append(units, excerptUnit{
			text:      string(input[offset:end]),
			important: important,
			required:  len(units) == 0,
		})
		offset = end
	}
	if len(units) == 0 {
		return summarizeLines(input, budget, "empty CSV preview")
	}
	if len(units) == 1 && !units[0].important && len(units[0].text) > budget {
		return boundedPreview(input, budget, "ambiguous CSV preview")
	}
	text, notice, count, err := selectExcerpt(units, budget, "CSV record excerpt", "records")
	if err != nil {
		return "", "", err
	}
	if count == 0 {
		return "", "", errors.New("readless: CSV header cannot fit within output budget")
	}
	return text, notice, nil
}

func summarizeJSON(input []byte, budget int) (string, string, error) {
	if err := validateJSONKeys(input); err != nil {
		if errors.Is(err, errDuplicateJSONKey) {
			return "", "", err
		}
		return summarizeLines(input, budget, "unparsed JSON preview")
	}
	decoder := json.NewDecoder(bytes.NewReader(input))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return summarizeLines(input, budget, "unparsed JSON preview")
	}
	fields := make([]jsonField, 0)
	container := 0
	if err := walkJSON(value, "$", "", nil, &container, &fields, 0); err != nil {
		return "", "", err
	}
	if len(fields) == 0 {
		return boundedPreview(input, budget, "JSON structure preview")
	}
	importantContainers := make(map[int]bool)
	for _, field := range fields {
		if field.important {
			for _, id := range field.containers {
				importantContainers[id] = true
			}
		}
	}
	units := make([]excerptUnit, len(fields))
	for i, field := range fields {
		units[i] = field.excerptUnit
		if field.identifier && len(field.containers) > 0 && importantContainers[field.containers[len(field.containers)-1]] {
			units[i].important = true
		}
	}
	text, notice, count, err := selectExcerpt(units, budget, "JSON scalar-field outline (not JSON)", "fields")
	if err != nil {
		return "", "", err
	}
	if count == 0 {
		return boundedPreview(input, budget, "JSON structure preview")
	}
	return text, notice, nil
}

func walkJSON(value any, path, key string, parents []int, nextID *int, fields *[]jsonField, depth int) error {
	if depth > 64 {
		return errors.New("readless: JSON nesting too deep to summarize safely")
	}
	switch data := value.(type) {
	case map[string]any:
		*nextID++
		parents = append(append([]int(nil), parents...), *nextID)
		keys := make([]string, 0, len(data))
		for name := range data {
			keys = append(keys, name)
		}
		sort.Strings(keys)
		for _, name := range keys {
			if err := walkJSON(data[name], path+"["+strconv.Quote(name)+"]", name, parents, nextID, fields, depth+1); err != nil {
				return err
			}
		}
	case []any:
		*nextID++
		parents = append(append([]int(nil), parents...), *nextID)
		for index, item := range data {
			if err := walkJSON(item, path+"["+strconv.Itoa(index)+"]", "", parents, nextID, fields, depth+1); err != nil {
				return err
			}
		}
	default:
		encoded, err := json.Marshal(data)
		if err != nil {
			return fmt.Errorf("readless: JSON scalar cannot be represented: %w", err)
		}
		if value, ok := data.(string); ok {
			encoded = []byte(strconv.Quote(value))
		}
		important := isSignal(key)
		switch item := data.(type) {
		case string:
			important = important || isSignal(item)
		case bool:
			important = important || !item
		}
		*fields = append(*fields, jsonField{
			excerptUnit: excerptUnit{text: path + " = " + string(encoded) + "\n", important: important},
			containers:  parents,
			identifier:  isIdentifierKey(key),
		})
	}
	return nil
}

func isIdentifierKey(key string) bool {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "id", "uuid", "name", "path", "file", "filename", "code", "test", "case", "request_id", "trace_id", "job_id", "task_id", "run_id", "build_id":
		return true
	default:
		return false
	}
}

func isSignal(value string) bool {
	lower := strings.ToLower(value)
	if strings.Contains(lower, "n't") || strings.Contains(lower, "n’t") {
		return true
	}
	for _, word := range strings.FieldsFunc(lower, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	}) {
		switch word {
		case "error", "errors", "err", "fail", "fails", "failed", "failure", "failures",
			"warn", "warning", "warnings", "panic", "fatal", "exception", "exceptions",
			"not", "no", "never", "cannot", "cant", "unable", "false", "without",
			"unavailable", "unreachable", "unhealthy", "notfound",
			"denied", "refused", "rejected", "reject", "invalid", "missing",
			"timeout", "timedout", "aborted", "abort", "assert", "assertion",
			"mismatch", "segfault", "unexpected":
			return true
		}
	}
	return false
}

func selectExcerpt(units []excerptUnit, budget int, label, noun string) (string, string, int, error) {
	chosen := make([]bool, len(units))
	for i, item := range units {
		chosen[i] = item.required || item.important
	}
	text, notice, count := renderExcerpt(units, chosen, label, noun)
	if len(text) > budget {
		return "", "", 0, errors.New("readless: important content does not fit budget; inspect the original source")
	}

	candidates := make([]int, 0, 20)
	for i := 0; i < len(units) && i < 12; i++ {
		candidates = append(candidates, i)
	}
	for i := len(units) - 4; i < len(units); i++ {
		if i >= 0 {
			candidates = append(candidates, i)
		}
	}
	if len(units) > 0 {
		candidates = append(candidates, len(units)/2)
	}
	for _, i := range candidates {
		if chosen[i] {
			continue
		}
		chosen[i] = true
		candidate, candidateNotice, candidateCount := renderExcerpt(units, chosen, label, noun)
		if len(candidate) <= budget {
			text, notice, count = candidate, candidateNotice, candidateCount
		} else {
			chosen[i] = false
		}
	}
	return text, notice, count, nil
}

func renderExcerpt(units []excerptUnit, chosen []bool, label, noun string) (string, string, int) {
	total, count := len(units), 0
	for _, keep := range chosen {
		if keep {
			count++
		}
	}
	notice := fmt.Sprintf("[ReadLess %s: INCOMPLETE; %d of %d %s omitted. Inspect original source; contents are NOT redacted.]", label, total-count, total, noun)
	var b strings.Builder
	b.WriteString(notice)
	b.WriteByte('\n')
	last := -1
	for index, keep := range chosen {
		if !keep {
			continue
		}
		if index > last+1 {
			fmt.Fprintf(&b, "[ReadLess: omitted %d %s]\n", index-last-1, noun)
		}
		b.WriteString(units[index].text)
		if !strings.HasSuffix(units[index].text, "\n") {
			b.WriteByte('\n')
		}
		last = index
	}
	if last < total-1 {
		fmt.Fprintf(&b, "[ReadLess: omitted %d %s]\n", total-last-1, noun)
	}
	return b.String(), notice, count
}

func boundedPreview(input []byte, budget int, label string) (string, string, error) {
	notice := fmt.Sprintf("[ReadLess %s: INCOMPLETE bounded head/tail preview; middle omitted, may contain errors or identifiers. Inspect original source; contents are NOT redacted.]", label)
	marker := "\n[ReadLess: omitted middle bytes]\n"
	room := budget - len(notice) - 1 - len(marker)
	if room < 2 {
		return "", "", errors.New("readless: output budget too small for explicit preview notice")
	}
	head := room / 2
	tail := room - head
	for head > 0 && !utf8.Valid(input[:head]) {
		head--
	}
	for tail > 0 && !utf8.Valid(input[len(input)-tail:]) {
		tail--
	}
	text := notice + "\n" + string(input[:head]) + marker + string(input[len(input)-tail:])
	return text, notice, nil
}

var errDuplicateJSONKey = errors.New("readless: duplicate JSON key; cannot safely summarize ambiguous object")

func validateJSONKeys(data []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	var visit func(int) error
	visit = func(depth int) error {
		if depth > 64 {
			return errors.New("readless: JSON nesting exceeds safe summary depth")
		}
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		delim, ok := token.(json.Delim)
		if !ok {
			return nil
		}
		switch delim {
		case '{':
			seen := make(map[string]struct{})
			for decoder.More() {
				token, err := decoder.Token()
				if err != nil {
					return err
				}
				key, ok := token.(string)
				if !ok {
					return errors.New("readless: malformed JSON object key")
				}
				if _, exists := seen[key]; exists {
					return errDuplicateJSONKey
				}
				seen[key] = struct{}{}
				if err := visit(depth + 1); err != nil {
					return err
				}
			}
			_, err = decoder.Token()
			return err
		case '[':
			for decoder.More() {
				if err := visit(depth + 1); err != nil {
					return err
				}
			}
			_, err = decoder.Token()
			return err
		}
		return errors.New("readless: malformed JSON delimiter")
	}
	if err := visit(0); err != nil {
		return err
	}
	if _, err := decoder.Token(); err != io.EOF {
		if err == nil {
			return errors.New("readless: trailing JSON tokens")
		}
		return err
	}
	return nil
}
