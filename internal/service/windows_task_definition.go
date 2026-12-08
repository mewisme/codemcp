package service

import (
	"bytes"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"io"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const windowsTaskNamespace = "http://schemas.microsoft.com/windows/2004/02/mit/task"

var windowsTaskSIDPattern = regexp.MustCompile(`^S-[0-9]+(?:-[0-9]+)+$`)

type windowsTaskNode struct {
	name     xml.Name
	attrs    []xml.Attr
	text     string
	children []*windowsTaskNode
}

func windowsTaskDefinitionMatches(exported, generated, expectedSID string) bool {
	actual, ok := parseWindowsTaskDefinition(exported)
	if !ok {
		return false
	}
	expected, ok := parseWindowsTaskDefinition(generated)
	return ok && actual.matches(expected, expectedSID, "")
}

func parseWindowsTaskDefinition(raw string) (*windowsTaskNode, bool) {
	if len(raw) == 0 || len(raw) > 256*1024 {
		return nil, false
	}
	data := []byte(raw)
	if bytes.HasPrefix(data, []byte{0xff, 0xfe}) || bytes.HasPrefix(data, []byte{0xfe, 0xff}) {
		if (len(data)-2)%2 != 0 {
			return nil, false
		}
		var order binary.ByteOrder = binary.LittleEndian
		if data[0] == 0xfe {
			order = binary.BigEndian
		}
		units := make([]uint16, (len(data)-2)/2)
		for i := range units {
			units[i] = order.Uint16(data[2+i*2:])
		}
		data = []byte(string(utf16.Decode(units)))
	}
	data = bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf})
	if !utf8.Valid(data) {
		return nil, false
	}
	decoder := xml.NewDecoder(bytes.NewReader(data))
	decoder.CharsetReader = func(label string, input io.Reader) (io.Reader, error) {
		switch strings.ToLower(label) {
		case "utf-8", "utf-16", "utf-16le", "utf-16be":
			return input, nil
		default:
			return nil, errors.New("unsupported task XML encoding")
		}
	}
	var root *windowsTaskNode
	var stack []*windowsTaskNode
	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, false
		}
		switch item := token.(type) {
		case xml.StartElement:
			if len(stack) >= 32 || item.Name.Space != windowsTaskNamespace {
				return nil, false
			}
			node := &windowsTaskNode{name: item.Name}
			for _, attr := range item.Attr {
				if attr.Name.Space == "xmlns" || attr.Name.Space == "" && attr.Name.Local == "xmlns" {
					continue
				}
				node.attrs = append(node.attrs, attr)
			}
			if len(stack) == 0 {
				if root != nil || item.Name.Local != "Task" {
					return nil, false
				}
				root = node
			} else {
				parent := stack[len(stack)-1]
				parent.children = append(parent.children, node)
			}
			stack = append(stack, node)
		case xml.CharData:
			if len(stack) == 0 {
				if strings.TrimSpace(string(item)) != "" {
					return nil, false
				}
				continue
			}
			node := stack[len(stack)-1]
			node.text += string(item)
		case xml.EndElement:
			if len(stack) == 0 || stack[len(stack)-1].name != item.Name {
				return nil, false
			}
			stack = stack[:len(stack)-1]
		case xml.Directive:
			return nil, false
		}
	}
	return root, root != nil && len(stack) == 0
}

func (actual *windowsTaskNode) matches(expected *windowsTaskNode, sid, parent string) bool {
	if actual.name != expected.name || !actual.attributesMatch(expected) {
		return false
	}
	if len(expected.children) == 0 {
		if len(actual.children) != 0 {
			return false
		}
		switch expected.name.Local {
		case "UserId", "Command", "Arguments", "WorkingDirectory":
			if strings.TrimSpace(expected.text) == "" {
				return false
			}
		}
		if expected.name.Local == "UserId" && (parent == "LogonTrigger" || parent == "Principal") {
			return strings.EqualFold(actual.text, expected.text) ||
				windowsTaskSIDPattern.MatchString(sid) && strings.EqualFold(actual.text, sid)
		}
		return actual.text == expected.text
	}
	if strings.TrimSpace(actual.text) != "" || strings.TrimSpace(expected.text) != "" {
		return false
	}
	seen := make(map[xml.Name]bool, len(actual.children))
	for _, child := range actual.children {
		if seen[child.name] {
			return false
		}
		seen[child.name] = true
		var counterpart *windowsTaskNode
		for _, candidate := range expected.children {
			if candidate.name == child.name {
				counterpart = candidate
				break
			}
		}
		if counterpart == nil {
			if !windowsTaskAllowedAddition(actual.name.Local, child) {
				return false
			}
			continue
		}
		if !child.matches(counterpart, sid, actual.name.Local) {
			return false
		}
	}
	for _, child := range expected.children {
		if seen[child.name] {
			continue
		}
		// Task Scheduler omits defaults when exporting: Enabled=true and RunLevel=LeastPrivilege.
		omittedDefault := child.name.Local == "Enabled" && child.text == "true" &&
			(actual.name.Local == "Settings" || actual.name.Local == "LogonTrigger") ||
			child.name.Local == "RunLevel" && child.text == "LeastPrivilege" && actual.name.Local == "Principal"
		if !omittedDefault {
			return false
		}
	}
	return true
}

func (actual *windowsTaskNode) attributesMatch(expected *windowsTaskNode) bool {
	if actual.name.Local == "Task" {
		if len(actual.attrs) != 1 || actual.attrs[0].Name != (xml.Name{Local: "version"}) {
			return false
		}
		version := actual.attrs[0].Value
		if !strings.HasPrefix(version, "1.") {
			return false
		}
		minor, err := strconv.Atoi(version[2:])
		return err == nil && minor >= 2
	}
	if len(actual.attrs) != len(expected.attrs) {
		return false
	}
	for _, attr := range expected.attrs {
		found := false
		for _, candidate := range actual.attrs {
			if candidate.Name == attr.Name && candidate.Value == attr.Value {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

func windowsTaskAllowedAddition(parent string, child *windowsTaskNode) bool {
	if child.name.Space != windowsTaskNamespace || len(child.attrs) != 0 {
		return false
	}
	if parent == "RegistrationInfo" {
		if len(child.children) != 0 {
			return false
		}
		switch child.name.Local {
		case "Date", "Author", "URI", "Source", "Version", "Documentation":
			return true
		}
	}
	if parent == "LogonTrigger" {
		return child.name.Local == "Delay" && len(child.children) == 0 && child.text == "PT0M"
	}
	if parent != "Settings" {
		return false
	}
	if child.name.Local == "IdleSettings" {
		defaults := map[string]string{
			"StopOnIdleEnd": "true",
			"RestartOnIdle": "false",
			"Duration":      "PT10M",
			"WaitTimeout":   "PT1H",
		}
		seen := map[string]bool{}
		for _, setting := range child.children {
			value, ok := defaults[setting.name.Local]
			if !ok || seen[setting.name.Local] || setting.name.Space != windowsTaskNamespace ||
				len(setting.attrs) != 0 || len(setting.children) != 0 || setting.text != value {
				return false
			}
			seen[setting.name.Local] = true
		}
		return strings.TrimSpace(child.text) == ""
	}
	if len(child.children) != 0 {
		return false
	}
	defaults := map[string]string{
		"AllowHardTerminate":              "true",
		"RunOnlyIfNetworkAvailable":       "false",
		"AllowStartOnDemand":              "true",
		"RunOnlyIfIdle":                   "false",
		"WakeToRun":                       "false",
		"Priority":                        "7",
		"DeleteExpiredTaskAfter":          "PT0S",
		"Volatile":                        "false",
		"DisallowStartOnRemoteAppSession": "false",
		"UseUnifiedSchedulingEngine":      "true",
	}
	value, ok := defaults[child.name.Local]
	return ok && child.text == value
}
