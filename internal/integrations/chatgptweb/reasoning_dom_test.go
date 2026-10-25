package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestReasoningDOMIsVisibleBoundedAndScopedToNewestAssistant(t *testing.T) {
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
const old='<article data-testid="conversation-turn-1" data-turn="assistant" data-turn-key="older"><div data-testid="cot-v5-old">Older secret</div><div class="markdown">Previous answer</div></article>';
const user='<article data-testid="conversation-turn-2" data-turn="user">Private user prompt</article>';
const longText='L'.repeat(20000);
const thought=scenario==='long'?longText:'Inspect public test output';
const thinking='<div data-testid="cot-v5-thinking"><div class="markdown"><p>'+thought+'</p><span style="display:none">Hidden secret</span><div data-testid="tool-result">Tool secret</div><div data-tool-call-id="123">Call arguments</div><div data-testid="cot-v5-prompt">Private prompt</div><button>Copy thinking</button><code>Security token</code></div></div>';
const container=scenario==='missing'?'':scenario==='hidden'?'<div style="display:none">'+thinking+'</div>':scenario==='status'?'<div data-streaming-response-status>Inspect public test output</div>':thinking;
const key=scenario==='duplicate'?'older':'newer';
const latest='<article data-testid="conversation-turn-3" data-turn="assistant" data-turn-key="'+key+'">'+container+'<div class="markdown">Final answer</div><div class="turn-action-controls"><button aria-label="Copy">Copy</button></div></article>';
const html='<form><div data-testid="prompt-textarea" contenteditable="true"></div><button data-testid="send-button">Send</button></form>'+old+user+latest+'<div data-testid="cot-v5-floating">Outside secret</div>';
const dom=new JSDOM(html,{url:'https://chatgpt.com/c/current',runScripts:'outside-only'});
const w=dom.window;w.HTMLElement.prototype.getBoundingClientRect=()=>({width:200,height:30});
(async()=>{try{const result=await w.eval(process.argv[3]);process.stdout.write(JSON.stringify(result));}catch(e){process.stderr.write(String(e));process.exitCode=1;}finally{w.close();}})();`
	for _, tc := range []struct {
		name string
		want string
		key  string
	}{
		{"visible", "Inspect public test output", "newer"},
		{"hidden", "", ""},
		{"missing", "", ""},
		{"status", "Inspect public test output", "newer"},
		{"duplicate", "", ""},
		{"long", strings.Repeat("L", 16000), "newer"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			output, err := exec.Command(node, "-e", runner, jsdom, tc.name, domSnapshotExpression()).CombinedOutput()
			if err != nil {
				t.Fatalf("DOM fixture failed: %v: %s", err, output)
			}
			var snapshot domSnapshot
			if err := json.Unmarshal(output, &snapshot); err != nil {
				t.Fatalf("invalid snapshot: %v: %s", err, output)
			}
			if snapshot.LatestAssistantReasoningText != tc.want || snapshot.LatestAssistantReasoningTurnKey != tc.key {
				t.Fatalf("reasoning=%q key=%q, expected %q key %q", snapshot.LatestAssistantReasoningText, snapshot.LatestAssistantReasoningTurnKey, tc.want, tc.key)
			}
			if snapshot.LatestAssistantText != "Final answer" {
				t.Fatalf("thinking polluted final answer: %q", snapshot.LatestAssistantText)
			}
		})
	}
}
