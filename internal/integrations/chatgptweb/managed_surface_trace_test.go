package chatgptweb

import (
	"context"
	"strings"
	"testing"
)

type managedTraceFixtureTab struct {
	*connectorTraceTab
	fixture ConnectorSurfaceTrace
}

func (tab *managedTraceFixtureTab) Evaluate(ctx context.Context, expression string, result any) error {
	if strings.Contains(expression, "/*codemcp:connector-surface-trace*/") {
		tab.evaluations++
		*result.(*ConnectorSurfaceTrace) = tab.fixture
		return nil
	}
	return tab.connectorTraceTab.Evaluate(ctx, expression, result)
}

func TestManagedSurfaceTraceAndSuitesNeverChangeLeasedBrowser(t *testing.T) {
	tab := &managedTraceFixtureTab{
		connectorTraceTab: &connectorTraceTab{driverFakeTab: newDriverFakeTab()},
		fixture: ConnectorSurfaceTrace{
			TemporaryChat: true, ComposerCount: 1, ComposerEmpty: true,
			ModelTriggerCount: 1, PlusButtonCount: 1,
		},
	}
	for _, tc := range []struct {
		suite string
		pass  bool
	}{
		{"inspect", true}, {"composer", true}, {"plus", true},
		{"effort", false}, {"connector", false},
	} {
		t.Run(tc.suite, func(t *testing.T) {
			got, err := TraceManagedSurface(context.Background(), tab, []string{"Private Connector"}, tc.suite)
			if err != nil || got.Passed != tc.pass || (tc.suite == "inspect" && len(got.Checks) != 0) ||
				(tc.suite != "inspect" && len(got.Checks) == 0) {
				t.Fatalf("suite=%s result=%+v err=%v", tc.suite, got, err)
			}
		})
	}
	if tab.evaluations != 5 || len(tab.navigations) != 0 || tab.attachCalls != 0 ||
		tab.sendCalls != 0 || len(tab.keyboardKeys) != 0 || tab.closed {
		t.Fatalf("managed trace modified leased surface: evaluations=%d navigations=%d attaches=%d sends=%d keys=%v closed=%t",
			tab.evaluations, len(tab.navigations), tab.attachCalls, tab.sendCalls, tab.keyboardKeys, tab.closed)
	}
	if _, err := TraceManagedSurface(context.Background(), nil, nil, "inspect"); err == nil {
		t.Fatal("nil leased surface must not trigger browser startup")
	}
	if _, err := TraceManagedSurface(context.Background(), tab, nil, "unknown"); err == nil {
		t.Fatal("unknown suite accepted")
	}
}
