package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestConnectorMentionDOMRequiresStructuredToken(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is unavailable")
	}
	jsdom, err := filepath.Abs("../../../desktop/node_modules/jsdom")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(jsdom); err != nil {
		t.Skip("Desktop jsdom is unavailable")
	}
	const runner = `
const {JSDOM}=require(process.argv[1]);
const scenario=process.argv[2];
const connectorName=process.argv[6];
const connectorPrefix='@'+connectorName;
const task=scenario==='rich multiline editor'?'first line\nsecond line\nthird line':scenario.startsWith('yaml ')?'services:\n  api:\n    image: go':'task';
const dom=new JSDOM('<form><div data-testid="prompt-textarea" contenteditable="true" tabindex="0"></div><button type="submit">Send</button></form>',{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document,c=d.querySelector('[data-testid="prompt-textarea"]');
w.HTMLElement.prototype.getBoundingClientRect=function(){return {width:200,height:40,left:0,top:0};};
d.elementFromPoint=()=>c;
if(scenario==='menu overlaps editor'){
 const overlay=d.createElement('div');overlay.setAttribute('data-composer-overlay-floating-ui','true');
 const list=d.createElement('div');list.setAttribute('data-mention-list-scroll-area','true');overlay.append(list);d.body.append(overlay);
 d.elementFromPoint=()=>list;
}
let insertions=0,sends=0;
d.querySelector('[type="submit"]').addEventListener('click',e=>{e.preventDefault();sends++;});
const mention=(name)=>{const el=d.createElement('span');el.setAttribute('data-id','plugin:fixture');el.setAttribute('data-keyword',name);el.textContent='@'+name;return el;};
if(scenario==='plain prefix')c.textContent=connectorPrefix+' ';
else if(scenario==='wrong connector')c.append(mention('Other'),' ');
else if(scenario==='duplicate connector')c.append(mention(connectorName),' ',mention(connectorName),' ');
else if(scenario==='mention after prefix')c.append(d.createTextNode(connectorPrefix+' '),mention(connectorName),' ');
else if(scenario==='app mention attribute'){
  const token=d.createElement('span');token.setAttribute('app-mention-display-name',connectorName);token.textContent=connectorPrefix;c.append(token,' ');
}else if(scenario==='short rendered connector label'){
  const token=mention(connectorName);token.textContent='App';c.append(token,' ');
}else c.append(mention(connectorName),' ');
if(scenario==='rich multiline editor'){
 Object.defineProperty(c,'innerText',{get(){return [...c.childNodes].map(n=>n.tagName==='P'?'\n'+n.textContent:n.textContent).join('')}});
}
d.execCommand=(command,unused,value)=>{
 if(command==='insertText'){
   insertions++;
   if(scenario==='rich multiline editor'){
     for(const line of value.split('\n')){const p=d.createElement('p');p.textContent=line;c.append(p)}
   }else c.append(d.createTextNode(value));
   return true;
 }
 throw new Error('connector attachment must not clear the existing mention');
};
(async()=>{
 const output={probe:null,attach:null,send:null,insertions:0,sends:0};
 try{output.probe=await w.eval(process.argv[3]);}catch(e){output.probe={error:e.message};}
 try{output.attach=await w.eval(process.argv[4]);}catch(e){output.attach={error:e.message};}
 if(scenario==='mention removed before send'){
   c.querySelector('[data-keyword]').replaceWith(d.createTextNode(connectorPrefix));
 }
 if(scenario==='yaml indentation changed after attach'){
   const part=[...c.childNodes].find(n=>n.nodeType===3&&n.textContent.includes('  api:'));
   part.textContent=part.textContent.replace('  api:',' api:');
 }
 try{output.send=await w.eval(process.argv[5]);}catch(e){output.send={error:e.message};}
 output.insertions=insertions;output.sends=sends;
 process.stdout.write(JSON.stringify(output));w.close();
})();`
	for _, tc := range []struct {
		name  string
		valid bool
	}{
		{"resolved plugin mention", true},
		{"menu overlaps editor", true},
		{"app mention attribute", true},
		{"short rendered connector label", true},
		{"rich multiline editor", true},
		{"yaml intact", true},
		{"yaml indentation changed after attach", true},
		{"mention removed before send", true},
		{"plain prefix", false},
		{"wrong connector", false},
		{"duplicate connector", false},
		{"mention after prefix", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			task := "task"
			if tc.name == "rich multiline editor" {
				task = "first line\nsecond line\nthird line"
			} else if strings.HasPrefix(tc.name, "yaml ") {
				task = "services:\n  api:\n    image: go"
			}
			command := exec.Command(node, "-e", runner, jsdom, tc.name, probeConnectorExpression(testConnectorName), attachPromptExpression(task, testConnectorName), activateSendExpression(testConnectorName, task), testConnectorName)
			output, err := command.CombinedOutput()
			if err != nil {
				t.Fatalf("DOM fixture failed: %v: %s", err, output)
			}
			var result struct {
				Probe  connectorProbeResult `json:"probe"`
				Attach struct {
					Text           string `json:"text"`
					ConnectorCount int    `json:"connector_count"`
					Error          string `json:"error"`
				} `json:"attach"`
				Send struct {
					Activated bool   `json:"activated"`
					Error     string `json:"error"`
				} `json:"send"`
				Insertions int `json:"insertions"`
				Sends      int `json:"sends"`
			}
			if err := json.Unmarshal(output, &result); err != nil {
				t.Fatalf("invalid DOM result: %v: %s", err, output)
			}
			if result.Probe.Confirmed != tc.valid {
				t.Fatalf("invalid connector evidence or unexpected send: %+v", result)
			}
			if tc.valid && tc.name != "menu overlaps editor" {
				if normalizePromptForIntegrity(result.Attach.Text) != normalizePromptForIntegrity(task) || result.Attach.ConnectorCount != 1 || result.Insertions != 1 || result.Attach.Error != "" {
					t.Fatalf("structured mention failed: %+v", result)
				}
			} else if result.Insertions != 0 || strings.TrimSpace(result.Attach.Error) == "" {
				t.Fatalf("unproven mention mutated composer: %+v", result)
			}
			if tc.valid && tc.name != "mention removed before send" && tc.name != "menu overlaps editor" && tc.name != "yaml indentation changed after attach" {
				if result.Sends != 1 || !result.Send.Activated || result.Send.Error != "" {
					t.Fatalf("verified mention was not submitted exactly once: %+v", result)
				}
			} else if result.Sends != 0 || strings.TrimSpace(result.Send.Error) == "" {
				t.Fatalf("unverified mention was submitted: %+v", result)
			}
		})
	}
}
