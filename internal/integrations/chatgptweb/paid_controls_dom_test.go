package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
)

func TestPaidSliderWaitsForAsynchronousPickerDOM(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is not installed")
	}
	jsdom, err := filepath.Abs("../../../desktop/node_modules/jsdom")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(jsdom); err != nil {
		t.Skip("Desktop jsdom is not installed")
	}
	const runner = `
const {JSDOM}=require(process.argv[1]);
const dom=new JSDOM('<form><div data-testid="prompt-textarea" contenteditable="true"></div></form><button aria-label="Select ChatGPT model" aria-expanded="false">Model</button><div role="menu" hidden><div data-model-picker-power-slider></div></div>',{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const d=dom.window.document,menu=d.querySelector('[role="menu"]'),button=d.querySelector('button');
dom.window.HTMLElement.prototype.getBoundingClientRect=()=>({width:100,height:24});
button.click=()=>setTimeout(()=>{menu.hidden=false;button.setAttribute('aria-expanded','true')},130);
setTimeout(()=>{menu.querySelector('[data-model-picker-power-slider]').innerHTML='<div role="slider" aria-valuemin="0" aria-valuemax="2" aria-valuenow="0" data-step="1"></div>'},260);
dom.window.eval(process.argv[2]).then(value=>{process.stdout.write(JSON.stringify(value));dom.window.close()}).catch(err=>{process.stderr.write(err.message);dom.window.close();process.exitCode=1});
`
	output, err := exec.Command(node, "-e", runner, jsdom, inspectPaidSliderExpression()).CombinedOutput()
	if err != nil {
		t.Fatalf("asynchronous slider inspection failed: %v: %s", err, output)
	}
	var state paidSliderSnapshot
	if err := json.Unmarshal(output, &state); err != nil {
		t.Fatalf("invalid asynchronous slider response: %v: %s", err, output)
	}
	if !state.Available || state.Minimum != "0" || state.Maximum != "2" || state.Current != "0" {
		t.Fatalf("delayed paid slider was skipped: %+v", state)
	}
}

func TestPaidModelAndSliderDOMFixtures(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is not installed")
	}
	jsdom, err := filepath.Abs("../../../desktop/node_modules/jsdom")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(jsdom); err != nil {
		t.Skip("Desktop jsdom dependency is not installed")
	}
	const runner = `
const {JSDOM}=require(process.argv[1]);
const opts=JSON.parse(process.argv[2]);
const max=opts.max??2,initial=opts.current??0;
const modelRows=opts.allLocked
  ?'<h3>Latest</h3><div role="menuitemradio" aria-disabled="true">Locked GPT</div>'
  :'<h3>Latest</h3><div role="menuitemradio" aria-disabled="true">Locked GPT</div>'+
    '<div role="menuitemradio" data-choice="GPT-6" aria-checked="'+(opts.preselected?'true':'false')+'">GPT-6</div>'+
    '<div role="menuitemradio" data-choice="Other" aria-checked="false">Other model</div>';
const nested=opts.nested!==false;
const toggle=nested?'<button data-model-picker-view-toggle="true" aria-expanded="false">Select model</button>':'';
const modelView='<div data-model-picker-view="advanced" data-advanced'+(nested?' hidden':'')+'>'+modelRows+'</div>';
const slider=opts.noSlider?'':'<div data-model-picker-power-slider><div role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="'+max+'" aria-valuenow="'+initial+'" aria-valuetext="'+(initial===0?'Instant':initial===max?'High':'Medium')+'" data-step="1"></div></div>';
const mode=opts.mode?'<div role="tablist" data-testid="composer-mode-switcher"><button role="tab" data-mode="Chat" aria-selected="false">Chat</button><button role="tab" data-mode="Work" aria-selected="true">Work</button></div>':'';
const trigger='<button aria-label="Select ChatGPT model" aria-expanded="false">Instant</button>';
const html=trigger+(opts.duplicateTrigger?trigger:'')+'<form><div data-testid="prompt-textarea" contenteditable="true"></div></form>'+
  mode+'<div role="menu" data-picker hidden><div data-model-picker-view="simple">'+toggle+slider+(opts.twoSliders?slider:'')+'</div>'+modelView+'</div>';
const dom=new JSDOM(html,{url:opts.foreign?'https://example.org':'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document;
let clicks=0,modelClicks=0,keyEvents=0,inputs=0;
w.HTMLElement.prototype.getBoundingClientRect=function(){return {width:200,height:30};};
d.execCommand=()=>{inputs++;throw Error('control expressions must not mutate composer');};
w.HTMLElement.prototype.click=function(){
 clicks++;
 if(this.getAttribute('data-mode')){
   const options=[...d.querySelectorAll('[data-mode]')];
   for(const el of options)el.setAttribute('aria-selected',String(el===this));
   return;
 }
 if(this.hasAttribute('aria-label')&&this.getAttribute('aria-label')==='Select ChatGPT model'){
   const menu=d.querySelector('[data-picker]');menu.hidden=!menu.hidden;this.setAttribute('aria-expanded',String(!menu.hidden));return;
 }
 if(this.hasAttribute('data-model-picker-view-toggle')){
   d.querySelector('[data-advanced]').hidden=false;
   this.setAttribute('aria-expanded','true');
   return;
 }
 if(this.hasAttribute('data-choice')){
   modelClicks++;
   for(const el of d.querySelectorAll('[data-choice]'))el.setAttribute('aria-checked',String(el===this));
   const menu=d.querySelector('[data-picker]');menu.hidden=true;
   d.querySelector('[aria-label="Select ChatGPT model"]').setAttribute('aria-expanded','false');
   if(nested){menu.querySelector('[data-advanced]').hidden=true;menu.querySelector('[data-model-picker-view-toggle]').setAttribute('aria-expanded','false');}
   if(opts.rerenderModel){const cloned=menu.cloneNode(true);menu.replaceWith(cloned);installSliderHandlers();}
 }
};
function installSliderHandlers(){
 for(const node of d.querySelectorAll('[role="slider"]')){
   if(node.__listenerInstalled)continue;node.__listenerInstalled=true;
   node.addEventListener('keydown',event=>{
     keyEvents++;
     if(opts.unresponsiveSlider)return;
     const current=Number(node.getAttribute('aria-valuenow'));
     const next=Math.max(0,Math.min(max,current+(event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0)));
     node.setAttribute('aria-valuenow',String(next));
     node.setAttribute('aria-valuetext',next===0?'Instant':next===max?'High':'Medium');
     if(opts.rerenderSlider){
       const replacement=node.cloneNode(true);node.replaceWith(replacement);installSliderHandlers();
     }
   });
 }
}
installSliderHandlers();
async function evaluate(expression){return await w.eval(expression);}
(async()=>{
 const result={auto:null,inspect:null,adjust:null,selected:'',mode:'',value:'',label:'',modelClicks:0,keyEvents:0,inputs:0};
 try {result.auto=await evaluate(process.argv[3]);}
 catch(e){result.auto={error:e.message};}
 try {result.inspect=await evaluate(process.argv[4]);}
 catch(e){result.inspect={error:e.message};}
 if(result.inspect?.available){
   try{result.adjust=await evaluate(process.argv[5]);}
   catch(e){result.adjust={error:e.message};}
 }
 const selected=[...d.querySelectorAll('[data-choice]')].filter(el=>el.getAttribute('aria-checked')==='true');
 result.selected=selected.length===1?selected[0].getAttribute('data-choice'):'';
 result.mode=d.querySelector('[data-mode="Chat"]')?.getAttribute('aria-selected')||'';
 result.value=d.querySelector('[role="slider"]')?.getAttribute('aria-valuenow')||'';
 result.label=d.querySelector('[role="slider"]')?.getAttribute('aria-valuetext')||'';
 result.modelClicks=modelClicks;result.keyEvents=keyEvents;result.inputs=inputs;
 process.stdout.write(JSON.stringify(result));w.close();
})();
`
	cases := []struct {
		name             string
		options          map[string]any
		effort           EffortIntent
		wantModel        string
		wantValue        string
		wantMode         bool
		wantError        bool
		wantNoSlider     bool
		wantNoModelClick bool
	}{
		{name: "nested first unlocked skips header", options: map[string]any{}, effort: EffortMedium, wantModel: "GPT-6", wantValue: "1"},
		{name: "six levels high with mode switch", options: map[string]any{"max": 5, "mode": true}, effort: EffortHigh, wantModel: "GPT-6", wantValue: "5", wantMode: true},
		{name: "explicit model only changes Chat mode and slider", options: map[string]any{"mode": true, "explicit": true}, effort: EffortMedium, wantValue: "1", wantMode: true, wantNoModelClick: true},
		{name: "six levels medium", options: map[string]any{"max": 5}, effort: EffortMedium, wantModel: "GPT-6", wantValue: "3"},
		{name: "already selected model and slider", options: map[string]any{"preselected": true, "current": 1}, effort: EffortMedium, wantModel: "GPT-6", wantValue: "1", wantNoModelClick: true},
		{name: "flat simple picker", options: map[string]any{"nested": false}, effort: EffortHigh, wantModel: "GPT-6", wantValue: "2"},
		{name: "model and slider rerender", options: map[string]any{"rerenderModel": true, "rerenderSlider": true}, effort: EffortHigh, wantModel: "GPT-6", wantValue: "2"},
		{name: "no selectable model", options: map[string]any{"allLocked": true}, effort: EffortMedium, wantValue: "1"},
		{name: "missing slider", options: map[string]any{"noSlider": true}, effort: EffortHigh, wantModel: "GPT-6", wantNoSlider: true},
		{name: "ambiguous slider", options: map[string]any{"twoSliders": true}, effort: EffortMedium, wantModel: "GPT-6", wantNoSlider: true},
		{name: "unresponsive slider", options: map[string]any{"unresponsiveSlider": true}, effort: EffortHigh, wantModel: "GPT-6", wantError: true},
		{name: "multiple model triggers", options: map[string]any{"duplicateTrigger": true}, effort: EffortMedium, wantError: true},
		{name: "different origin", options: map[string]any{"foreign": true}, effort: EffortMedium, wantError: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			max := 2
			if n, ok := tc.options["max"].(int); ok {
				max = n
			}
			ticks, ok := sliderTicks("0", strconv.Itoa(max), "1")
			if !ok {
				t.Fatal("slider tick fixture is invalid")
			}
			target, ok := effortSliderTarget(tc.effort, ticks)
			if !ok {
				t.Fatal("slider target invalid")
			}
			encoded, err := json.Marshal(tc.options)
			if err != nil {
				t.Fatal(err)
			}
			selectorExpression := autoModelSelectionExpression()
			if tc.options["explicit"] == true {
				selectorExpression = preferChatModeExpression()
			}
			command := exec.Command(node, "-e", runner, jsdom, string(encoded), selectorExpression, inspectPaidSliderExpression(), adjustPaidSliderExpression(target, ticks))
			output, err := command.CombinedOutput()
			if err != nil {
				t.Fatalf("DOM evaluation failed: %v: %s", err, output)
			}
			var got struct {
				Auto struct {
					Selected bool   `json:"selected"`
					Changed  bool   `json:"changed"`
					Error    string `json:"error"`
				} `json:"auto"`
				Inspect struct {
					Available bool   `json:"available"`
					Error     string `json:"error"`
				} `json:"inspect"`
				Adjust struct {
					Verified bool   `json:"verified"`
					Error    string `json:"error"`
				} `json:"adjust"`
				Selected    string `json:"selected"`
				Mode        string `json:"mode"`
				Value       string `json:"value"`
				Label       string `json:"label"`
				ModelClicks int    `json:"modelClicks"`
				KeyEvents   int    `json:"keyEvents"`
				Inputs      int    `json:"inputs"`
			}
			if err := json.Unmarshal(output, &got); err != nil {
				t.Fatalf("invalid JS result: %v %s", err, output)
			}
			if got.Inputs != 0 {
				t.Fatalf("paid controls mutated prompt: %+v", got)
			}
			if tc.wantError {
				if got.Auto.Error == "" && got.Adjust.Error == "" {
					t.Fatalf("expected safe failure but got %+v", got)
				}
				return
			}
			if got.Auto.Error != "" || got.Inspect.Error != "" || got.Selected != tc.wantModel {
				t.Fatalf("auto picker mismatch: %+v", got)
			}
			if tc.wantMode && got.Mode != "true" {
				t.Fatalf("Chat mode was not selected: %+v", got)
			}
			if tc.wantNoModelClick && got.ModelClicks != 0 {
				t.Fatalf("already selected model clicked again: %+v", got)
			}
			if tc.wantNoSlider {
				if got.Inspect.Available {
					t.Fatalf("unsupported slider was selected: %+v", got)
				}
				return
			}
			if !got.Inspect.Available || !got.Adjust.Verified || got.Adjust.Error != "" || got.Value != tc.wantValue {
				t.Fatalf("slider was not verified: %+v", got)
			}
			if got.Value != "0" && got.Label == "Instant" {
				t.Fatalf("ARIA description did not update: %+v", got)
			}
		})
	}
}
