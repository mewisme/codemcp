package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestPaidSliderUsesFocusableKeyboardRowAroundHiddenThumb(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js unavailable")
	}
	jsdom, err := filepath.Abs("../../../desktop/node_modules/jsdom")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(jsdom); err != nil {
		t.Skip("jsdom unavailable")
	}
	const runner = `
const {JSDOM}=require(process.argv[1]);
const html='<header><button aria-label="Select ChatGPT model">Personalized</button></header>'+
'<form><div id="prompt-textarea" contenteditable="true"></div><button aria-haspopup="menu" aria-expanded="true">Thinking effort</button></form>'+
'<div role="menu"><div role="menuitem" data-model-picker-view-toggle="true">Instant</div>'+
'<div role="menuitem" data-reasoning-slider="true" aria-keyshortcuts="ArrowLeft ArrowRight" tabindex="-1"><div data-model-picker-power-slider="true">'+
'<span role="slider" aria-hidden="true" tabindex="-1" aria-valuemin="0" aria-valuemax="2" aria-valuenow="0"></span></div></div>'+
'<div role="menuitemradio" aria-checked="true">Latest</div><div role="menuitemradio" aria-checked="false">GPT-6</div></div>';
const dom=new JSDOM(html,{url:'https://chatgpt.com/',runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.HTMLElement.prototype.getBoundingClientRect=()=>({width:100,height:25});
(async()=>{
 const inspect=await w.eval(process.argv[2]);
 const menu=await w.eval(process.argv[3]);
 const focus=await w.eval(process.argv[4]);
 const focusedRow=d.activeElement?.getAttribute('data-reasoning-slider')==='true';
 d.querySelector('[role="slider"]').removeAttribute('aria-valuenow');
 const unsafeFallback=await w.eval(process.argv[3]);
 process.stdout.write(JSON.stringify({inspect,menu,focus,focusedRow,unsafeFallback}));
 w.close();
})().catch(err=>{process.stderr.write(err.stack||String(err));w.close();process.exitCode=1});
`
	output, err := exec.Command(node, "-e", runner, jsdom, inspectPaidSliderExpression(), inspectEffortMenuExpression(), focusPaidSliderExpression()).CombinedOutput()
	if err != nil {
		t.Fatalf("real-style slider fixture failed: %v: %s", err, output)
	}
	var got struct {
		Inspect        paidSliderSnapshot `json:"inspect"`
		Menu           effortMenuSnapshot `json:"menu"`
		Focus          focusedPaidSlider  `json:"focus"`
		FocusedRow     bool               `json:"focusedRow"`
		UnsafeFallback effortMenuSnapshot `json:"unsafeFallback"`
	}
	if err := json.Unmarshal(output, &got); err != nil {
		t.Fatalf("invalid fixture output: %v: %s", err, output)
	}
	if !got.Inspect.Available || got.Inspect.Minimum != "0" || got.Inspect.Maximum != "2" || got.Inspect.Current != "0" ||
		got.Menu.Available || got.UnsafeFallback.Available || !got.Focus.Focused || !got.FocusedRow || got.Focus.Current != "0" {
		t.Fatalf("hidden ARIA slider thumb was not resolved via keyboard row: %+v", got)
	}
}

func TestPaidSliderWaitsForTransientOverlappingPickerPortals(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js unavailable")
	}
	jsdom, err := filepath.Abs("../../../desktop/node_modules/jsdom")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(jsdom); err != nil {
		t.Skip("jsdom unavailable")
	}
	const runner = `
const {JSDOM}=require(process.argv[1]);
const html='<form><div id="prompt-textarea" contenteditable="true"></div>'+
 '<button aria-haspopup="menu" aria-expanded="true">Thinking effort</button></form>'+
 '<div role="menu" id="current-picker"><div role="menuitem" data-reasoning-slider="true" tabindex="0">'+
 '<div data-model-picker-power-slider="true"><span role="slider" aria-hidden="true" aria-valuemin="0" aria-valuemax="2" aria-valuenow="1"></span></div></div></div>'+
 '<div role="menu" id="closing-picker"><div data-model-picker-view-toggle="true" role="menuitem">Previous popup</div></div>';
const dom=new JSDOM(html,{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.HTMLElement.prototype.getBoundingClientRect=()=>({width:140,height:35});
setTimeout(()=>d.querySelector('#closing-picker').hidden=true,240);
(async()=>{
const slider=await w.eval(process.argv[2]);
process.stdout.write(JSON.stringify({slider,secondClosed:d.querySelector('#closing-picker').hidden}));
w.close();
})().catch(e=>{process.stderr.write(e.stack||String(e));w.close();process.exitCode=1});
`
	output, err := exec.Command(node, "-e", runner, jsdom, inspectPaidSliderExpression()).CombinedOutput()
	if err != nil {
		t.Fatalf("transient duplicate picker should settle before inspection: %v: %s", err, output)
	}
	var result struct {
		Slider       paidSliderSnapshot `json:"slider"`
		SecondClosed bool               `json:"secondClosed"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("decode transient picker result: %v: %s", err, output)
	}
	if !result.SecondClosed || !result.Slider.Available || result.Slider.Current != "1" ||
		result.Slider.Minimum != "0" || result.Slider.Maximum != "2" {
		t.Fatalf("picker did not recover after overlapping portal transition: %+v", result)
	}
}
