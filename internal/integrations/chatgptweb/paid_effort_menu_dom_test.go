package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestPaidEffortMenuUsesVerifiedOrdinalsWithoutProbingInventory(t *testing.T) {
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
const items=opts.labels.map((label,index)=>'<div role="menuitemradio" aria-checked="'+String(index===0)+'">'+label+'</div>').join('');
const html='<button aria-label="Select ChatGPT model" aria-expanded="false">Selector</button>'+
  '<form><div data-testid="prompt-textarea" contenteditable="true"></div></form>'+
  '<div data-testid="composer-intelligence-picker-content" role="menu" hidden>'+items+'</div>';
const dom=new JSDOM(html,{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document;
w.HTMLElement.prototype.getBoundingClientRect=()=>({width:100,height:30});
let clicks=0;
w.HTMLElement.prototype.click=function(){
  const menu=d.querySelector('[role="menu"]');
  if(this.hasAttribute('aria-label')){menu.hidden=!menu.hidden;this.setAttribute('aria-expanded',String(!menu.hidden));return;}
  if(this.getAttribute('role')==='menuitemradio'){
    clicks++;
    for(const option of menu.querySelectorAll('[role="menuitemradio"]'))option.setAttribute('aria-checked',String(option===this));
    menu.hidden=true;
    d.querySelector('[aria-label="Select ChatGPT model"]').setAttribute('aria-expanded','false');
  }
};
(async()=>{
  let selected={},error='';
  try{selected=await w.eval(process.argv[3]);}catch(e){error=e.message;}
  const options=[...d.querySelectorAll('[role="menuitemradio"]')];
  process.stdout.write(JSON.stringify({selected,error,ordinal:options.findIndex(el=>el.getAttribute('aria-checked')==='true')+1,
    clicks,composer:d.querySelector('[data-testid="prompt-textarea"]').textContent}));w.close();
})();`
	for _, tc := range []struct {
		name   string
		labels []string
		effort EffortIntent
		want   int
	}{
		{"medium translated", []string{"Ngay", "Trung binh", "Cao"}, EffortMedium, 2},
		{"high translated", []string{"马上", "标准", "高级"}, EffortHigh, 3},
		{"medium four entries", []string{"1", "2", "3", "4"}, EffortMedium, 2},
		{"high four entries", []string{"1", "2", "3", "4"}, EffortHigh, 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			options, err := json.Marshal(map[string]any{"labels": tc.labels})
			if err != nil {
				t.Fatal(err)
			}
			output, err := exec.Command(node, "-e", runner, jsdom, string(options), selectPaidEffortMenuExpression(tc.effort)).CombinedOutput()
			if err != nil {
				t.Fatalf("DOM evaluation failed: %v: %s", err, output)
			}
			var got struct {
				Selected menuEffortSelection `json:"selected"`
				Error    string              `json:"error"`
				Ordinal  int                 `json:"ordinal"`
				Clicks   int                 `json:"clicks"`
				Composer string              `json:"composer"`
			}
			if err := json.Unmarshal(output, &got); err != nil {
				t.Fatalf("invalid DOM result: %v %s", err, output)
			}
			if !got.Selected.Verified || got.Error != "" || got.Ordinal != tc.want || got.Clicks != 1 || got.Composer != "" {
				t.Fatalf("effort menu did not verify safe non-first ordinal: %+v", got)
			}
		})
	}
}
