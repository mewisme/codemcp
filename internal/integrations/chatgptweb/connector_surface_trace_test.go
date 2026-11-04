package chatgptweb

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type connectorTraceTab struct {
	*driverFakeTab
	evaluations int
	expression  string
}

func (tab *connectorTraceTab) Evaluate(ctx context.Context, expression string, result any) error {
	if !strings.Contains(expression, "/*codemcp:connector-surface-trace*/") {
		return tab.driverFakeTab.Evaluate(ctx, expression, result)
	}
	tab.evaluations++
	tab.expression = expression
	*result.(*ConnectorSurfaceTrace) = ConnectorSurfaceTrace{
		ComposerCount: 1, ComposerFocused: true, MentionMenuCount: 1, PluginItemCount: 2,
	}
	return nil
}

func TestConnectorFailureReportsSameSubagentSurfaceTrace(t *testing.T) {
	base := readyComposerTurnTab()
	base.attachConnectorCount = 1
	base.attachErr = errors.New("fixture composer insertion rejected")
	tab := &connectorTraceTab{driverFakeTab: base}
	driver, err := NewDriver(tab, DriverOptions{
		AuthProbe: driverAuthProbeReady{}, SurfaceTimeout: 20 * time.Millisecond,
		ControlTimeout: 30 * time.Millisecond, SubmitTimeout: 20 * time.Millisecond,
		TurnTimeout: 250 * time.Millisecond, CompletionProofTimeout: 5 * time.Millisecond,
		StableFinalFor: 2 * time.Millisecond, PollInterval: time.Millisecond,
		CloseTimeout: 20 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = driver.Start(context.Background(), TurnRequest{
		Prompt: "safe fixture", WorkspaceID: "ws_test", ConnectorName: "Fixture Connector", RequireConnector: true,
	})
	if err == nil || !strings.Contains(err.Error(), "active subagent surface trace:") || tab.evaluations != 1 ||
		len(tab.navigations) != 1 || tab.sendCalls != 0 {
		t.Fatalf("connector failure lost same-surface diagnostics or sent prompt: err=%v trace_calls=%d navigations=%d sends=%d", err, tab.evaluations, len(tab.navigations), tab.sendCalls)
	}
}

func TestConnectorTraceUsesExistingAgentTabWithoutNavigation(t *testing.T) {
	tab := &connectorTraceTab{driverFakeTab: newDriverFakeTab()}
	driver := &Driver{tab: tab}
	snapshot, err := driver.TraceConnectorSurface(context.Background(), []string{"Example Connector"})
	if err != nil {
		t.Fatal(err)
	}
	if tab.evaluations != 1 || len(tab.navigations) != 0 || tab.closed ||
		!strings.Contains(tab.expression, jsString("Example Connector")) {
		t.Fatal("trace must evaluate exactly once inside the existing leased surface")
	}
	if snapshot.ComposerCount != 1 || !snapshot.ComposerFocused || snapshot.PluginItemCount != 2 {
		t.Fatalf("incorrect sanitized trace: %+v", snapshot)
	}
	if strings.Contains(snapshot.Summary(), "Example Connector") {
		t.Fatal("trace leaked the configured connector name")
	}
	if _, err := (*Driver)(nil).TraceConnectorSurface(context.Background(), []string{"Example Connector"}); err == nil {
		t.Fatal("trace must not silently open a different browser or profile")
	}
}

func TestConnectorTraceReadsOnlyBoundedDOMMetadata(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js unavailable")
	}
	jsdom, err := filepath.Abs("../../../desktop/node_modules/jsdom")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(jsdom); err != nil {
		t.Skip("Desktop jsdom unavailable")
	}
	const connector = "Company Connector"
	tab := &connectorTraceTab{driverFakeTab: newDriverFakeTab()}
	if _, err := (&Driver{tab: tab}).TraceConnectorSurface(context.Background(), []string{connector}); err != nil {
		t.Fatal(err)
	}
	const runner = `
const {JSDOM}=require(process.argv[1]),script=process.argv[2],name=process.argv[3],scenario=process.argv[4];
const dom=new JSDOM('<form><div data-testid="prompt-textarea" contenteditable="true" tabindex="0">sensitive prompt</div></form>',{url:scenario==='wrong-origin'?'https://example.com/':'https://chatgpt.com/',runScripts:'outside-only'});
const w=dom.window,d=w.document,c=d.querySelector('[data-testid="prompt-textarea"]');
w.HTMLElement.prototype.getBoundingClientRect=function(){return{width:200,height:40,left:0,top:0}};
const menu=d.createElement('div');menu.setAttribute('data-mention-list-scroll-area','true');
const section=d.createElement('div');section.setAttribute('data-mention-section-id','plugins');menu.append(section);
const items=d.createElement('div');items.setAttribute('data-mention-section-items','true');section.append(items);
const item=d.createElement('button');const row=d.createElement('div');row.setAttribute('data-menu-row-content','true');
const label=d.createElement('span');label.textContent=name;row.append(label);item.append(row);items.append(item);d.body.append(menu);
const mention=d.createElement('span');mention.setAttribute('data-id','plugin:fixture');mention.setAttribute('data-keyword',name);mention.textContent='@'+name;c.prepend(mention);
const plus=d.createElement('button');plus.setAttribute('data-testid','composer-plus-btn');c.closest('form').append(plus);
const model=d.createElement('button');model.textContent='Model';model.setAttribute('aria-haspopup','menu');model.setAttribute('aria-expanded','true');c.closest('form').append(model);
const picker=d.createElement('div');picker.setAttribute('role','menu');
const option=d.createElement('div');option.setAttribute('role','menuitemradio');picker.append(option);
const toggle=d.createElement('div');toggle.setAttribute('role','menuitem');toggle.setAttribute('data-model-picker-view-toggle','true');picker.append(toggle);
const slider=d.createElement('div');slider.setAttribute('role','slider');slider.setAttribute('aria-valuenow','2');slider.setAttribute('aria-valuemin','0');slider.setAttribute('aria-valuemax','4');picker.append(slider);
d.body.append(picker);
const original=d.body.innerHTML;
let value=null,error='';
try{value=w.eval(script)}catch(e){error=e.message}
process.stdout.write(JSON.stringify({value,error,unchanged:d.body.innerHTML===original,hasSensitive:JSON.stringify(value).includes('sensitive prompt')}));
dom.window.close();`
	for _, scenario := range []string{"normal", "wrong-origin"} {
		t.Run(scenario, func(t *testing.T) {
			cmd := exec.Command(node, "-e", runner, jsdom, tab.expression, connector, scenario)
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("trace JavaScript runner: %v: %s", err, output)
			}
			var report struct {
				Value        ConnectorSurfaceTrace `json:"value"`
				Error        string                `json:"error"`
				Unchanged    bool                  `json:"unchanged"`
				HasSensitive bool                  `json:"hasSensitive"`
			}
			if err := json.Unmarshal(output, &report); err != nil {
				t.Fatalf("decode trace: %v: %s", err, output)
			}
			if !report.Unchanged || report.HasSensitive {
				t.Fatalf("trace mutated or disclosed page content: %+v", report)
			}
			if scenario == "wrong-origin" {
				if report.Error == "" {
					t.Fatal("trace allowed an unrelated origin")
				}
				return
			}
			if report.Error != "" || report.Value.ComposerCount != 1 || report.Value.MentionMenuCount != 1 ||
				report.Value.PluginSectionCount != 1 || report.Value.PluginItemCount != 1 ||
				report.Value.MatchingPluginCount != 1 || report.Value.StructuredMentions != 1 ||
				report.Value.PlusButtonCount != 1 || report.Value.ModelTriggerCount != 1 ||
				report.Value.ModelTriggerExpanded != 1 || report.Value.ModelPopoverCount != 1 ||
				report.Value.VisibleSliderCount != 1 || report.Value.EffortOptionCount != 1 ||
				report.Value.PickerMenuItemCount != 1 || report.Value.PickerViewToggles != 1 {
				t.Fatalf("incorrect read-only ChatGPT trace: %+v", report)
			}
		})
	}
}
