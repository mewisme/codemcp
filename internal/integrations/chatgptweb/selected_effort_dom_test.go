package chatgptweb

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestManagedEffortAcceptsVerifiedComposerSelectionWithoutOpeningSlider(t *testing.T) {
	tab := paidReadyTab()
	tab.selectedEffortVerified = true
	tab.paidSliderErr = context.DeadlineExceeded
	driver := testDriver(t, tab)
	driver.effortIntent = EffortMedium
	if err := driver.prepareControlsAndComposer(t.Context(), TurnRequest{RequireConnector: true}, true); err != nil {
		t.Fatal(err)
	}
	if tab.selectedEffortInspections != 1 || tab.paidSliderCalls != 0 || tab.effortMenuInspections != 0 ||
		driver.optionalControls.Status != "adjusted" || driver.optionalControls.Reason != "selected_effort_verified" {
		t.Fatalf("already verified medium effort must not reopen picker: diag=%+v inspected=%d slider=%d menu=%d",
			driver.optionalControls, tab.selectedEffortInspections, tab.paidSliderCalls, tab.effortMenuInspections)
	}
}

func TestSelectedReasoningEffortDOMRejectsUnverifiedModes(t *testing.T) {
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
	const runner = `
const {JSDOM}=require(process.argv[1]);
const opts=JSON.parse(process.argv[2]);
const html='<header><button aria-label="Select ChatGPT model" data-composer-navigation-target="reasoning" data-selected-reasoning-effort="max" aria-haspopup="menu">High</button></header>'+
 '<form><div id="prompt-textarea" contenteditable="true"></div>'+
 (opts.duplicate?'<button data-composer-navigation-target="reasoning" data-selected-reasoning-effort="max" aria-haspopup="menu">High</button>':'')+
 '<button data-composer-navigation-target="reasoning" data-selected-reasoning-effort="'+opts.marker+'" aria-haspopup="menu">'+opts.text+'</button></form>';
const dom=new JSDOM(html,{url:opts.foreign?'https://example.org/':'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window;
w.HTMLElement.prototype.getBoundingClientRect=()=>({width:140,height:30});
const before=w.document.body.innerHTML;
const medium=w.eval(process.argv[3]),high=w.eval(process.argv[4]);
process.stdout.write(JSON.stringify({medium,high,unchanged:w.document.body.innerHTML===before}));
w.close();`
	for _, tc := range []struct {
		name, label, marker  string
		duplicate            bool
		foreign              bool
		wantMedium, wantHigh bool
	}{
		{"medium selected", "Thinking effort 6 Medium", "max", false, false, true, false},
		{"high selected", "Thinking effort 6 High", "max", false, false, true, true},
		{"extra high selected", "Thinking effort 6 Extra High", "max", false, false, true, true},
		{"instant selected", "Thinking effort 6 Instant", "max", false, false, false, false},
		{"localized medium", "Muc do suy luan 6 Trung binh", "medium", false, false, true, false},
		{"localized high", "Muc do suy luan 6 Cao", "high", false, false, true, true},
		{"conflicting marker", "Thinking effort 6 Medium", "high", false, false, false, false},
		{"unrecognized", "6 Custom", "max", false, false, false, false},
		{"marker missing", "Thinking effort 6 High", "", false, false, false, false},
		{"ambiguous controls", "Thinking effort 6 High", "max", true, false, false, false},
		{"foreign origin", "Thinking effort 6 High", "max", false, true, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			options, err := json.Marshal(map[string]any{"text": tc.label, "marker": tc.marker, "duplicate": tc.duplicate, "foreign": tc.foreign})
			if err != nil {
				t.Fatal(err)
			}
			output, err := exec.Command(node, "-e", runner, jsdom, string(options),
				inspectSelectedReasoningEffortExpression(EffortMedium),
				inspectSelectedReasoningEffortExpression(EffortHigh)).CombinedOutput()
			if err != nil {
				t.Fatalf("selected effort DOM verification failed: %v: %s", err, output)
			}
			var result struct {
				Medium    selectedEffortSnapshot `json:"medium"`
				High      selectedEffortSnapshot `json:"high"`
				Unchanged bool                   `json:"unchanged"`
			}
			if err := json.Unmarshal(output, &result); err != nil {
				t.Fatalf("invalid selected effort DOM evidence: %v: %s", err, output)
			}
			if !result.Unchanged || result.Medium.Verified != tc.wantMedium || result.High.Verified != tc.wantHigh {
				t.Fatalf("selected effort misclassified or mutated page: %+v", result)
			}
		})
	}
}

func TestNumericEffortElementInsideKnownSliderOwner(t *testing.T) {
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
	const runner = `
const {JSDOM}=require(process.argv[1]);
const numeric=' aria-valuemin="0" aria-valuemax="2" aria-valuenow="0" data-step="1"';
const attrs=process.argv[5]==='direct'?numeric:'';
const children=process.argv[5]==='direct'?'':'<div data-model-reasoning-effort-slider><div'+numeric+'></div></div>';
const markup='<form><div id="prompt-textarea" contenteditable="true"></div><button aria-haspopup="menu" aria-expanded="true">Thinking effort</button></form>'+
'<div role="menu"><div role="menuitem" data-reasoning-slider="true" tabindex="0" aria-keyshortcuts="ArrowLeft ArrowRight"'+attrs+'>'+children+'</div></div>';
const dom=new JSDOM(markup,{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.HTMLElement.prototype.getBoundingClientRect=()=>({width:180,height:24});
const row=d.querySelector('[data-reasoning-slider]'),thumb=d.querySelector('[aria-valuenow]');
row.addEventListener('keydown',event=>{if(event.key==='ArrowRight')thumb.setAttribute('aria-valuenow','1')});
(async()=>{
 const before=await w.eval(process.argv[2]);
 const focus=await w.eval(process.argv[3]);
 const changed=await w.eval(process.argv[4]);
 process.stdout.write(JSON.stringify({before,focus,changed,current:thumb.getAttribute('aria-valuenow')}));w.close();
})().catch(error=>{process.stderr.write(error.stack);w.close();process.exitCode=1});`
	for _, variant := range []string{"nested", "direct"} {
		t.Run(variant, func(t *testing.T) {
			output, err := exec.Command(node, "-e", runner, jsdom, inspectPaidSliderExpression(), focusPaidSliderExpression(),
				adjustPaidSliderExpression(1, []float64{0, 1, 2}), variant).CombinedOutput()
			if err != nil {
				t.Fatalf("numeric slider owner DOM test: %v: %s", err, output)
			}
			var state struct {
				Before  paidSliderSnapshot     `json:"before"`
				Focus   focusedPaidSlider      `json:"focus"`
				Changed sliderAdjustmentResult `json:"changed"`
				Current string                 `json:"current"`
			}
			if err := json.Unmarshal(output, &state); err != nil {
				t.Fatalf("decode numeric slider DOM result: %v: %s", err, output)
			}
			if !state.Before.Available || !state.Focus.Focused || !state.Changed.Verified || state.Current != "1" {
				t.Fatalf("validated numeric effort slider did not adjust through reasoning row: %+v", state)
			}
		})
	}
}

func TestOpaqueEffortSliderCannotBeMistakenForTwoMenuOptions(t *testing.T) {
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
	const runner = `
const {JSDOM}=require(process.argv[1]);
const html='<form><div id="prompt-textarea" contenteditable="true"></div><button aria-haspopup="menu" aria-expanded="true">Thinking effort</button></form>'+
'<div role="menu"><div role="menuitem" data-model-reasoning-effort-slider="true">Thinking</div>'+
'<div role="menuitem">Instant</div></div>';
const dom=new JSDOM(html,{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.HTMLElement.prototype.getBoundingClientRect=()=>({width:180,height:24});
(async()=>{
 const inspected=await w.eval(process.argv[2]);
 let selected=false;
 try{selected=(await w.eval(process.argv[3])).verified}catch{}
 process.stdout.write(JSON.stringify({inspected,selected}));w.close();
})().catch(error=>{process.stderr.write(error.stack);w.close();process.exitCode=1});`
	output, err := exec.Command(node, "-e", runner, jsdom, inspectEffortMenuExpression(), selectEffortMenuExpression(2, 1)).CombinedOutput()
	if err != nil {
		t.Fatalf("opaque effort DOM test failed: %v: %s", err, output)
	}
	var state struct {
		Inspected effortMenuSnapshot `json:"inspected"`
		Selected  bool               `json:"selected"`
	}
	if err := json.Unmarshal(output, &state); err != nil {
		t.Fatalf("decode opaque picker result: %v: %s", err, output)
	}
	if state.Inspected.Available || state.Selected || state.Inspected.ItemCount != 2 {
		t.Fatalf("unverified slider was mistaken for two selectable effort options: %+v", state)
	}
}
