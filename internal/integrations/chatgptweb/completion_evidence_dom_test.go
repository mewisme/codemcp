package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestAssistantCompletionEvidenceDOMRequiresFinalMessageAction(t *testing.T) {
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
const scenario=process.argv[2];
const dom=new JSDOM('<form><div data-testid="prompt-textarea" contenteditable="true"></div><button type="submit" data-testid="send-button">Send</button></form><article data-testid="conversation-turn-1" data-turn="user">prompt</article><article data-testid="conversation-turn-2" data-turn="assistant" data-turn-key="assistant-two"><div class="markdown">result text</div><div class="turn-action-controls"><button>Loading details</button></div></article>',{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document,latest=d.querySelector('[data-turn="assistant"]');
w.HTMLElement.prototype.getBoundingClientRect=function(){return {width:250,height:40,left:0,top:0};};
const button=latest.querySelector('.turn-action-controls button');
if(scenario==='final-copy')button.setAttribute('aria-label','Copy');
if(scenario==='final-copy-testid')button.setAttribute('data-testid','copy-turn-action-button');
if(scenario==='tool-progress')button.setAttribute('aria-label','View tool progress');
if(scenario==='regenerate')button.setAttribute('aria-label','Regenerate');
if(scenario==='outside-copy'){
  const other=d.createElement('button');other.setAttribute('aria-label','Copy');d.body.append(other);
}
(async()=>{try{const result=await w.eval(process.argv[3]);process.stdout.write(JSON.stringify(result));}catch(e){process.stdout.write(JSON.stringify({error:e.message}));}finally{w.close();}})();`
	for _, test := range []struct {
		name      string
		completed bool
	}{
		{"final-copy", true},
		{"final-copy-testid", true},
		{"regenerate", false},
		{"intermediate-button", false},
		{"tool-progress", false},
		{"outside-copy", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			cmd := exec.Command(node, "-e", runner, jsdom, test.name, domSnapshotExpression())
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("DOM fixture: %v: %s", err, output)
			}
			var snapshot domSnapshot
			if err := json.Unmarshal(output, &snapshot); err != nil {
				t.Fatalf("invalid DOM snapshot: %v: %s", err, output)
			}
			if snapshot.LatestAssistantText != "result text" || snapshot.AssistantTurns != 1 || snapshot.CompletionActionVisible != test.completed {
				t.Fatalf("completion evidence=%t want=%t; snapshot=%+v", snapshot.CompletionActionVisible, test.completed, snapshot)
			}
		})
	}
}
