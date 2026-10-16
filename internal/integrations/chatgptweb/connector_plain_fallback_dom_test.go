package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestPlainConnectorFallbackDOMIntegrityAndSend(t *testing.T) {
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
const {JSDOM}=require(process.argv[1]),scenario=process.argv[2];
const dom=new JSDOM('<form><div data-testid="prompt-textarea" contenteditable="true" tabindex="0"></div><button type="button" data-testid="send-button">Send</button></form>',{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document,c=d.querySelector('[data-testid="prompt-textarea"]');
if(scenario.startsWith('multiline'))Object.defineProperty(c,'innerText',{get(){return this.textContent.replace(/\n/g,'\n\n')}});
w.HTMLElement.prototype.getBoundingClientRect=function(){return{left:0,top:0,width:320,height:40}};
d.elementFromPoint=()=>c;let sends=0;
d.querySelector('[data-testid="send-button"]').addEventListener('click',()=>sends++);
d.execCommand=(command,unused,value)=>{
 if(command==='selectAll')return true;
 if(command==='delete'){c.replaceChildren();return true}
 if(command==='insertText'){c.append(d.createTextNode(value));return true}
 return false
};
const output={attach:null,send:null,sends:0,editor:''};
(async()=>{
 try{output.attach=w.eval(process.argv[3])}catch(e){output.attach={error:e.message}}
 if(scenario==='mutated')c.textContent='tampered prompt';
 if(scenario==='multiline-corrupt')c.textContent=c.textContent.replace('Line two','Changed two');
 if(scenario==='yaml-indent-corrupt')c.textContent=c.textContent.replace('  api:',' api:');
 if(scenario==='structured'){
  const mention=d.createElement('span');mention.setAttribute('data-id','plugin:fixture');mention.setAttribute('data-keyword',process.argv[5]);c.append(mention)
 }
 if(scenario==='picker-open'){
  const picker=d.createElement('div');picker.setAttribute('data-mention-list-scroll-area','');d.body.append(picker)
 }
 try{output.send=await w.eval(process.argv[4])}catch(e){output.send={error:e.message}}
 output.sends=sends;output.editor=c.textContent;
 process.stdout.write(JSON.stringify(output));w.close()
})();`
	const name, prompt = "MCP NAME WITH SPACE", "a task with exact text"
	for _, scenario := range []struct {
		name    string
		allowed bool
	}{
		{"valid", true}, {"mutated", false}, {"structured", false}, {"picker-open", false},
		{"multiline-rich-editor", true}, {"multiline-corrupt", false},
		{"yaml-intact", true}, {"yaml-indent-corrupt", false},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			body := prompt
			if strings.HasPrefix(scenario.name, "multiline") {
				body = "Line one\n\nLine two\nLine three"
			} else if strings.HasPrefix(scenario.name, "yaml") {
				body = "services:\n  api:\n    image: go"
			}
			command := exec.Command(node, "-e", runner, jsdom, scenario.name, attachPlainPromptExpression(body, name), activatePlainSendExpression(name, body), name)
			data, err := command.CombinedOutput()
			if err != nil {
				t.Fatalf("jsdom plain fallback failed: %v: %s", err, data)
			}
			var got struct {
				Attach struct {
					Text           string `json:"text"`
					ConnectorCount int    `json:"connector_count"`
					Error          string `json:"error"`
				} `json:"attach"`
				Send struct {
					Activated bool   `json:"activated"`
					Error     string `json:"error"`
				} `json:"send"`
				Sends  int    `json:"sends"`
				Editor string `json:"editor"`
			}
			if err := json.Unmarshal(data, &got); err != nil {
				t.Fatalf("invalid jsdom result: %v: %s", err, data)
			}
			if normalizePromptForIntegrity(got.Attach.Text) != normalizePromptForIntegrity(connectorRoutePrefix(name)+body) || got.Attach.ConnectorCount != 0 || got.Attach.Error != "" {
				t.Fatalf("literal prefix not attached intact: %+v", got)
			}
			if scenario.allowed && (!got.Send.Activated || got.Sends != 1 || got.Send.Error != "") {
				t.Fatalf("valid exact plain fallback not sent once: %+v", got)
			}
			if !scenario.allowed && (got.Sends != 0 || strings.TrimSpace(got.Send.Error) == "") {
				t.Fatalf("unsafe plain fallback submitted: %+v", got)
			}
		})
	}
}
