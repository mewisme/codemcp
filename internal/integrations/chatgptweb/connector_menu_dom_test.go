package chatgptweb

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestConnectorMenuSelectsExactConfiguredPlugin(t *testing.T) {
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
const {JSDOM}=require(process.argv[1]),scenario=process.argv[2],target=process.argv[3];
const dom=new JSDOM('<form><div data-testid="prompt-textarea" contenteditable="true" tabindex="0"></div></form>',{url:'https://chatgpt.com/?temporary-chat=true',runScripts:'outside-only'});
const w=dom.window,d=w.document,c=d.querySelector('[data-testid="prompt-textarea"]');
c.textContent=scenario==='not-at-trigger'?'':'@';
w.HTMLElement.prototype.getBoundingClientRect=function(){return{width:320,height:42,left:0,top:0}};
d.elementFromPoint=()=>scenario==='floating-menu-overlaps-editor'?d.querySelector('[data-mention-list-scroll-area]')||c:c;
let clicks=0,selected='',focusCalls=0;
const makeMenu=()=>{const overlay=d.createElement('div');overlay.setAttribute('data-composer-overlay-floating-ui','true');
const menu=d.createElement('div');menu.setAttribute('data-mention-list-scroll-area','true');
if(scenario==='menu-without-floating-wrapper')d.body.append(menu);
else{overlay.append(menu);d.body.append(overlay)}
return menu};
const makeSection=(menu,id)=>{const section=d.createElement('div');section.setAttribute('data-mention-section-id',id);
const items=d.createElement('div');items.setAttribute('data-mention-section-items','true');section.append(items);menu.append(section);return items};
const add=(section,name,disabled=false)=>{const item=d.createElement(scenario==='role-option'?'div':'button');item.type='button';item.setAttribute('data-list-navigation-item','true');
if(scenario==='role-option')item.setAttribute('role','option');
const row=d.createElement('div');row.setAttribute('data-menu-row-content','true');
const label=d.createElement('span');label.className=scenario==='changed-title-classes'?'connector-title':'min-w-0 truncate shrink-0';label.textContent=name;row.append(label);
const desc=d.createElement('span');desc.textContent='App description not part of name';row.append(desc);item.append(row);
item.disabled=disabled;item.addEventListener('click',()=>{clicks++;selected=name;const token=d.createElement('span');token.setAttribute('data-id','plugin:fixture');token.setAttribute('data-keyword',name);c.append(token)});
section.append(item);return item};
if(scenario!=='no-menu'){
 const menu=makeMenu(),plugins=makeSection(menu,'plugins'),primary=makeSection(menu,'chatgpt-primary');
 if(scenario==='action-collision')add(primary,target);
 if(scenario==='wrong-section')add(primary,target);
 else if(scenario==='prefix-only')add(plugins,target+' More');
 else if(scenario==='duplicate'){add(plugins,target);add(plugins,target)}
 else if(scenario==='disabled')add(plugins,target,true);
 else if(scenario==='hidden'){add(plugins,target).hidden=true}
 else add(plugins,target);
 if(scenario==='multiple-menus')makeMenu();
}
const originalFocus=w.HTMLElement.prototype.focus;
w.HTMLElement.prototype.focus=function(){
 if(this===c){
   focusCalls++;
   if(scenario==='menu-closes-on-editor-refocus'){
     for(const menu of d.querySelectorAll('[data-mention-list-scroll-area]'))menu.hidden=true;
   }
 }
 return originalFocus.call(this);
};
let response=null,error='';
try{response=w.eval(process.argv[4])}catch(e){error=e.message}
process.stdout.write(JSON.stringify({response,error,clicks,selected,focusCalls}));dom.window.close();`
	const configured = "MCP NAME WITH SPACE"
	for _, tc := range []struct {
		name         string
		wantClicks   int
		wantError    bool
		wantMenuOpen bool
	}{
		{"exact-name", 1, false, true},
		{"changed-title-classes", 1, false, true},
		{"role-option", 1, false, true},
		{"menu-without-floating-wrapper", 1, false, true},
		{"menu-closes-on-editor-refocus", 1, false, true},
		{"floating-menu-overlaps-editor", 1, false, true},
		{"action-collision", 1, false, true},
		{"prefix-only", 0, false, true},
		{"wrong-section", 0, false, true},
		{"duplicate", 0, true, true},
		{"disabled", 0, true, true},
		{"hidden", 0, false, true},
		{"multiple-menus", 0, true, true},
		{"no-menu", 0, false, false},
		{"not-at-trigger", 0, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.Command(node, "-e", runner, jsdom, tc.name, configured, selectConnectorMenuItemExpression(configured))
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("DOM selection runner failed: %v: %s", err, output)
			}
			var result struct {
				Response   connectorMenuSelectResult `json:"response"`
				Error      string                    `json:"error"`
				Clicks     int                       `json:"clicks"`
				Selected   string                    `json:"selected"`
				FocusCalls int                       `json:"focusCalls"`
			}
			if err := json.Unmarshal(output, &result); err != nil {
				t.Fatalf("malformed DOM selection result: %v: %s", err, output)
			}
			if result.Clicks != tc.wantClicks || (strings.TrimSpace(result.Error) != "") != tc.wantError {
				t.Fatalf("wrong connector selected or selector failed: %+v", result)
			}
			if !tc.wantError && (result.Response.Ready != tc.wantMenuOpen || result.Response.Clicked != (tc.wantClicks == 1)) {
				t.Fatalf("wrong menu readiness or selection: %+v", result)
			}
			if result.Clicks == 1 && result.Selected != configured {
				t.Fatalf("unexpected connector selected: %+v", result)
			}
			if result.FocusCalls != 0 {
				t.Fatalf("reading a floating connector menu must not refocus the editor: %+v", result)
			}
		})
	}
}
