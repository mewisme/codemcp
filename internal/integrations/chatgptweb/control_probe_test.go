package chatgptweb

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

type controlProbeTab struct {
	*driverFakeTab
	expression string
}

func (tab *controlProbeTab) Evaluate(_ context.Context, expression string, result any) error {
	tab.expression = expression
	if value, ok := result.(*controlCapabilities); ok && strings.HasPrefix(expression, "/*codemcp:control-probe*/") {
		*value = controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1}
		return nil
	}
	return fmt.Errorf("unexpected control probe expression or result")
}

func TestControlProbeUsesSharedBrowserEvaluateContract(t *testing.T) {
	tab := &controlProbeTab{driverFakeTab: newDriverFakeTab()}
	result, err := inspectControlCapabilities(context.Background(), tab)
	if err != nil || result.Origin != "https://chatgpt.com" || result.ComposerCount != 1 {
		t.Fatalf("BrowserTab.Evaluate contract failed: %+v, %v", result, err)
	}
	if tab.expression != controlProbeExpression() {
		t.Fatal("probe expression changed between evaluation paths")
	}
}

func TestControlProbeIsReadOnlyAndTransportBounded(t *testing.T) {
	expression := controlProbeExpression()
	if len(expression) >= 32*1024 {
		t.Fatalf("Desktop Evaluate expression is too large: %d bytes", len(expression))
	}
	for _, selector := range []string{
		"Select ChatGPT model", "data-model-picker-view-toggle",
		"menuitemradio", "aria-valuenow", "aria-pressed",
		"Not in history", "No model training", "Memory off",
	} {
		if !strings.Contains(expression, selector) {
			t.Errorf("control probe does not recognize %q", selector)
		}
	}
	for _, forbidden := range []string{
		".click(", ".focus(", "execCommand(", "fetch(", "innerHTML", "outerHTML",
		"localStorage", "sessionStorage", "document.cookie", "backend-api/",
	} {
		if strings.Contains(expression, forbidden) {
			t.Errorf("control probe performs or exposes unexpected action %q", forbidden)
		}
	}
	if got, err := configureControls(context.Background(), newDriverFakeTab(), ""); err != nil || !got.ModelVerified {
		t.Fatalf("unchanged implicit model behavior: %+v, %v", got, err)
	}
}

func TestControlProbeDOMFixtures(t *testing.T) {
	// Native WebView2 and CDP both evaluate this one DOM expression. The optional
	// jsdom fixtures exercise the actual JavaScript when Desktop dependencies exist.
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is not installed")
	}
	modulePath, err := filepath.Abs("../../../desktop/node_modules/jsdom")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(modulePath); err != nil {
		t.Skip("Desktop jsdom dependency is not installed")
	}
	const composer = `<form><div data-testid="prompt-textarea" contenteditable="true"></div></form>`
	const runner = `
const {JSDOM}=require(process.argv[1]);
const dom=new JSDOM(process.argv[3],{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window;
w.HTMLElement.prototype.getBoundingClientRect=function(){return {width:120,height:24};};
w.HTMLElement.prototype.click=function(){throw new Error('probe must not click');};
w.fetch=()=>{throw new Error('probe must not use network');};
try { process.stdout.write(JSON.stringify(w.eval(process.argv[2]))); }
finally { w.close(); }
`
	cases := []struct {
		name               string
		html               string
		composers          int
		models             int
		menus              int
		rows               int
		nested             bool
		think              int
		thinkPressed       bool
		sliders            int
		onboarding         bool
		firstModelDisabled bool
	}{
		{
			name:      "legacy model picker",
			html:      `<form><button data-testid="model-switcher-dropdown-button" aria-haspopup="menu">GPT-5</button><div id="prompt-textarea" contenteditable="true"></div></form><div role="menu"><div role="menuitemradio" aria-checked="true">GPT-5</div></div>`,
			composers: 1, models: 1, menus: 1, rows: 1,
		},
		{
			name:      "composer intelligence effort trigger",
			html:      `<form><div id="prompt-textarea" contenteditable="true"></div><button data-testid="composer-intelligence-picker-trigger" aria-haspopup="menu">Instant</button></form>`,
			composers: 1, models: 1,
		},
		{
			name:      "composer effort popup wins over separate model header",
			html:      `<header><button aria-label="Select ChatGPT model">Personalized</button></header><form><div id="prompt-textarea" contenteditable="true"></div><button aria-haspopup="menu" aria-expanded="false">Instant</button><button aria-label="Attach"><svg></svg></button></form>`,
			composers: 1, models: 1,
		},
		{
			name:      "reasoning navigation selector takes priority over unrelated composer menus",
			html:      `<header><button aria-label="Select ChatGPT model">Personalized</button></header><form><div id="prompt-textarea" contenteditable="true"></div><button aria-haspopup="menu" data-composer-navigation-target="reasoning" data-selected-reasoning-effort="max">6 Medium</button><button aria-haspopup="menu">Add files</button></form>`,
			composers: 1, models: 1,
		},
		{
			name:      "current nested picker slider disabled row and onboarding",
			html:      `<button aria-label="Select ChatGPT model">GPT-6</button>` + composer + `<div role="menu"><div data-model-picker-view="simple"><button data-model-picker-view-toggle="true" aria-label="Select model">Select model</button><div role="menuitemradio" aria-disabled="true">Locked</div><div role="menuitemradio" aria-checked="true">GPT-6</div><div role="slider" aria-valuemin="0" aria-valuemax="2" aria-valuenow="1" aria-valuetext="Medium"></div></div></div><div role="dialog">Not in history. No model training. Memory off.<button>Continue</button></div>`,
			composers: 1, models: 1, menus: 1, rows: 2, nested: true, sliders: 1, onboarding: true, firstModelDisabled: true,
		},
		{
			name:      "free Think control without picker",
			html:      `<form><div data-testid="prompt-textarea"></div><button aria-label="Think" aria-pressed="true">Think</button></form>`,
			composers: 1, think: 1, thinkPressed: true,
		},
		{
			name:      "free Think disabled state without model picker",
			html:      `<form><div data-testid="prompt-textarea"></div><button data-testid="think-button" aria-pressed="false">Think</button></form>`,
			composers: 1, think: 1, thinkPressed: false,
		},
		{
			name:      "unknown interface fails closed",
			html:      composer + `<main><button>Think about this</button><p>GPT-6</p></main>`,
			composers: 1,
		},
		{
			name:      "ambiguous model controls",
			html:      `<form><div id="prompt-textarea"></div><button aria-label="Select ChatGPT model">A</button><button aria-label="Select ChatGPT model">B</button></form>`,
			composers: 1, models: 2,
		},
		{
			name:      "ambiguous composer never probes controls",
			html:      composer + composer + `<button aria-label="Select ChatGPT model">A</button>`,
			composers: 2,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			command := exec.Command(node, "-e", runner, modulePath, controlProbeExpression(), tc.html)
			result, err := command.CombinedOutput()
			if err != nil {
				t.Fatalf("DOM fixture evaluation failed: %v: %s", err, result)
			}
			var capabilities controlCapabilities
			if err := json.Unmarshal(result, &capabilities); err != nil {
				t.Fatalf("invalid probe response: %v: %s", err, result)
			}
			if capabilities.Origin != "https://chatgpt.com" ||
				capabilities.ComposerCount != tc.composers ||
				capabilities.ModelControlCount != tc.models ||
				capabilities.ModelMenuCount != tc.menus ||
				len(capabilities.ModelRows) != tc.rows ||
				capabilities.NestedModelPicker != tc.nested ||
				capabilities.ThinkControlCount != tc.think ||
				capabilities.SliderCount != tc.sliders ||
				capabilities.OnboardingVisible != tc.onboarding {
				t.Fatalf("unexpected DOM capabilities: %+v", capabilities)
			}
			if tc.firstModelDisabled && !capabilities.ModelRows[0].Disabled {
				t.Fatalf("disabled model row not detected: %+v", capabilities.ModelRows)
			}
			if tc.think == 1 && (capabilities.ThinkPressed == nil || *capabilities.ThinkPressed != tc.thinkPressed) {
				t.Fatalf("Think state not detected: %+v", capabilities)
			}
			if tc.sliders == 1 && (capabilities.SliderValue != "1" || capabilities.SliderDescription != "Medium") {
				t.Fatalf("slider ARIA state not detected: %+v", capabilities)
			}
		})
	}
}

func TestExplicitModelSelectionDOMFixtures(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is not installed")
	}
	modulePath, err := filepath.Abs("../../../desktop/node_modules/jsdom")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(modulePath); err != nil {
		t.Skip("Desktop jsdom dependency is not installed")
	}
	const runner = `
const {JSDOM}=require(process.argv[1]);
const dom=new JSDOM(process.argv[3],{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window;
w.HTMLElement.prototype.getBoundingClientRect=function(){return {width:120,height:24};};
w.HTMLElement.prototype.click=function(){
  const control=this.getAttribute('aria-label')==='Select ChatGPT model'||this.hasAttribute('data-testid');
  if(control){const menu=w.document.querySelector('[role="menu"]');menu.hidden=!menu.hidden;this.setAttribute('aria-expanded',String(!menu.hidden));return;}
  if(this.hasAttribute('data-model-picker-view-toggle')){w.document.querySelector('[data-model-rows]').hidden=false;return;}
  if(this.getAttribute('role')==='menuitemradio'){
    this.setAttribute('aria-checked','true');
    w.document.querySelector('[role="menu"]').hidden=true;
    w.document.querySelector('[aria-label="Select ChatGPT model"],[data-testid="model-switcher-dropdown-button"]').setAttribute('aria-expanded','false');
  }
};
(async()=>{try {const result=await w.eval(process.argv[2]);process.stdout.write(JSON.stringify({result}));}
catch(e){process.stdout.write(JSON.stringify({error:e.message}));}finally{w.close();}})();
`
	cases := []struct {
		name    string
		html    string
		model   string
		wantErr bool
	}{
		{
			name:  "legacy checked model",
			html:  `<form><div id="prompt-textarea"></div><button data-testid="model-switcher-dropdown-button" aria-haspopup="menu">GPT-5</button></form><div role="menu" hidden><div role="menuitemradio" aria-checked="true">GPT-5</div></div>`,
			model: "GPT-5",
		},
		{
			name:  "current nested model picker",
			html:  `<button aria-label="Select ChatGPT model" aria-expanded="false">Instant</button><form><div id="prompt-textarea"></div></form><div role="menu" hidden><button data-model-picker-view-toggle="true">Select model</button><div data-model-rows hidden><h3>Latest</h3><div role="menuitemradio" aria-checked="false">GPT-6</div></div></div>`,
			model: "GPT-6",
		},
		{
			name:  "disabled explicit model fails strictly",
			html:  `<button aria-label="Select ChatGPT model" aria-expanded="false">Instant</button><form><div id="prompt-textarea"></div></form><div role="menu" hidden><div role="menuitemradio" aria-disabled="true">GPT-6</div></div>`,
			model: "GPT-6", wantErr: true,
		},
		{
			name:  "ambiguous model controls fail strictly",
			html:  `<form><div id="prompt-textarea"></div><button aria-label="Select ChatGPT model">A</button><button aria-label="Select ChatGPT model">B</button></form>`,
			model: "GPT-6", wantErr: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			command := exec.Command(node, "-e", runner, modulePath, configureControlsExpression(tc.model), tc.html)
			result, err := command.CombinedOutput()
			if err != nil {
				t.Fatalf("model picker fixture failed: %v: %s", err, result)
			}
			var output struct {
				Result controlResult `json:"result"`
				Error  string        `json:"error"`
			}
			if err := json.Unmarshal(result, &output); err != nil {
				t.Fatalf("invalid model picker result: %v: %s", err, result)
			}
			if tc.wantErr && output.Error == "" {
				t.Fatalf("model picker unexpectedly accepted invalid control: %+v", output)
			}
			if !tc.wantErr && (output.Error != "" || !output.Result.ModelVerified) {
				t.Fatalf("explicit model was not verified: %+v", output)
			}
		})
	}
}
