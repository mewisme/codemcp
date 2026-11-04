package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestDebugActionsRejectUnsafeInputs(t *testing.T) {
	for _, action := range []DebugAction{
		{Kind: "script", Text: "document.cookie"},
		{Kind: "click", Selector: "*"},
		{Kind: "click", Selector: "button:HAS(*)"},
		{Kind: "click", Selector: ""},
		{Kind: "inspect", Selector: strings.Repeat("x", 300)},
		{Kind: "text", Text: "line1\nline2"},
		{Kind: "text", Text: strings.Repeat("a", 513)},
		{Kind: "key", Key: "Enter"},
		{Kind: "wait", Selector: "button", TimeoutMS: 5001},
		{Kind: "wait", Selector: "button", IntervalMS: 1001},
		{Kind: "wait", Selector: "button", Attribute: "onclick", Equals: "anything"},
		{Kind: "wait", Selector: "button", Attribute: "aria-valuenow", ExpectedCount: func() *int { n := 0; return &n }()},
		{Kind: "inspect", Selector: "button", ExpectedCount: func() *int { n := 1; return &n }()},
		{Kind: "scroll", Selector: "[role=menu]", DeltaY: 0},
		{Kind: "scroll", Selector: "[role=menu]", DeltaY: 1201},
	} {
		if err := ValidateDebugAction(action); err == nil {
			t.Fatalf("unsafe debug action was accepted: %+v", action)
		}
	}
	for _, action := range []DebugAction{
		{Kind: "inspect", Selector: "[data-testid*=effort]"},
		{Kind: "click", Selector: "button[aria-haspopup=menu]"},
		{Kind: "wait", Selector: "[role=slider]", TimeoutMS: 5000, IntervalMS: 200},
		{Kind: "events"},
		{Kind: "key", Key: "ArrowRight"},
		{Kind: "text", Text: "@"},
		{Kind: "wait", Selector: "[role=menu]", ExpectedCount: func() *int { n := 0; return &n }()},
		{Kind: "wait", Selector: "[role=slider]", Attribute: "aria-valuenow", Equals: "2"},
		{Kind: "focus", Selector: "[data-reasoning-slider]"},
		{Kind: "scroll", Selector: "[role=menu]", DeltaY: 200},
	} {
		if err := ValidateDebugAction(action); err != nil {
			t.Fatalf("valid typed debug action rejected: %+v: %v", action, err)
		}
	}
}

func TestDebugTemporaryChatProofWaitsForVisibleComposer(t *testing.T) {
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
const dom=new JSDOM('<main></main>',{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.HTMLElement.prototype.getBoundingClientRect=()=>({width:150,height:28});
const probe=()=>w.eval(process.argv[2]);
const loading=probe();
d.body.innerHTML='<form><div id="prompt-textarea" contenteditable="true"></div></form>';
const ready=probe();
d.querySelector('#prompt-textarea').hidden=true;
const hidden=probe();
d.querySelector('#prompt-textarea').hidden=false;
w.history.replaceState({},'', '/');
const notTemporary=probe();
process.stdout.write(JSON.stringify({loading,ready,hidden,notTemporary}));
w.close();`
	output, err := exec.Command(node, "-e", runner, jsdom, debugTemporaryChatProofExpression()).CombinedOutput()
	if err != nil {
		t.Fatalf("Temporary Chat readiness fixture failed: %v: %s", err, output)
	}
	var states struct {
		Loading      debugTemporaryChatProof `json:"loading"`
		Ready        debugTemporaryChatProof `json:"ready"`
		Hidden       debugTemporaryChatProof `json:"hidden"`
		NotTemporary debugTemporaryChatProof `json:"notTemporary"`
	}
	if err := json.Unmarshal(output, &states); err != nil {
		t.Fatalf("Temporary Chat readiness result invalid: %v: %s", err, output)
	}
	if states.Loading.Ready || !states.Ready.Ready || states.Hidden.Ready || states.NotTemporary.Ready {
		t.Fatalf("debug session accepted an unloaded or non-temporary composer: %+v", states)
	}
}

func TestDebugEventsAcceptNativeWebViewTimestampEncoding(t *testing.T) {
	var result DebugActionResult
	err := json.Unmarshal([]byte(`{"kind":"events","events":[{"sequence":1,"timestamp":1793778213220.0,"kind":"attributes","attribute":"aria-expanded"}]}`), &result)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Events) != 1 || result.Events[0].Timestamp != 1793778213220 || result.Events[0].Sequence != 1 {
		t.Fatalf("native WebView timestamp was not preserved: %+v", result)
	}
}

func TestDebugWaitSupportsDynamicCountAndAttributeProof(t *testing.T) {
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
const dom=new JSDOM('<form><button id="effort" aria-haspopup="menu" aria-expanded="false">Thinking</button></form>'+
 '<div role="menu" id="popup" style="display:none"></div>',{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window;
w.HTMLElement.prototype.getBoundingClientRect=function(){return this.id==='popup'?{width:0,height:0}:{width:150,height:28}};
const tests=process.argv.slice(2).map(code=>w.eval(code));
process.stdout.write(JSON.stringify(tests));
w.close();`
	zero := 0
	expressions := []string{
		debugDOMExpression("[role=menu]", false, DebugAction{Kind: "wait", ExpectedCount: &zero}),
		debugDOMExpression("#effort", false, DebugAction{Kind: "wait", Attribute: "aria-expanded", Equals: "false"}),
		debugDOMExpression("#effort", false, DebugAction{Kind: "wait", Attribute: "aria-expanded", Equals: "true"}),
	}
	output, err := exec.Command(node, append([]string{"-e", runner, jsdom}, expressions...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("dynamic wait DOM evaluation failed: %v: %s", err, output)
	}
	var results []DebugActionResult
	if err := json.Unmarshal(output, &results); err != nil {
		t.Fatalf("invalid dynamic wait DOM results: %v: %s", err, output)
	}
	if len(results) != 3 || !results[0].Matched || results[0].Count != 0 || !results[1].Matched ||
		results[1].Count != 1 || results[2].Matched {
		t.Fatalf("debug wait accepted a mismatched attribute or failed disappearance proof: %+v", results)
	}
}

func TestDebugEventTimelineIsBoundedAndExcludesComposerContent(t *testing.T) {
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
const dom=new JSDOM('<form><button id="effort" aria-haspopup="menu" aria-expanded="false">Thinking</button>'+
'<div contenteditable="true">private draft</div></form>',{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.eval(process.argv[2]);
const button=d.getElementById('effort');
for(let i=0;i<32;i++)button.setAttribute('aria-expanded',i%2===0?'true':'false');
d.querySelector('[contenteditable]').textContent='confidential user text';
setTimeout(()=>{
  const snapshot=w.eval(process.argv[2]);
  process.stdout.write(JSON.stringify(snapshot));
  w.close();
},0);`
	output, err := exec.Command(node, "-e", runner, jsdom, debugEventsExpression()).CombinedOutput()
	if err != nil {
		t.Fatalf("debug event timeline fixture failed: %v: %s", err, output)
	}
	var result DebugActionResult
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("invalid event timeline payload: %v: %s", err, output)
	}
	if result.Kind != "events" || result.MutationSeq != 32 || len(result.Events) != 24 ||
		result.Events[0].Sequence != 9 || result.Events[23].Sequence != 32 {
		t.Fatalf("debug timeline lost bounds or mutation sequence: %+v", result)
	}
	for _, event := range result.Events {
		previous := "true"
		if event.Sequence%2 == 1 {
			previous = "false"
		}
		if event.Kind != "attributes" || event.Attribute != "aria-expanded" || event.Tag != "button" ||
			event.Value != "false" || event.Timestamp == 0 ||
			event.Previous != previous {
			t.Fatalf("debug timeline captured unexpected data: %+v", event)
		}
	}
	if strings.Contains(string(output), "confidential") || strings.Contains(string(output), "private draft") {
		t.Fatal("debug event timeline leaked composer content")
	}
}

func TestDebugDOMUsesDynamicSelectorWithoutExposingConversationOrSend(t *testing.T) {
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
const html='<header><button data-testid="model-switcher-dropdown-button" aria-haspopup="menu">GPT</button></header>'+
'<form><div id="prompt-textarea" contenteditable="true">private draft</div>'+
'<button id="effort" type="button" aria-label="Thinking effort" aria-haspopup="menu">Thinking</button>'+
'<button id="send" type="submit">Send</button></form>'+
'<main><article data-message-author-role="user">private conversation</article></main>'+
'<div role="menu"><div role="menuitemradio" id="medium" aria-checked="true">Medium</div><div role="menuitem" data-reasoning-slider="true" tabindex="0">Effort</div></div>';
const dom=new JSDOM(html,{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document;w.HTMLElement.prototype.getBoundingClientRect=()=>({width:130,height:35});
let model=0,send=0;
d.querySelector('form').addEventListener('submit',event=>event.preventDefault());
d.querySelector('#effort').addEventListener('click',()=>model++);
d.querySelector('#send').addEventListener('click',()=>send++);
const safeEval=(script)=>{try{return {value:w.eval(script)}}catch(e){return {error:e.message}}};
const info=safeEval(process.argv[2]),escaped=safeEval(process.argv[3]),click=safeEval(process.argv[4]),bad=safeEval(process.argv[5]),form=safeEval(process.argv[6]);
const focus=safeEval(process.argv[7]);
process.stdout.write(JSON.stringify({info,escaped,click,bad,form,focus,focused:d.activeElement?.hasAttribute('data-reasoning-slider'),model,send}));
w.close();`
	output, err := exec.Command(node, "-e", runner, jsdom,
		debugDOMExpression("button[aria-haspopup=menu]", false),
		debugDOMExpression("[data-message-author-role]", false),
		debugDOMExpression("#effort", true),
		debugDOMExpression("#send", true),
		debugDOMExpression("form", false),
		debugFocusOrScrollExpression(DebugAction{Kind: "focus", Selector: "[data-reasoning-slider]"}),
	).CombinedOutput()
	if err != nil {
		t.Fatalf("debug DOM runner failed: %v: %s", err, output)
	}
	var result struct {
		Info struct {
			Value DebugActionResult `json:"value"`
		} `json:"info"`
		Escaped struct {
			Value DebugActionResult `json:"value"`
		} `json:"escaped"`
		Click struct {
			Value DebugActionResult `json:"value"`
		} `json:"click"`
		Bad struct {
			Error string `json:"error"`
		} `json:"bad"`
		Form struct {
			Value DebugActionResult `json:"value"`
		} `json:"form"`
		Focus struct {
			Value DebugActionResult `json:"value"`
		} `json:"focus"`
		Focused bool `json:"focused"`
		Model   int  `json:"model"`
		Send    int  `json:"send"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("debug DOM result invalid: %v: %s", err, output)
	}
	if result.Info.Value.Count != 2 || result.Escaped.Value.Count != 0 || result.Form.Value.Count != 0 ||
		!result.Focus.Value.Executed || !result.Focused ||
		!result.Click.Value.Executed || result.Model != 1 || result.Send != 0 || result.Bad.Error == "" ||
		strings.Contains(string(output), "private draft") || strings.Contains(string(output), "private conversation") {
		t.Fatalf("dynamic DOM reader leaked conversation, or unsafe click executed: %+v", result)
	}
}
