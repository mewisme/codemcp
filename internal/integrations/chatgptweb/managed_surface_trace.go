package chatgptweb

import (
	"context"
	"fmt"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

type ManagedSurfaceCheck struct {
	Name   string `json:"name"`
	Passed bool   `json:"passed"`
}

type ManagedSurfaceTrace struct {
	Surface ConnectorSurfaceTrace `json:"surface"`
	Checks  []ManagedSurfaceCheck `json:"checks,omitempty"`
	Passed  bool                  `json:"passed"`
}

func TraceManagedSurface(ctx context.Context, tab browser.BrowserTab, connectors []string, suite string) (ManagedSurfaceTrace, error) {
	if tab == nil {
		return ManagedSurfaceTrace{}, fmt.Errorf("managed WebView trace requires an existing leased tab")
	}
	trace, err := (&Driver{tab: tab}).TraceConnectorSurface(ctx, connectors)
	if err != nil {
		return ManagedSurfaceTrace{}, err
	}
	result := ManagedSurfaceTrace{Surface: trace, Passed: true}
	if suite == "" || suite == "inspect" {
		return result, nil
	}
	check := func(name string, passed bool) {
		result.Checks = append(result.Checks, ManagedSurfaceCheck{Name: name, Passed: passed})
		if !passed {
			result.Passed = false
		}
	}
	check("unique_composer", trace.ComposerCount == 1)
	check("temporary_chat", trace.TemporaryChat)
	check("no_generation", !trace.Generating)
	check("no_dialog", trace.DialogCount == 0)
	switch suite {
	case "composer":
		check("empty_composer", trace.ComposerEmpty)
	case "effort":
		check("unique_model_trigger", trace.ModelTriggerCount == 1)
		check("unique_open_picker", trace.ModelTriggerExpanded == 1 && trace.ModelPopoverCount == 1)
		check("selectable_effort", trace.VisibleSliderCount == 1 || trace.EffortOptionCount >= 2)
	case "connector":
		check("at_mention_trigger", trace.AtTrigger)
		check("single_mention_menu", trace.MentionMenuCount == 1)
		check("unique_matching_plugin", trace.MatchingPluginCount == 1)
	case "plus":
		check("unique_plus_button", trace.PlusButtonCount == 1)
	default:
		return ManagedSurfaceTrace{}, fmt.Errorf("unsupported managed WebView test suite %q", suite)
	}
	return result, nil
}
