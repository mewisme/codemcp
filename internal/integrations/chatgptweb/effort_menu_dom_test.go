package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestComposerEffortMenuSelectsVerifiedNonFirstOptionWithoutModelInteraction(t *testing.T) {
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
const popupRole=process.argv[6]==='dialog'?'dialog':'menu';
const plain=process.argv[6]==='plain'||process.argv[6]==='plain_unmarked';
const unmarked=process.argv[6]==='plain_unmarked';
const role=plain?'menuitem':'menuitemradio';
const checked=plain?'':' aria-checked="true"',unchecked=plain?'':' aria-checked="false"';
const labels=unmarked?['Fast responses','Thinking effort with more time']:['Instant','Medium','High'];
const html='<header><button aria-label="Select ChatGPT model">Personalized</button></header>'+
'<form><div id="prompt-textarea" contenteditable="true"></div><button data-testid="composer-thinking-effort-selector" aria-haspopup="menu" aria-controls="effort-popup" aria-expanded="false">Instant</button></form>'+
'<div id="effort-popup" role="'+popupRole+'" hidden>'+labels.map((s,i)=>'<div role="'+role+'"'+(i===0?checked:unchecked)+'>'+s+'</div>').join('')+'</div>';
const dom=new JSDOM(html,{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.HTMLElement.prototype.getBoundingClientRect=()=>({width:100,height:30});
const trigger=d.querySelector('[data-testid="composer-thinking-effort-selector"]');
const menu=d.querySelector('#effort-popup');
let modelClicks=0;
d.querySelector('header button').click=()=>{modelClicks++};
trigger.click=()=>{menu.hidden=!menu.hidden;trigger.setAttribute('aria-expanded',String(!menu.hidden))};
for(const item of menu.children)item.click=()=>{
  if(plain)trigger.textContent=unmarked?'Thinking effort':item.textContent;
  else for(const option of menu.children)option.setAttribute('aria-checked',String(option===item));
  menu.hidden=true;trigger.setAttribute('aria-expanded','false');
};
(async()=>{
  const probe=w.eval(process.argv[2]);
  const inspect=await w.eval(process.argv[3]);
  const choice=await w.eval(process.argv[4]);
  const checked=[...menu.children].findIndex(el=>el.getAttribute('aria-checked')==='true'||(plain&&el.textContent.startsWith(trigger.textContent)));
  const recovery=await w.eval(process.argv[5]);
  process.stdout.write(JSON.stringify({probe,inspect,choice,checked,recovery,menuOpen:!menu.hidden,modelClicks}));
  w.close();
})().catch(err=>{process.stderr.write(err.stack||String(err));w.close();process.exitCode=1});
`
	for _, tc := range []struct {
		name   string
		target int
		role   string
	}{
		{"medium", 1, "menu"}, {"high", 2, "menu"}, {"modal dialog high", 2, "dialog"}, {"plain menuitem high", 2, "plain"}, {"two unmarked menuitems", 1, "plain_unmarked"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			count := 3
			if tc.role == "plain_unmarked" {
				count = 2
			}
			output, err := exec.Command(node, "-e", runner, jsdom, controlProbeExpression(), inspectEffortMenuExpression(), selectEffortMenuExpression(count, tc.target), closeModelPopoverExpression(), tc.role).CombinedOutput()
			if err != nil {
				t.Fatalf("composer effort menu DOM control failed: %v: %s", err, output)
			}
			var got struct {
				Probe       controlCapabilities    `json:"probe"`
				Inspect     effortMenuSnapshot     `json:"inspect"`
				Choice      sliderAdjustmentResult `json:"choice"`
				Recovery    popoverRecoveryResult  `json:"recovery"`
				Checked     int                    `json:"checked"`
				MenuOpen    bool                   `json:"menuOpen"`
				ModelClicks int                    `json:"modelClicks"`
			}
			if err := json.Unmarshal(output, &got); err != nil {
				t.Fatalf("effort menu result invalid: %v: %s", err, output)
			}
			if got.Probe.ModelControlCount != 1 || !got.Inspect.Available || got.Inspect.Count != count || !got.Choice.Verified || got.Checked != tc.target || !got.Recovery.Closed || got.MenuOpen || got.ModelClicks != 0 {
				t.Fatalf("composer effort choice was not verified independently from model: %+v", got)
			}
		})
	}
}

func TestPaidSliderInspectionWaitsForDelayedDesktopPickerPortal(t *testing.T) {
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
const html='<form><div id="prompt-textarea" contenteditable="true"></div><button aria-haspopup="menu" aria-expanded="false">Model</button></form>'+
'<div role="menu" hidden><div role="menuitem" data-reasoning-slider="true"><span role="slider" aria-valuemin="0" aria-valuemax="3" aria-valuenow="1"></span></div></div>';
const dom=new JSDOM(html,{url:'https://chatgpt.com/',runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.HTMLElement.prototype.getBoundingClientRect=()=>({width:110,height:30});
const trigger=d.querySelector('button'),menu=d.querySelector('[role="menu"]');
trigger.click=()=>{setTimeout(()=>{menu.hidden=false;trigger.setAttribute('aria-expanded','true')},1300)};
(async()=>{const inspect=await w.eval(process.argv[2]);process.stdout.write(JSON.stringify(inspect));w.close()})()
.catch(err=>{process.stderr.write(err.stack||String(err));w.close();process.exitCode=1});
`
	output, err := exec.Command(node, "-e", runner, jsdom, inspectPaidSliderExpression()).CombinedOutput()
	if err != nil {
		t.Fatalf("delayed model picker inspection failed: %v: %s", err, output)
	}
	var got paidSliderSnapshot
	if err := json.Unmarshal(output, &got); err != nil {
		t.Fatalf("decode paid slider: %v: %s", err, output)
	}
	if !got.Available || got.Minimum != "0" || got.Maximum != "3" || got.Current != "1" {
		t.Fatalf("delayed picker slider not found: %+v", got)
	}
}
