package instructioncontext

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
)

const instructionManifestVersion = 1

func instructionRevision(content string) string {
	sum := sha256.Sum256([]byte(content))
	return "sha256:" + hex.EncodeToString(sum[:])
}

func validInstructionRevision(revision string) bool {
	if len(revision) != len("sha256:")+sha256.Size*2 || !strings.HasPrefix(revision, "sha256:") {
		return false
	}
	_, err := hex.DecodeString(strings.TrimPrefix(revision, "sha256:"))
	return err == nil
}

func selectedInstructionBlocks(value InstructionContext) []instructionBlock {
	blocks := instructionBlocksForBudget(value)
	if len(value.InstructionBudget) == 0 {
		return blocks
	}
	included := make(map[string]bool, len(value.InstructionBudget))
	for _, entry := range value.InstructionBudget {
		included[entry.Title] = entry.Included
	}
	return canonicalInstructionBlockSubset(blocks, included)
}

func ApplyResponseMode(value *InstructionContext, mode ResponseMode, knownRevisions map[string]string) error {
	if value == nil {
		return nil
	}
	if value.Manifest != nil || value.ResponseMode != "" {
		return errors.New("instruction response already optimized")
	}
	switch mode {
	case "", ResponseFull:
		return nil
	case ResponseManifest, ResponseDelta, ResponseLazyRules:
	default:
		return fmt.Errorf("unsupported instruction response mode %q", mode)
	}
	if mode == ResponseDelta {
		for title, revision := range knownRevisions {
			if strings.TrimSpace(title) == "" || !validInstructionRevision(revision) {
				return fmt.Errorf("invalid known revision for instruction block %q", title)
			}
		}
	}
	blocks := selectedInstructionBlocks(*value)
	formatted, size := renderInstructionBlocks(blocks)
	if formatted != value.InstructionsText || size != value.InstructionBytes {
		return errors.New("formatted instruction blocks differ from canonical instructions")
	}
	if mode == ResponseLazyRules {
		return applyLazyRulesResponse(value, blocks, formatted, size)
	}
	manifest := &InstructionManifest{
		Version: instructionManifestVersion, Bytes: size,
		Revision:      instructionRevision(formatted),
		Blocks:        make([]InstructionBlockRevision, 0, len(blocks)),
		RuleRevisions: make([]string, len(value.Rules)),
	}
	for _, block := range blocks {
		content := formatBlock(block.title, block.content)
		entry := InstructionBlockRevision{Title: block.title, Revision: instructionRevision(content), Bytes: len(content)}
		switch {
		case mode == ResponseDelta && knownRevisions[block.title] == entry.Revision:
			entry.Unchanged = true
		case mode == ResponseManifest && block.title != "Always-on rules":
			entry.Structured = true
		default:
			entry.Content = content
		}
		manifest.Blocks = append(manifest.Blocks, entry)
	}
	ruleBlock := ""
	for _, block := range blocks {
		if block.title == "Always-on rules" {
			ruleBlock = formatBlock(block.title, block.content)
			break
		}
	}
	cursor := len("## Always-on rules\n")
	for index, rule := range value.Rules {
		manifest.RuleRevisions[index] = instructionRevision(rule.Content)
		content := strings.TrimSpace(rule.Content)
		if content == "" || rule.Content != content || ruleBlock == "" {
			if rule.Content != "" {
				manifest.RuleContents = append(manifest.RuleContents, InstructionRuleContent{Index: index, Content: rule.Content})
			}
			continue
		}
		heading := "### " + displayValue(rule.Path)
		if source := strings.TrimSpace(rule.Source); source != "" {
			heading += " [" + source + "]"
		}
		match := heading + "\n" + content
		offset := strings.Index(ruleBlock[cursor:], match)
		if offset < 0 {
			return errors.New("cannot locate canonical rule content in instruction block")
		}
		bodyOffset := cursor + offset + len(heading) + 1
		cursor = bodyOffset + len(content)
		manifest.RuleSpans = append(manifest.RuleSpans, InstructionRuleSpan{Index: index, Offset: bodyOffset, Bytes: len(content)})
	}
	value.Rules = slices.Clone(value.Rules)
	for index := range value.Rules {
		value.Rules[index].Content = ""
	}
	value.InstructionsText = ""
	value.ResponseMode = mode
	value.Manifest = manifest
	return nil
}

func applyLazyRulesResponse(value *InstructionContext, blocks []instructionBlock, formatted string, size int) error {
	rawRules, err := json.Marshal(value.Rules)
	if err != nil {
		return err
	}
	manifest := &InstructionManifest{
		Version: instructionManifestVersion, Revision: instructionRevision(formatted), Bytes: size,
		Blocks:        make([]InstructionBlockRevision, 0, len(blocks)),
		RulesRevision: instructionRevision(string(rawRules)),
		RuleMetadata:  make([]InstructionRuleMetadata, 0, len(value.Rules)),
	}
	for index, rule := range value.Rules {
		manifest.RuleMetadata = append(manifest.RuleMetadata, InstructionRuleMetadata{
			Index: index, Path: rule.Path, Source: rule.Source, Patterns: slices.Clone(rule.Patterns),
			AlwaysApply: rule.AlwaysApply, Required: true, Revision: instructionRevision(rule.Content), Bytes: len(rule.Content),
		})
	}
	compact := slices.Clone(blocks)
	ruleBlockPresent := false
	for index, block := range blocks {
		content := formatBlock(block.title, block.content)
		manifest.Blocks = append(manifest.Blocks, InstructionBlockRevision{
			Title: block.title, Revision: instructionRevision(content), Bytes: len(content),
			Structured: block.title != "Always-on rules",
		})
		if block.title == "Always-on rules" {
			compact[index].content = LazyRulesReminder
			ruleBlockPresent = true
		}
		if block.title == "Quick pointers" {
			compact[index].content = strings.ReplaceAll(compact[index].content, omittedRulesPointer, "")
		}
	}
	if !ruleBlockPresent {
		for index := range compact {
			if compact[index].title == "Quick pointers" {
				compact[index].content += "\n- " + LazyRulesReminder
				break
			}
		}
	}
	value.Rules = slices.Clone(value.Rules)
	for index := range value.Rules {
		value.Rules[index].Content = ""
	}
	value.InstructionsText, value.InstructionBytes = renderInstructionBlocks(compact)
	value.InstructionTruncated = value.InstructionTruncated || len(value.Rules) > 0
	for index := range value.InstructionBudget {
		if value.InstructionBudget[index].Title == "Always-on rules" {
			value.InstructionBudget[index].RenderedBytes = 0
			value.InstructionBudget[index].Included = false
			value.InstructionBudget[index].Truncated = true
		}
	}
	value.ResponseMode = ResponseLazyRules
	value.Manifest = manifest
	return nil
}

func ReconstructInstructions(manifest InstructionManifest, cachedBlocks map[string]string, structured ...InstructionContext) (string, error) {
	if manifest.RulesRevision != "" {
		return "", errors.New("lazy rules manifest requires retrieving the original rules via load_rules")
	}
	if manifest.Version != instructionManifestVersion {
		return "", errors.New("unsupported instruction manifest version")
	}
	var expected []instructionBlock
	if len(structured) > 0 {
		expected = selectedInstructionBlocks(structured[0])
		if len(expected) != len(manifest.Blocks) {
			return "", errors.New("instruction manifest block selection mismatch")
		}
	}
	blocks := make([]string, 0, len(manifest.Blocks))
	seen := map[string]bool{}
	for index, block := range manifest.Blocks {
		if block.Title == "" || seen[block.Title] || block.Bytes < 0 || !validInstructionRevision(block.Revision) {
			return "", errors.New("invalid or duplicate instruction manifest block")
		}
		seen[block.Title] = true
		if block.Unchanged && block.Structured {
			return "", errors.New("instruction block has conflicting reconstruction sources")
		}
		content := block.Content
		switch {
		case block.Unchanged:
			if content != "" {
				return "", errors.New("unchanged instruction block includes content")
			}
			var ok bool
			content, ok = cachedBlocks[block.Title]
			if !ok {
				return "", fmt.Errorf("cached instruction block %q is missing", block.Title)
			}
		case block.Structured:
			if content != "" || len(structured) == 0 {
				return "", fmt.Errorf("structured instruction block %q requires structured context", block.Title)
			}
			content = formatBlock(expected[index].title, expected[index].content)
		}
		if len(expected) > 0 && block.Title != expected[index].title {
			return "", fmt.Errorf("instruction manifest block %q out of canonical order", block.Title)
		}
		if len(content) != block.Bytes || instructionRevision(content) != block.Revision || !strings.HasPrefix(content, "## "+block.Title+"\n") {
			return "", fmt.Errorf("instruction manifest block %q is missing or corrupt", block.Title)
		}
		if len(expected) > 0 && content != formatBlock(expected[index].title, expected[index].content) {
			return "", fmt.Errorf("instruction manifest block %q differs from structured context", block.Title)
		}
		blocks = append(blocks, content)
	}
	result := "# CodeMCP project context\n\n" + strings.Join(blocks, "\n\n")
	if len(result) != manifest.Bytes || instructionRevision(result) != manifest.Revision {
		return "", errors.New("instruction manifest revision mismatch")
	}
	return result, nil
}

func RestoreResponse(value *InstructionContext, cachedBlocks map[string]string) error {
	if value == nil || value.Manifest == nil {
		return errors.New("instruction manifest is required")
	}
	if value.ResponseMode == ResponseLazyRules {
		return errors.New("lazy rules require load_rules and ack_rules; rule bodies are not in the response")
	}
	if value.ResponseMode != ResponseManifest && value.ResponseMode != ResponseDelta {
		return errors.New("invalid optimized instruction response mode")
	}
	manifest := *value.Manifest
	if len(manifest.RuleRevisions) != len(value.Rules) {
		return errors.New("instruction rule revisions are missing")
	}
	restored := *value
	restored.Rules = slices.Clone(value.Rules)
	ruleBlock := ""
	for _, block := range manifest.Blocks {
		if block.Title != "Always-on rules" {
			continue
		}
		ruleBlock = block.Content
		if block.Unchanged {
			var ok bool
			ruleBlock, ok = cachedBlocks[block.Title]
			if !ok {
				return errors.New("cached always-on rules block is missing")
			}
		}
		if block.Structured || len(ruleBlock) != block.Bytes || instructionRevision(ruleBlock) != block.Revision {
			return errors.New("always-on rules block is missing or corrupt")
		}
	}
	filled := make([]bool, len(value.Rules))
	for _, span := range manifest.RuleSpans {
		if span.Index < 0 || span.Index >= len(value.Rules) || filled[span.Index] ||
			span.Offset < 0 || span.Bytes <= 0 || span.Offset > len(ruleBlock) || span.Bytes > len(ruleBlock)-span.Offset {
			return errors.New("invalid instruction rule content span")
		}
		filled[span.Index] = true
		restored.Rules[span.Index].Content = ruleBlock[span.Offset : span.Offset+span.Bytes]
	}
	for _, entry := range manifest.RuleContents {
		if entry.Index < 0 || entry.Index >= len(value.Rules) || filled[entry.Index] || entry.Content == "" {
			return errors.New("invalid or duplicate instruction rule content")
		}
		filled[entry.Index] = true
		restored.Rules[entry.Index].Content = entry.Content
	}
	for index, rule := range restored.Rules {
		if value.Rules[index].Content != "" || instructionRevision(rule.Content) != manifest.RuleRevisions[index] {
			return errors.New("instruction rule content is missing or corrupt")
		}
	}
	full, err := ReconstructInstructions(manifest, cachedBlocks, restored)
	if err != nil {
		return err
	}
	value.Rules = restored.Rules
	value.InstructionsText = full
	value.ResponseMode = ""
	value.Manifest = nil
	return nil
}
