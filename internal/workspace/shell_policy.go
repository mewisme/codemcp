package workspace

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"go.mewis.me/codemcp/internal/commandpattern"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/controlguard"
)

const maxNestedShellDepth = 4

var (
	absolutePathLiteral = regexp.MustCompile(`(?i)(?:[a-z]:[\\/]|/)[^\"'()\s,;]+`)
	inlineMutationAPI   = regexp.MustCompile(`(?i)(?:\bopen\s*\(|\b(?:write_text|write_bytes|writefile|writefilesync|appendfile|appendfilesync|createwritestream|unlink|unlinksync|rename|renamesync|copyfile|copyfilesync|mkdir|mkdirsync|rmdir|rmdirsync|truncate|remove|replace|rmtree|move)\s*\(|\bos\.system\s*\(|\bsubprocess\.|\bchild_process\b|\bexecsync\s*\(|\bspawnsync\s*\()`)
	toolContextMutation = regexp.MustCompile(`(?i)(?:\bunset\s+CM_TOOL_CONTEXT\b|\benv\b[^\r\n;&|]*(?:-u\s+CM_TOOL_CONTEXT\b|--unset(?:=|\s+)CM_TOOL_CONTEXT\b)|\b(?:set|setx)\s+CM_TOOL_CONTEXT\s*=|\bRemove-Item\s+(?:Env:|env:\\)CM_TOOL_CONTEXT\b|\bos\.environ\s*\.\s*(?:pop|__delitem__)\s*\(\s*["']CM_TOOL_CONTEXT["']|\bdelete\s+process\.env\.CM_TOOL_CONTEXT\b)`)
	windowsEnvReference = regexp.MustCompile(`%([A-Za-z_][A-Za-z0-9_]*)%`)
	writeCommands       = map[string]bool{
		"cp": true, "copy": true, "xcopy": true, "robocopy": true, "install": true, "touch": true, "mkdir": true, "md": true,
		"tee": true, "truncate": true, "ln": true, "link": true, "mkfifo": true,
		"new-item": true, "set-content": true, "add-content": true, "out-file": true, "copy-item": true,
	}
	pathMutationCommands = map[string]bool{
		"chmod": true, "chown": true, "chgrp": true, "sed": true, "perl": true, "dd": true, "rsync": true, "curl": true, "wget": true,
	}
	writeMinimumOperands = map[string]int{
		"cp": 2, "copy": 2, "xcopy": 2, "robocopy": 2, "install": 2, "ln": 2, "link": 2, "copy-item": 2,
	}
	powerShellPathParameters = map[string]bool{
		"-path": true, "-literalpath": true, "-destination": true, "-filepath": true,
	}
)

func (m *Manager) ValidateShellCommand(id, baseDirectory, command string) error {
	return m.ValidateShellCommandContext(context.Background(), id, baseDirectory, command)
}

func (m *Manager) ValidateShellCommandContext(ctx context.Context, id, baseDirectory, command string) error {
	_, cwd, err := m.ResolveDirectory(id, baseDirectory)
	if err != nil {
		return err
	}
	if toolContextMutation.MatchString(command) {
		return controlguard.NewReason(controlguard.CodeContextTamper, "context_mutation", "MCP tool execution context cannot be cleared from shell commands", false, nil)
	}
	classification := ClassifyCodeMCPInvocation(cwd, command, configformat.RootPath())
	if classification.Recognized {
		switch {
		case classification.HardDenied:
			return controlguard.NewReason(controlguard.CodeControlPlaneMutation, "control_plane_command", "control-plane command denied from MCP shell: this CodeMCP operation cannot run through shell tools", false, nil)
		case classification.ApprovalRequired:
			invocation, approvable := DirectControlPlaneInvocationAt(cwd, command, configformat.RootPath())
			if approvable && invocation != nil {
				if granted, ok := controlguard.ApprovalFromContext(ctx); ok && controlguard.SameInvocation(granted.Invocation, *invocation) {
					return nil
				}
			}
			return controlguard.NewReason(controlguard.CodeControlPlaneMutation, "authorization_required", "control-plane mutation requires local approval", approvable, invocation)
		}
	}
	if err := m.validateProtectedShellAccess(cwd, command, 0); err != nil {
		var denied *protectedShellDenial
		if errors.As(err, &denied) {
			return controlguard.NewReason(controlguard.CodeProtectedState, denied.reason, denied.Error(), false, nil)
		}
		return controlguard.NewReason(controlguard.CodeProtectedState, "protected_shell_parse", "control-plane state access denied: shell syntax could not be safely inspected; use workspace file tools for project files or dedicated CodeMCP tools for managed state", false, nil)
	}
	if reason, denied := unboundedRemoteSessionReason(command); denied {
		return controlguard.NewReason(controlguard.CodeExternalMutation, "unbounded_remote_session", "unbounded remote session denied from MCP shell: "+reason, false, nil)
	}
	if !m.IsMutationCommand(command) {
		return nil
	}
	if err := m.ValidateMutationCommand(id, baseDirectory, command); err != nil {
		return err
	}
	if code, category, reason, guarded := shellApprovalRisk(command); guarded {
		if grant, ok := controlguard.GrantFromContext(ctx); ok && grant.Code == code {
			return nil
		}
		invocation := &controlguard.Invocation{Command: strings.TrimSpace(command)}
		return controlguard.NewReason(code, "authorization_required", category+" shell mutation requires local approval: "+reason, true, invocation)
	}
	return nil
}

func shellApprovalRisk(command string) (controlguard.Code, string, string, bool) {
	if reason, ok := destructiveMutationReason(command); ok && strings.HasPrefix(reason, "Git ") {
		return controlguard.CodeDestructiveMutation, "destructive", reason, true
	}
	if reason, ok := approvalExternalMutationReason(command); ok {
		return controlguard.CodeExternalMutation, "external", reason, true
	}
	if reason, ok := hostMutationReason(command); ok {
		return controlguard.CodeHostMutation, "host", reason, true
	}
	if reason, ok := destructiveMutationReason(command); ok {
		return controlguard.CodeDestructiveMutation, "destructive", reason, true
	}
	return "", "", "", false
}

func approvalExternalMutationReason(command string) (string, bool) {
	return shellInvocationReason(command, func(name string, args []string) (string, bool) {
		if name == "git" {
			if gitCommand, _, ok := gitCommand(args); ok && gitCommand == "push" {
				return "", false
			}
		}
		return externalMutationReasonForInvocation(name, args)
	})
}

func unboundedRemoteSessionReason(command string) (string, bool) {
	return unboundedRemoteSessionReasonDepth(command, 0)
}

func unboundedRemoteSessionReasonDepth(command string, depth int) (string, bool) {
	if depth >= maxNestedShellDepth {
		return "nested remote session depth exceeded", true
	}
	segments, err := splitShellSegments(command)
	if err != nil {
		return "", false
	}
	for _, segment := range segments {
		tokens, err := shellWords(segment)
		if err != nil || len(tokens) == 0 {
			continue
		}
		name, _ := commandName(tokens)
		switch name {
		case "sftp", "ftp", "telnet":
			return name + " interactive session cannot be statically bounded", true
		}
		name, args := commandName(tokens)
		if inner, ok := nestedShellCommand(name, args); ok {
			if reason, denied := unboundedRemoteSessionReasonDepth(inner, depth+1); denied {
				return reason, true
			}
		}
	}
	return "", false
}

func DirectControlPlaneInvocation(command string) (*controlguard.Invocation, bool) {
	return DirectControlPlaneInvocationAt("", command, configformat.DefaultRootPath())
}

func DirectControlPlaneInvocationAt(cwd, command, inheritedConfigRoot string) (*controlguard.Invocation, bool) {
	classification := ClassifyCodeMCPInvocation(cwd, command, inheritedConfigRoot)
	if !classification.Recognized || !classification.ApprovalRequired || !directCodeMCPInvocationOnly(command, classification.Kind) {
		return nil, false
	}
	return classification.ControlInvocation(), true
}

func directCodeMCPInvocationOnly(command string, kind CodeMCPInvocationKind) bool {
	segments, err := splitShellSegments(command)
	if err != nil || len(segments) != 1 || strings.TrimSpace(command) != strings.TrimSpace(segments[0]) {
		return false
	}
	tokens, err := shellWords(segments[0])
	if err != nil || len(tokens) == 0 {
		return false
	}
	switch kind {
	case CodeMCPInvocationInstalled:
		return isCMBinary(tokens[0])
	case CodeMCPInvocationSourceRun:
		return isGoCommand(tokens[0])
	default:
		return false
	}
}

func SimilarCommandPattern(command string) (string, bool) {
	segments, err := splitShellSegments(command)
	if err != nil || len(segments) != 1 || strings.TrimSpace(command) != strings.TrimSpace(segments[0]) {
		return "", false
	}
	tokens, err := shellWords(segments[0])
	if err != nil || len(tokens) < 2 {
		return "", false
	}
	name, args := commandName(tokens)
	if name == "" || len(args) == 0 || strings.HasPrefix(args[0], "-") {
		return "", false
	}
	if isCMBinary(name) || isGoCommand(name) && strings.EqualFold(args[0], "run") {
		return "", false
	}
	prefix := []string{name, args[0]}
	return strings.Join(prefix, " ") + " **", true
}

func MatchSimilarCommand(pattern, command string) bool {
	pattern = strings.TrimSpace(pattern)
	if pattern == "" {
		return false
	}
	segments, err := splitShellSegments(command)
	if err != nil || len(segments) != 1 || strings.TrimSpace(command) != strings.TrimSpace(segments[0]) {
		return false
	}
	tokens, err := shellWords(segments[0])
	if err != nil || len(tokens) == 0 {
		return false
	}
	name, args := commandName(tokens)
	argv := append([]string{name}, args...)
	compiled, err := commandpattern.Parse(pattern)
	return err == nil && compiled.Match(argv)
}

type protectedShellDenial struct {
	reason  string
	message string
}

func (e *protectedShellDenial) Error() string { return e.message }

func protectedShellError(reason, explanation string) error {
	return &protectedShellDenial{reason: reason, message: "control-plane state access denied from MCP shell: " + explanation + "; use dedicated CodeMCP tools for managed state, or workspace file tools for project files"}
}

func (m *Manager) validateProtectedShellAccess(cwd, command string, depth int) error {
	if m.protectedRoot == "" {
		return nil
	}
	if depth >= maxNestedShellDepth {
		return protectedShellError("protected_shell_depth", "nested shell inspection depth exceeded")
	}
	segments, err := splitShellSegments(command)
	if err != nil {
		return protectedShellError("protected_shell_parse", "shell syntax cannot be safely inspected")
	}
	for _, segment := range segments {
		tokens, err := shellWords(segment)
		if err != nil {
			return protectedShellError("protected_shell_parse", "shell arguments cannot be safely inspected")
		}
		if len(tokens) == 0 {
			continue
		}
		name, args := commandName(tokens)
		if inner, ok := nestedShellCommand(name, args); ok {
			if err := m.validateProtectedShellAccess(cwd, inner, depth+1); err != nil {
				var denied *protectedShellDenial
				if errors.As(err, &denied) && denied.reason != "protected_shell_depth" && denied.reason != "protected_shell_parse" {
					return protectedShellError("protected_nested_shell", "nested shell command references managed control-plane state")
				}
				return err
			}
		}
		if m.referencesProtectedText(cwd, segment) {
			expanded := normalizeShellPathText(expandShellPathVariables(segment))
			root := strings.TrimRight(normalizeShellPathText(m.protectedRoot), "/")
			if root != "" && strings.Contains(expanded, root+"/") {
				return protectedShellError("protected_state_text_reference", "command text references managed control-plane state")
			}
			return protectedShellError("protected_state_path_token", "shell argument resolves to managed control-plane state")
		}
		for _, token := range tokens {
			if m.protectedShellToken(cwd, token) {
				return protectedShellError("protected_state_path_token", "shell argument resolves to managed control-plane state")
			}
		}
	}
	return nil
}

func (m *Manager) referencesProtectedText(cwd, value string) bool {
	expanded := expandShellPathVariables(value)
	normalized, root := normalizeShellPathText(expanded), strings.TrimRight(normalizeShellPathText(m.protectedRoot), "/")
	if root != "" && strings.Contains(normalized, root+"/") {
		return true
	}
	for _, candidate := range absolutePathLiteral.FindAllString(expanded, -1) {
		if m.protectedShellToken(cwd, candidate) {
			return true
		}
	}
	for _, token := range strings.Fields(expanded) {
		if m.protectedShellToken(cwd, strings.Trim(token, `"'(),`)) {
			return true
		}
	}
	return false
}

func (m *Manager) protectedShellToken(cwd, value string) bool {
	value = strings.TrimSpace(value)
	if value == "" || strings.Contains(value, "://") {
		return false
	}
	if index := strings.IndexByte(value, '='); index > 0 && strings.HasPrefix(value, "-") {
		value = value[index+1:]
	}
	value = strings.Trim(value, `"'(),`)
	value = expandShellPathVariables(value)
	if strings.HasPrefix(value, "~") {
		if home, err := os.UserHomeDir(); err == nil {
			value = filepath.Join(home, strings.TrimLeft(strings.TrimPrefix(value, "~"), `/\`))
		}
	}
	if index := strings.IndexAny(value, "*?["); index >= 0 {
		value = strings.TrimRight(value[:index], `/\`)
	}
	if value == "" || (!filepath.IsAbs(value) && !strings.ContainsAny(value, `/\`)) {
		return false
	}
	if !filepath.IsAbs(value) {
		value = filepath.Join(cwd, value)
	}
	canonical, err := canonicalForContainment(value, false)
	return err == nil && m.protected(canonical)
}

func expandShellPathVariables(value string) string {
	value = os.ExpandEnv(value)
	if strings.Contains(value, "%") {
		value = windowsEnvReference.ReplaceAllStringFunc(value, func(match string) string {
			name := strings.Trim(match, "%")
			if env := os.Getenv(name); env != "" {
				return env
			}
			return match
		})
	}
	return value
}

func normalizeShellPathText(value string) string {
	return strings.ToLower(strings.ReplaceAll(value, `\\`, "/"))
}

func (m *Manager) isMutationCommand(command string, depth int) bool {
	if mutationWord.MatchString(command) {
		return true
	}
	targets, err := outputRedirectionTargets(command)
	if err != nil || len(targets) > 0 {
		return true
	}
	if depth >= maxNestedShellDepth {
		return false
	}
	segments, err := splitShellSegments(command)
	if err != nil {
		return true
	}
	for _, segment := range segments {
		tokens, err := shellWords(segment)
		if err != nil || len(tokens) == 0 {
			continue
		}
		name, args := commandName(tokens)
		if name == "git" && isGitMutation(args) {
			return true
		}
		if _, ok := hostMutationReasonForInvocation(name, args); ok {
			return true
		}
		if _, ok := externalMutationReasonForInvocation(name, args); ok {
			return true
		}
		if mutationCommands[name] {
			return true
		}
		if pathMutationCommands[name] && isKnownPathMutation(name, args) {
			return true
		}
		if writeCommands[name] {
			return true
		}
		if inner, ok := nestedShellCommand(name, args); ok && m.isMutationCommand(inner, depth+1) {
			return true
		}
		if code, ok := inlineInterpreterCode(name, args); ok && inlineMutationAPI.MatchString(code) {
			return true
		}
	}
	return false
}

func isKnownPathMutation(name string, args []string) bool {
	switch name {
	case "chmod", "chown", "chgrp", "rsync":
		return true
	case "sed":
		return hasSedInPlace(args)
	case "perl":
		return hasPerlInPlace(args)
	case "dd":
		_, ok := assignmentValue(args, "of")
		return ok
	case "curl":
		return hasAnyOption(args, "-o", "--output", "--output-dir", "-O", "--remote-name")
	case "wget":
		return hasAnyOption(args, "-O", "--output-document", "-P", "--directory-prefix")
	default:
		return false
	}
}

func hasAnyOption(args []string, options ...string) bool {
	for _, arg := range args {
		for _, option := range options {
			if strings.EqualFold(arg, option) || strings.HasPrefix(strings.ToLower(arg), strings.ToLower(option)+"=") {
				return true
			}
		}
	}
	return false
}

func assignmentValue(args []string, key string) (string, bool) {
	prefix := strings.ToLower(key) + "="
	for _, arg := range args {
		if strings.HasPrefix(strings.ToLower(arg), prefix) {
			return arg[len(prefix):], true
		}
	}
	return "", false
}

func hasSedInPlace(args []string) bool {
	for _, arg := range args {
		lower := strings.ToLower(arg)
		if lower == "-i" || lower == "--in-place" || strings.HasPrefix(lower, "--in-place=") || (strings.HasPrefix(lower, "-i") && len(lower) > 2) {
			return true
		}
	}
	return false
}

func hasPerlInPlace(args []string) bool {
	for _, arg := range args {
		if strings.HasPrefix(arg, "-") && !strings.HasPrefix(arg, "--") && strings.Contains(strings.TrimPrefix(arg, "-"), "i") {
			return true
		}
	}
	return false
}

func isCMBinary(name string) bool {
	switch strings.ToLower(strings.TrimSuffix(filepath.Base(name), ".exe")) {
	case "cm":
		return true
	default:
		return false
	}
}

func (m *Manager) validateWriteOperands(id, cwd, name string, args []string) error {
	if isPowerShellWriteCommand(name) {
		return m.validatePowerShellWriteOperands(id, cwd, name, args)
	}
	operands := make([]string, 0, len(args))
	optionsDone := false
	for _, arg := range args {
		if arg == "--" {
			optionsDone = true
			continue
		}
		if !optionsDone && strings.HasPrefix(arg, "-") {
			if index := strings.IndexByte(arg, '='); index > 0 {
				value := strings.TrimSpace(arg[index+1:])
				if value != "" && (looksLikePath(value) || unsafeShellPath(value)) {
					if err := m.validateLiteralPath(id, cwd, value, false); err != nil {
						return err
					}
				}
			}
			continue
		}
		operands = append(operands, arg)
	}
	minimum := 1
	if value, ok := writeMinimumOperands[name]; ok {
		minimum = value
	}
	if len(operands) < minimum {
		return fmt.Errorf("expected at least %d path operand(s)", minimum)
	}
	for _, operand := range operands {
		if isNullDevice(operand) {
			continue
		}
		if err := m.validateLiteralPath(id, cwd, operand, false); err != nil {
			return err
		}
	}
	return nil
}

func (m *Manager) validatePowerShellWriteOperands(id, cwd, name string, args []string) error {
	required := 1
	if name == "copy-item" {
		required = 2
	}
	var paths []string
	var positional []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		lower := strings.ToLower(arg)
		if index := strings.IndexByte(lower, '='); index > 0 && powerShellPathParameters[lower[:index]] {
			paths = append(paths, arg[index+1:])
			continue
		}
		if powerShellPathParameters[lower] {
			if i+1 >= len(args) {
				return fmt.Errorf("%s requires a value", arg)
			}
			paths = append(paths, args[i+1])
			i++
			continue
		}
		if strings.HasPrefix(arg, "-") {
			continue
		}
		positional = append(positional, arg)
	}
	for len(paths) < required && len(positional) > 0 {
		paths = append(paths, positional[0])
		positional = positional[1:]
	}
	if len(paths) < required {
		return fmt.Errorf("expected at least %d path operand(s)", required)
	}
	for _, value := range paths {
		if isNullDevice(value) {
			continue
		}
		if err := m.validateLiteralPath(id, cwd, value, false); err != nil {
			return err
		}
	}
	return nil
}

func isPowerShellWriteCommand(name string) bool {
	switch name {
	case "new-item", "set-content", "add-content", "out-file", "copy-item", "clear-content":
		return true
	default:
		return false
	}
}

func nestedShellCommand(name string, args []string) (string, bool) {
	switch strings.ToLower(name) {
	case "sh", "bash", "dash", "zsh", "fish":
		for i, arg := range args {
			lower := strings.ToLower(arg)
			if strings.HasPrefix(lower, "-") && strings.Contains(strings.TrimPrefix(lower, "-"), "c") && i+1 < len(args) {
				return args[i+1], true
			}
		}
	case "cmd", "cmd.exe":
		for i, arg := range args {
			if (strings.EqualFold(arg, "/c") || strings.EqualFold(arg, "/k")) && i+1 < len(args) {
				return args[i+1], true
			}
		}
	case "powershell", "powershell.exe", "pwsh", "pwsh.exe":
		for i, arg := range args {
			if (strings.EqualFold(arg, "-command") || strings.EqualFold(arg, "-c")) && i+1 < len(args) {
				return args[i+1], true
			}
		}
	}
	return "", false
}

func inlineInterpreterCode(name string, args []string) (string, bool) {
	switch strings.ToLower(name) {
	case "python", "python3", "py":
		return flagValue(args, "-c")
	case "node", "node.exe":
		if value, ok := flagValue(args, "-e"); ok {
			return value, true
		}
		return flagValue(args, "--eval")
	case "ruby", "perl":
		return flagValue(args, "-e")
	case "php":
		return flagValue(args, "-r")
	default:
		return "", false
	}
}

func flagValue(args []string, flag string) (string, bool) {
	for i, arg := range args {
		if strings.EqualFold(arg, flag) && i+1 < len(args) {
			return args[i+1], true
		}
		if strings.HasPrefix(strings.ToLower(arg), strings.ToLower(flag)+"=") {
			return arg[len(flag)+1:], true
		}
	}
	return "", false
}

func outputRedirectionTargets(command string) ([]string, error) {
	var targets []string
	var quote byte
	escaped := false
	for i := 0; i < len(command); i++ {
		ch := command[i]
		if escaped {
			escaped = false
			continue
		}
		if quote != 0 {
			if ch == '\\' && quote != '\'' {
				escaped = true
				continue
			}
			if ch == quote {
				quote = 0
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			quote = ch
			continue
		}
		if ch != '>' {
			continue
		}
		j := i + 1
		if j < len(command) && command[j] == '>' {
			j++
		}
		if j < len(command) && command[j] == '|' {
			j++
		}
		for j < len(command) && (command[j] == ' ' || command[j] == '\t') {
			j++
		}
		if j < len(command) && command[j] == '(' {
			return nil, fmt.Errorf("dynamic output redirection cannot be proven workspace-safe")
		}
		if j < len(command) && command[j] == '&' {
			k := j + 1
			for k < len(command) && command[k] >= '0' && command[k] <= '9' {
				k++
			}
			if k > j+1 {
				i = k - 1
				continue
			}
		}
		if j >= len(command) {
			return nil, fmt.Errorf("output redirection is missing a target")
		}
		start := j
		if command[j] == '\'' || command[j] == '"' {
			targetQuote := command[j]
			j++
			start = j
			targetEscaped := false
			for j < len(command) {
				if targetEscaped {
					targetEscaped = false
					j++
					continue
				}
				if command[j] == '\\' && targetQuote != '\'' {
					targetEscaped = true
					j++
					continue
				}
				if command[j] == targetQuote {
					break
				}
				j++
			}
			if j >= len(command) {
				return nil, fmt.Errorf("unterminated quoted output redirection target")
			}
			targets = append(targets, command[start:j])
			i = j
			continue
		}
		for j < len(command) && !strings.ContainsRune(" \t\r\n;&|", rune(command[j])) {
			j++
		}
		if start == j {
			return nil, fmt.Errorf("output redirection is missing a target")
		}
		targets = append(targets, command[start:j])
		i = j - 1
	}
	if quote != 0 || escaped {
		return nil, fmt.Errorf("unbalanced shell quoting")
	}
	return targets, nil
}

func looksLikePath(value string) bool {
	value = strings.TrimSpace(value)
	if value == "" {
		return false
	}
	if filepath.IsAbs(value) || strings.HasPrefix(value, "~") || strings.HasPrefix(value, `\\`) {
		return true
	}
	slash := strings.ReplaceAll(value, `\`, "/")
	return slash == ".." || strings.HasPrefix(slash, "../") || strings.Contains(slash, "/../") || strings.HasSuffix(slash, "/..") || strings.HasPrefix(slash, "./") || strings.Contains(slash, "/")
}

func isNullDevice(value string) bool {
	clean := strings.ToLower(strings.TrimSpace(value))
	return clean == "/dev/null" || clean == "nul" || clean == `\\.\nul`
}
