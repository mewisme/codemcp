package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func freeDOMRuntime(t *testing.T) (string, string) {
	t.Helper()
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
	return node, jsdom
}

func TestFreeThinkDOMFixturesAndUnsentRestoration(t *testing.T) {
	node, jsdom := freeDOMRuntime(t)
	const runner = `
const {JSDOM}=require(process.argv[1]);
const options=JSON.parse(process.argv[2]);
const url=options.foreign?'https://example.org/':options.notTemporary?'https://chatgpt.com/':'https://chatgpt.com/?temporary-chat=true';
const initial=options.initial??false;
const buttonText=options.mislabel?'Think about things':'Think';
const pressed=options.noState?'':' aria-pressed="'+initial+'"';
const button=options.absent?'':'<button data-testid="think-button" aria-label="'+buttonText+'"'+pressed+(options.disabled?' disabled':'')+'>Think</button>';
const html='<form><div data-testid="prompt-textarea" contenteditable="true" tabindex="0"></div>'+button+
  (options.ambiguous?button:'')+'<button type="submit">Send</button></form>'+
  (options.modelPicker?'<button aria-label="Select ChatGPT model" aria-expanded="true">Model</button><div role="menu"><div role="menuitemradio">GPT</div></div>':'')+
  (options.unrelatedPressed?'<button aria-pressed="false">Not Think</button>':'')+
  (options.dialog?'<div role="dialog">Upgrade now<button>Continue</button></div>':'');
const dom=new JSDOM(html,{url,runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.HTMLElement.prototype.getBoundingClientRect=function(){return {width:220,height:36};};
let thinkClicks=0,sendClicks=0,edits=0;
w.HTMLElement.prototype.click=function(){
  if(this.getAttribute('data-testid')==='think-button'){
    thinkClicks++;
    if(options.stuck)return;
    const next=this.getAttribute('aria-pressed')==='true'?'false':'true';
    const update=()=>{
      if(options.rerender){
        const replacement=this.cloneNode(true);
        replacement.setAttribute('aria-pressed',next);
        this.replaceWith(replacement);
      }else{this.setAttribute('aria-pressed',next);}
    };
    if(options.delayed){setTimeout(update,105);}else{update();}
    return;
  }
  if(this.type==='submit')sendClicks++;
};
d.execCommand=()=>{edits++;throw new Error('unsent Free fixture must not modify composer');};
const actions=JSON.parse(process.argv[3]);
(async()=>{
 const reports=[];
 for(const action of actions){
   try{reports.push({result:await w.eval(action?'('+process.argv[4]+')':'('+process.argv[5]+')')});}
   catch(error){reports.push({error:error.message});}
 }
 const buttons=[...d.querySelectorAll('[data-testid="think-button"]')];
 const finalState=buttons.length===1?buttons[0].getAttribute('aria-pressed'):'';
 process.stdout.write(JSON.stringify({reports,finalState,thinkClicks,sendClicks,edits}));
 w.close();
})();
`
	cases := []struct {
		name       string
		options    map[string]any
		actions    []bool
		wantState  string
		wantClicks int
		wantError  bool
		wantReason string
	}{
		{"low off remains off", map[string]any{"initial": false}, []bool{false, false}, "false", 0, false, ""},
		{"medium on remains on", map[string]any{"initial": true}, []bool{true, true}, "true", 0, false, ""},
		{"high on from off and idempotent", map[string]any{"initial": false}, []bool{true, true}, "true", 1, false, ""},
		{"low off from on and idempotent", map[string]any{"initial": true}, []bool{false, false}, "false", 1, false, ""},
		{"restore original off after test", map[string]any{"initial": false}, []bool{true, false}, "false", 2, false, ""},
		{"restore original on after test", map[string]any{"initial": true}, []bool{false, true}, "true", 2, false, ""},
		{"React rerender on click", map[string]any{"rerender": true}, []bool{true, false}, "false", 2, false, ""},
		{"delayed React update", map[string]any{"delayed": true}, []bool{true, false}, "false", 2, false, ""},
		{"disabled", map[string]any{"disabled": true}, []bool{true}, "false", 0, false, "disabled"},
		{"unreadable state", map[string]any{"noState": true}, []bool{true}, "", 0, false, "state_unknown"},
		{"absent Think", map[string]any{"absent": true}, []bool{true}, "", 0, false, "unavailable"},
		{"unrelated aria-pressed button", map[string]any{"unrelatedPressed": true}, []bool{true}, "true", 1, false, ""},
		{"ambiguous Think", map[string]any{"ambiguous": true}, []bool{true}, "", 0, true, ""},
		{"mislabeled Think", map[string]any{"mislabel": true}, []bool{true}, "false", 0, false, "unavailable"},
		{"stuck state", map[string]any{"stuck": true}, []bool{true}, "false", 1, true, ""},
		{"permission dialog", map[string]any{"dialog": true}, []bool{true}, "false", 0, true, ""},
		{"model picker obstructs Think", map[string]any{"modelPicker": true}, []bool{true}, "false", 0, true, ""},
		{"foreign origin", map[string]any{"foreign": true}, []bool{true}, "false", 0, true, ""},
		{"not Temporary Chat", map[string]any{"notTemporary": true}, []bool{true}, "false", 0, true, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			options, _ := json.Marshal(tc.options)
			actions, _ := json.Marshal(tc.actions)
			cmd := exec.Command(node, "-e", runner, jsdom, string(options), string(actions),
				configureFreeThinkExpression(true), configureFreeThinkExpression(false))
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("Free Think DOM fixture failed: %v: %s", err, output)
			}
			var got struct {
				Reports []struct {
					Result freeThinkResult `json:"result"`
					Error  string          `json:"error"`
				} `json:"reports"`
				FinalState  string `json:"finalState"`
				ThinkClicks int    `json:"thinkClicks"`
				SendClicks  int    `json:"sendClicks"`
				Edits       int    `json:"edits"`
			}
			if err := json.Unmarshal(output, &got); err != nil {
				t.Fatalf("invalid Think fixture result: %v: %s", err, output)
			}
			if got.FinalState != tc.wantState || got.ThinkClicks != tc.wantClicks || got.SendClicks != 0 || got.Edits != 0 {
				t.Fatalf("Think fixture altered wrong state or sent prompt: %+v", got)
			}
			if len(got.Reports) != len(tc.actions) {
				t.Fatalf("Think fixture lost actions: %+v", got)
			}
			for _, report := range got.Reports {
				if tc.wantError {
					if report.Error == "" {
						t.Fatalf("Think unsafe control unexpectedly succeeded: %+v", got)
					}
				} else if report.Error != "" {
					t.Fatalf("Think safe control failed: %+v", got)
				} else if tc.wantReason != "" && report.Result.Reason != tc.wantReason {
					t.Fatalf("Think soft fallback reason incorrect: %+v", got)
				} else if tc.wantReason == "" && !report.Result.Verified {
					t.Fatalf("Think control not verified: %+v", got)
				}
			}
		})
	}
}

func TestTemporaryChatOnboardingDOMFixtures(t *testing.T) {
	node, jsdom := freeDOMRuntime(t)
	const runner = `
const {JSDOM}=require(process.argv[1]);
const options=JSON.parse(process.argv[2]);
const url=options.foreign?'https://example.org/':options.notTemporary?'https://chatgpt.com/':'https://chatgpt.com/?temporary-chat=true';
const exact='Not in history. No model training. Memory off.';
const dialog=options.unrelated?'Upgrade to Premium account':exact;
const button=options.noContinue?'':options.disabled?'<button disabled>Continue</button>':
  options.wrongContinue?'<button>Cancel</button>':'<button>Continue</button>';
const first=options.absent?'':'<div role="dialog" data-onboarding>'+dialog+button+
  (options.ambiguousButtons?'<button>Continue</button>':'')+'</div>';
const other=options.otherDialog?'<div role="alertdialog">Allow camera access <button>Continue</button></div>':'';
const html='<form><div data-testid="prompt-textarea" contenteditable="true"></div><button type="submit">Send</button></form>'+
  first+(options.duplicateDialog?first:'')+other;
const dom=new JSDOM(html,{url,runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.HTMLElement.prototype.getBoundingClientRect=function(){return {width:180,height:30};};
let clicks=0,sends=0,edits=0;
w.HTMLElement.prototype.click=function(){
  if(this.textContent.trim()==='Continue'){
    clicks++;
    if(!options.stuck){
      const target=this.closest('[data-onboarding]');
      const remove=()=>target?.remove();
      if(options.delay){setTimeout(remove,450);}else{remove();}
    }
  }
  if(this.type==='submit'&&this.closest('form'))sends++;
};
d.execCommand=()=>{edits++;};
const run=async expression=>{
  try{return {result:await w.eval(expression)}}
  catch(e){return {error:e.message}}
};
(async()=>{
 const first=await run(process.argv[3]);
 const second=await run(process.argv[4]);
 if(options.delay)await new Promise(r=>setTimeout(r,470));
 const third=await run(process.argv[4]);
 const pending=[...d.querySelectorAll('[data-onboarding]')].filter(el=>el.isConnected).length;
 process.stdout.write(JSON.stringify({first,second,third,clicks,sends,edits,pending}));w.close();
})();
`
	cases := []struct {
		name        string
		options     map[string]any
		wantClicks  int
		wantPending bool
		wantError   bool
	}{
		{"exact Continue dismiss", map[string]any{}, 1, false, false},
		{"slow Continue only clicked once", map[string]any{"delay": true}, 1, false, false},
		{"stuck dialog never double-clicks", map[string]any{"stuck": true}, 1, true, false},
		{"already no dialog", map[string]any{"absent": true}, 0, false, false},
		{"unrelated upgrade dialog untouched", map[string]any{"unrelated": true}, 0, true, true},
		{"unrelated permission dialog untouched", map[string]any{"otherDialog": true}, 0, true, true},
		{"multiple onboarding dialogs rejected", map[string]any{"duplicateDialog": true}, 0, true, true},
		{"ambiguous Continue rejected", map[string]any{"ambiguousButtons": true}, 0, true, true},
		{"disabled Continue rejected", map[string]any{"disabled": true}, 0, true, true},
		{"missing Continue rejected", map[string]any{"noContinue": true}, 0, true, true},
		{"wrong Continue rejected", map[string]any{"wrongContinue": true}, 0, true, true},
		{"foreign origin rejected", map[string]any{"foreign": true}, 0, true, true},
		{"not Temporary Chat rejected", map[string]any{"notTemporary": true}, 0, true, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			opts, _ := json.Marshal(tc.options)
			cmd := exec.Command(node, "-e", runner, jsdom, string(opts),
				temporaryChatOnboardingExpression(true), temporaryChatOnboardingExpression(false))
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("onboarding DOM fixture failed: %v: %s", err, output)
			}
			var got struct {
				First struct {
					Result onboardingResult `json:"result"`
					Error  string           `json:"error"`
				} `json:"first"`
				Second struct {
					Result onboardingResult `json:"result"`
					Error  string           `json:"error"`
				} `json:"second"`
				Third struct {
					Result onboardingResult `json:"result"`
					Error  string           `json:"error"`
				} `json:"third"`
				Clicks  int `json:"clicks"`
				Sends   int `json:"sends"`
				Edits   int `json:"edits"`
				Pending int `json:"pending"`
			}
			if err := json.Unmarshal(output, &got); err != nil {
				t.Fatalf("invalid onboarding DOM output: %v: %s", err, output)
			}
			if got.Clicks != tc.wantClicks || got.Sends != 0 || got.Edits != 0 ||
				(got.Pending > 0) != tc.wantPending {
				t.Fatalf("onboarding leaked clicks, mutated prompt or failed to restore: %+v", got)
			}
			if tc.wantError {
				if got.First.Error == "" {
					t.Fatalf("unrelated or unsafe dialog unexpectedly passed: %+v", got)
				}
			} else if got.First.Error != "" || got.Second.Error != "" || got.Third.Error != "" {
				t.Fatalf("recognized onboarding failed to recover: %+v", got)
			} else if got.Third.Result.Pending != tc.wantPending {
				t.Fatalf("onboarding state remained inconsistent: %+v", got)
			}
		})
	}
}

func TestFreeThinkAndOnboardingNoPromptMutation(t *testing.T) {
	for _, script := range []string{
		configureFreeThinkExpression(true), configureFreeThinkExpression(false),
		temporaryChatOnboardingExpression(true), temporaryChatOnboardingExpression(false),
	} {
		if len(script) >= 32*1024 {
			t.Fatalf("browser DOM expression over Desktop limit: %d", len(script))
		}
		for _, forbidden := range []string{"fetch(", "backend-api/", "document.cookie", "execCommand(", ".submit(", "send.click()"} {
			if strings.Contains(script, forbidden) {
				t.Fatalf("Free control script contains forbidden operation %s", forbidden)
			}
		}
	}
}
