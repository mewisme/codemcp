package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestComposerPreflightDOMRecoveryAndInjectionSafety(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is unavailable")
	}
	jsdomPath, err := filepath.Abs("../../../desktop/node_modules/jsdom")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(jsdomPath); err != nil {
		t.Skip("Desktop jsdom dependency is unavailable")
	}
	const runner = `
const {JSDOM}=require(process.argv[1]);
const scenario=process.argv[2];
const url=scenario==='foreign origin'?'https://elsewhere.example/':'https://chatgpt.com/?temporary-chat=true';
const doc='<button aria-label="Select ChatGPT model" aria-expanded="true">GPT-6</button>'+
  '<form><div data-testid="prompt-textarea" contenteditable="true" tabindex="0"></div><button type="submit">Send</button></form>'+
  '<div role="menu" data-menu><div role="menuitemradio">GPT-6</div></div>';
const dom=new JSDOM(doc,{url,runScripts:'outside-only'});
const w=dom.window;
const d=w.document;
let edits=0, clicks=0, focusAttempts=0, replacements=0;
const menu=d.querySelector('[data-menu]'), trigger=d.querySelector('[aria-label="Select ChatGPT model"]');
if(scenario==='ambiguous popup'){
 const other=menu.cloneNode(true);d.body.append(other);
}
if(scenario==='nested model view'){
 const view=d.createElement('div');view.setAttribute('data-model-picker-view','simple');
 const row=menu.querySelector('[role="menuitemradio"]');view.append(row);menu.append(view);
}
if(scenario==='two-layer picker'){
 const toggle=d.createElement('button');toggle.setAttribute('data-model-picker-view-toggle','true');
 toggle.setAttribute('aria-expanded','true');toggle.textContent='Select model';menu.prepend(toggle);
 const inner=d.createElement('div');inner.setAttribute('data-model-picker-view','nested');
 inner.append(menu.querySelector('[role="menuitemradio"]'));menu.append(inner);
}
if(scenario==='unrelated radio menu'){
 trigger.setAttribute('aria-expanded','false');menu.hidden=true;
 const unrelated=d.createElement('div');unrelated.setAttribute('role','menu');
 unrelated.innerHTML='<div role="menuitemradio">Theme setting</div>';
 d.body.append(unrelated);
}
if(scenario==='Escape closes model portal'){
 trigger.setAttribute('aria-expanded','false');
 menu.setAttribute('data-testid','composer-intelligence-picker-content');
 menu.addEventListener('keydown',e=>{if(e.key==='Escape')menu.hidden=true;});
}
if(scenario==='dialog'){
 const dialog=d.createElement('div');dialog.setAttribute('role','dialog');dialog.textContent='Unexpected permission';d.body.append(dialog);
}
const overlay=d.createElement('div');overlay.id='intercept';d.body.append(overlay);
w.HTMLElement.prototype.getBoundingClientRect=function(){
 if((scenario==='tall editor blocked midpoint'||scenario==='tall editor fully blocked')&&this.getAttribute('data-testid')==='prompt-textarea')
   return {width:180,height:1100,left:0,top:100,right:180,bottom:1200};
 return {width:180,height:36,left:0,top:0,right:180,bottom:36};
};
d.elementFromPoint=(x,y)=>{
 if(scenario==='intercepted input'||scenario==='tall editor fully blocked')return overlay;
 if(scenario==='tall editor blocked midpoint'&&y>400)return overlay;
 return d.querySelector('[data-testid="prompt-textarea"]');
};
w.HTMLElement.prototype.click=function(){
 clicks++;
 if(scenario==='two-layer picker'&&this.hasAttribute('data-model-picker-view-toggle')){
   this.setAttribute('aria-expanded','false');
   menu.querySelector('[data-model-picker-view]').hidden=true;
   return;
 }
 if(this===trigger&&scenario!=='stuck popup'){
   if(scenario==='two-layer picker'&&menu.querySelector('[data-model-picker-view-toggle]').getAttribute('aria-expanded')==='true')return;
   menu.hidden=true;trigger.setAttribute('aria-expanded','false');
 }
};
const originalFocus=w.HTMLElement.prototype.focus;
w.HTMLElement.prototype.focus=function(){
  if(this.getAttribute('data-testid')==='prompt-textarea'){
    focusAttempts++;
    if(scenario==='stolen focus'||(scenario==='attach stolen focus'&&focusAttempts>=2)){
      const button=d.querySelector('[type="submit"]');return originalFocus.call(button);
    }
    if(scenario==='rerender'&&replacements===0){
      replacements++;
      const next=this.cloneNode(true);this.replaceWith(next);return originalFocus.call(next);
    }
  }
  return originalFocus.call(this);
};
d.execCommand=(command,unused,value)=>{
 edits++;
 const editor=d.querySelector('[data-testid="prompt-textarea"]');
 if(command==='delete')editor.textContent='';
 if(command==='insertText')editor.textContent+=value;
 return true;
};
const evaluate=async expression=>await w.eval(expression);
const sequence=[];
(async()=>{
 try {
   const recovered=await evaluate(process.argv[3]);sequence.push('closed:'+recovered.closed+':steps:'+recovered.steps);
   try {const focused=await evaluate(process.argv[4]);sequence.push('focused:'+focused.focused);}
   catch(e){sequence.push('focus-error');if(scenario==='rerender'){const focused=await evaluate(process.argv[4]);sequence.push('focused:'+focused.focused);}else throw e;}
   const attached=await evaluate(process.argv[5]);sequence.push('attached:'+attached.text);
 }catch(e){sequence.push('error:'+e.message);}
 const active=d.activeElement?.getAttribute('data-testid')||'';
 process.stdout.write(JSON.stringify({sequence,edits,clicks,active,replacements}));
 w.close();
})();
`
	tests := []struct {
		name         string
		wantError    string
		wantAttached bool
		wantReplace  bool
		wantClicks   int
	}{
		{name: "healthy popup closes", wantAttached: true},
		{name: "nested model view", wantAttached: true},
		{name: "two-layer picker", wantAttached: true, wantClicks: 2},
		{name: "unrelated radio menu", wantAttached: true},
		{name: "Escape closes model portal", wantAttached: true},
		{name: "stuck popup", wantError: "model popover remained open"},
		{name: "ambiguous popup", wantError: "model popover is ambiguous"},
		{name: "stolen focus", wantError: "composer focus was not retained"},
		{name: "attach stolen focus", wantError: "composer focus was not retained"},
		{name: "intercepted input", wantError: "composer is intercepted"},
		{name: "tall editor blocked midpoint", wantAttached: true},
		{name: "tall editor fully blocked", wantError: "composer is intercepted"},
		{name: "dialog", wantError: "dialog intercepts composer"},
		{name: "rerender", wantAttached: true, wantReplace: true},
		{name: "foreign origin", wantError: "popover recovery origin changed"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			command := exec.Command(node, "-e", runner, jsdomPath, tc.name,
				closeModelPopoverExpression(), focusComposerExpression(), attachPromptExpression("safe task", ""))
			output, err := command.CombinedOutput()
			if err != nil {
				t.Fatalf("DOM fixture failed: %v: %s", err, output)
			}
			var result struct {
				Sequence     []string `json:"sequence"`
				Edits        int      `json:"edits"`
				Active       string   `json:"active"`
				Replacements int      `json:"replacements"`
				Clicks       int      `json:"clicks"`
			}
			if err := json.Unmarshal(output, &result); err != nil {
				t.Fatalf("invalid DOM output: %v: %s", err, output)
			}
			history := strings.Join(result.Sequence, " / ")
			if tc.wantAttached {
				if !strings.Contains(history, "attached:safe task") || result.Edits == 0 || result.Active != "prompt-textarea" {
					t.Fatalf("safe injection failed: %+v", result)
				}
			} else {
				if !strings.Contains(history, tc.wantError) || result.Edits != 0 || strings.Contains(history, "attached:") {
					t.Fatalf("unsafe injection was not stopped before mutation: %+v", result)
				}
			}
			if tc.wantReplace && result.Replacements != 1 {
				t.Fatalf("did not exercise rerender recovery: %+v", result)
			}
			if tc.wantClicks != 0 && result.Clicks != tc.wantClicks {
				t.Fatalf("layered picker must close both levels: %+v", result)
			}
		})
	}
}

func TestRecoveryExpressionsRemainBoundedAndDoNotSubmit(t *testing.T) {
	for _, expression := range []string{closeModelPopoverExpression(), focusComposerExpression(), attachPromptExpression("task", testConnectorName)} {
		if len(expression) >= 32*1024 {
			t.Fatalf("Desktop Evaluate would reject %d-byte expression", len(expression))
		}
		for _, forbidden := range []string{"fetch(", "backend-api/", ".submit(", "send.click()", "localStorage", "sessionStorage", "document.cookie"} {
			if strings.Contains(expression, forbidden) {
				t.Fatalf("preflight expression includes forbidden operation %q", forbidden)
			}
		}
	}
	for _, forbidden := range []string{"execCommand(", "document.cookie", "innerHTML"} {
		if strings.Contains(closeModelPopoverExpression(), forbidden) {
			t.Fatalf("popover recovery includes unexpected mutation %q", forbidden)
		}
	}
}
