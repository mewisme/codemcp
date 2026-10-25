package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestModernTemporaryChatSurfaceDOMTracksRealConversationUnits(t *testing.T) {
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
const {JSDOM}=require(process.argv[1]),scenario=process.argv[2];
const working=scenario==='generating',noActions=scenario==='no-completion-action',noAssistant=scenario==='no-assistant';
const composer='<form><div contenteditable="true" role="textbox"></div><button type="submit">Send</button>'+
  (working?'<button aria-label="Stop" type="button"></button>':'')+'</form>';
const message='<div data-content-search-unit-key="fallback-turn-0:0:user"><div data-user-message-bubble="true">Test prompt</div></div>';
const thinking=scenario==='reasoning'?'<div data-testid="cot-v5-thinking"><p>Visible reasoning from current turn</p><div data-testid="tool-result">Secret tool response</div></div>':'';
const answer=noAssistant?'':'<div data-content-search-unit-key="fallback-turn-0:2:assistant"><h4 data-conversation-role="assistant">ChatGPT said:</h4>'+
  '<div data-markdown-text-style="assistant-message">Final answer</div></div>';
const actions=working||noAssistant||noActions?'':'<div><button aria-label="Copy">Copy</button><button aria-label="Rate response">Rate</button></div>';
const html=composer+'<main><div data-turn-key="first-turn"><div data-talvt-turn-state="'+(working?'in_progress':'complete')+'">'+message+thinking+answer+actions+'</div></div></main>';
const dom=new JSDOM(html,{url:'https://chatgpt.com/c/temporary',runScripts:'outside-only'});
const w=dom.window;
w.HTMLElement.prototype.getBoundingClientRect=()=>({width:120,height:30});
(async()=>{try{const result=await w.eval(process.argv[3]);process.stdout.write(JSON.stringify(result));}
catch(e){process.stderr.write(String(e));process.exitCode=1;}finally{w.close();}})();`
	for _, tc := range []struct {
		name           string
		assistantCount int
		generating     bool
		completed      bool
		answer         string
		reasoning      string
	}{
		{"generating", 1, true, false, "Final answer", ""},
		{"completed", 1, false, true, "Final answer", ""},
		{"no-completion-action", 1, false, false, "Final answer", ""},
		{"no-assistant", 0, false, false, "", ""},
		{"reasoning", 1, false, true, "Final answer", "Visible reasoning from current turn"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			output, err := exec.Command(node, "-e", runner, jsdom, tc.name, domSnapshotExpression()).CombinedOutput()
			if err != nil {
				t.Fatalf("modern DOM fixture failed: %v: %s", err, output)
			}
			var result domSnapshot
			if err := json.Unmarshal(output, &result); err != nil {
				t.Fatalf("invalid modern DOM response: %v: %s", err, output)
			}
			if result.ComposerCount != 1 || result.UserTurns != 1 || result.AssistantTurns != tc.assistantCount ||
				result.Generating != tc.generating || result.CompletionActionVisible != tc.completed || result.LatestAssistantText != tc.answer {
				t.Fatalf("unexpected modern ChatGPT DOM state: %+v", result)
			}
			if tc.assistantCount == 1 && result.LatestAssistantTurnKey != "first-turn" {
				t.Fatalf("assistant completion key not resolved from enclosing turn: %+v", result)
			}
			if result.LatestAssistantReasoningText != tc.reasoning {
				t.Fatalf("unexpected current-turn reasoning: %q", result.LatestAssistantReasoningText)
			}
		})
	}
}
