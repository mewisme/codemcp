//go:build !linux

package provision

func operatorHostPlatform() OperatorPlatform { return "" }

func inspectOperatorPathAliases([]string, []string, ...string) error { return ErrUnsupported }
