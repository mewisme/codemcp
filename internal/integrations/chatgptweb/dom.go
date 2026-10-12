package chatgptweb

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

type domSnapshot struct {
	Origin                  string `json:"origin"`
	Title                   string `json:"title"`
	Path                    string `json:"path"`
	TemporaryChat           bool   `json:"temporary_chat"`
	ComposerCount           int    `json:"composer_count"`
	ComposerText            string `json:"composer_text"`
	UserTurns               int    `json:"user_turns"`
	AssistantTurns          int    `json:"assistant_turns"`
	LatestAssistantText     string `json:"latest_assistant_text"`
	CompletionActionVisible bool   `json:"completion_action_visible"`
	Generating              bool   `json:"generating"`
	ToolActive              bool   `json:"tool_active"`
	RateLimited             bool   `json:"rate_limited"`
	SessionExpired          bool   `json:"session_expired"`
	UpstreamError           bool   `json:"upstream_error"`
	SendVisible             bool   `json:"send_visible"`
	SendEnabled             bool   `json:"send_enabled"`
}

type controlResult struct {
	AvailableModels []string `json:"available_models"`
	ModelVerified   bool     `json:"model_verified"`
}

type promptAttachResult struct {
	Text           string `json:"text"`
	ConnectorCount int    `json:"connector_count"`
}

type sendResult struct {
	Activated bool `json:"activated"`
}

type stopResult struct {
	Stopped bool `json:"stopped"`
}

func jsString(value string) string {
	data, _ := json.Marshal(value)
	return string(data)
}

func visiblePrelude() string {
	return `const visible=(el)=>{if(!el||!el.isConnected)return false;for(let n=el;n;n=n.parentElement){if(n.hidden||n.hasAttribute('inert')||n.getAttribute('aria-hidden')==='true')return false;const s=getComputedStyle(n);if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0')return false;}const r=el.getBoundingClientRect();return r.width>0||r.height>0;};`
}

func domSnapshotExpression() string {
	return fmt.Sprintf(`/*codemcp:surface*/(async()=>{%s
const composers=[...document.querySelectorAll(%s)].filter(visible);
const composer=composers.length===1?composers[0]:null;
const form=composer?.closest('form')??null;
const users=[...document.querySelectorAll(%s)].filter(visible);
const assistants=[...document.querySelectorAll(%s)].filter(visible);
const latest=assistants.length?assistants[assistants.length-1]:null;
const answerRootSelector='.markdown, [data-message-author-role="assistant"] .puik-root.not-markdown > [class*="_DilResponseRoot"], [data-markdown-text-style="assistant-message"]';
const answerCandidates=latest?[...latest.querySelectorAll(answerRootSelector)].filter(visible).filter(candidate=>!candidate.parentElement?.closest(answerRootSelector)):[];
const statusContainers=latest?[...latest.querySelectorAll('[data-streaming-response-status]')].filter(visible):[];
const firstStatus=statusContainers[0];
const activityContainers=latest?[...latest.querySelectorAll('[data-chatgpt-agent-turn-start]')].map(marker=>marker.parentElement).filter(Boolean):[];
const answerRoots=answerCandidates.filter(candidate=>!candidate.closest('[data-streaming-response-status]')&&!candidate.closest('[data-testid^="cot-v5"]')&&!(firstStatus&&(candidate.compareDocumentPosition(firstStatus)&Node.DOCUMENT_POSITION_FOLLOWING))&&!(!candidate.closest('[data-content-search-unit-key]')&&activityContainers.some(container=>container.contains(candidate))));
const answerText=answerRoots.map(root=>(root.innerText||root.textContent||'').trim()).filter(Boolean).join('\n\n').trim();
const completion=latest?[...document.querySelectorAll(%s)].filter(visible).some(el=>latest.compareDocumentPosition(el)&Node.DOCUMENT_POSITION_FOLLOWING):false;
const stop=form?[...form.querySelectorAll(%s)].filter(visible):[];
const send=form?[...form.querySelectorAll(%s)].filter(visible):[];
const tool=latest?[...latest.querySelectorAll('[data-testid*="tool"], [data-tool-call-id], [data-mcp-tool], [data-state="running"], [data-testid*="connector"]')].some(visible):false;
const alerts=[...document.querySelectorAll('[role="alert"],[role="dialog"]')].filter(visible).map(el=>(el.textContent||'').replace(/\s+/g,' ').trim());
return {origin:location.origin,title:document.title,path:location.pathname,temporary_chat:location.origin==='https://chatgpt.com'&&location.pathname==='/'&&new URL(location.href).searchParams.get('temporary-chat')==='true',composer_count:composers.length,composer_text:(composer?.textContent||'').trim(),user_turns:users.length,assistant_turns:assistants.length,latest_assistant_text:answerText,completion_action_visible:completion,generating:stop.length===1,tool_active:tool,rate_limited:alerts.some(t=>/too many requests|making requests too quickly/i.test(t)),session_expired:alerts.some(t=>/session has expired/i.test(t)),upstream_error:Boolean(document.querySelector('[data-testid="regenerate-thread-error-button"]'))||alerts.some(t=>/something went wrong[\s\S]*help\.openai\.com/i.test(t)),send_visible:send.length===1,send_enabled:send.length===1&&!send[0].disabled&&send[0].getAttribute('aria-disabled')!=='true'};})()`,
		visiblePrelude(), jsString(ComposerSelector), jsString(UserTurnSelector), jsString(AssistantTurnSelector), jsString(CompletionActionSelector), jsString(StopButtonSelector), jsString(SendButtonSelector))
}

func inspectDOM(ctx context.Context, tab browser.BrowserTab) (domSnapshot, error) {
	var snapshot domSnapshot
	if err := tab.Evaluate(ctx, domSnapshotExpression(), &snapshot); err != nil {
		return domSnapshot{}, err
	}
	return snapshot, nil
}

func configureControlsExpression(model string) string {
	return fmt.Sprintf(`/*codemcp:controls*/(async()=>{%s
const norm=s=>(s||'').replace(/\s+/g,' ').trim();
const modelKey=s=>norm(s).replace(/\s+Pro$/i,'').toLowerCase();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const requestedModel=%s;
const findControl=()=>{const composers=[...document.querySelectorAll(%s)].filter(visible);if(composers.length!==1)throw new Error('expected one visible composer');const form=composers[0].closest('form');if(!form)throw new Error('composer form missing');const controls=[...form.querySelectorAll(%s)].filter(visible);const preferred=controls.filter(el=>el.getAttribute('data-testid')==='model-switcher-dropdown-button'||el.getAttribute('aria-label')==='Select ChatGPT model');if(preferred.length===1)return preferred[0];if(preferred.length>1)return null;if(controls.length===1)return controls[0];if(controls.length>1)return null;const global=[...document.querySelectorAll('button[aria-label="Select ChatGPT model"],button[data-testid="model-switcher-dropdown-button"]')].filter(visible);return global.length===1?global[0]:null;};
const open=async()=>{const control=findControl();if(!control)throw new Error('model control unavailable or ambiguous');if(control.getAttribute('aria-expanded')!=='true'&&control.getAttribute('data-state')!=='open'){control.click();await sleep(120);}const menus=[...document.querySelectorAll(%s)].filter(visible).filter(m=>m.querySelector(%s)||m.querySelector('[data-model-picker-view-toggle],[role="menuitem"][aria-expanded]'));const deepest=menus.filter(m=>!menus.some(other=>other!==m&&m.contains(other)));const withRows=deepest.filter(m=>m.querySelector(%s));const matches=withRows.length?withRows:deepest;if(matches.length!==1)throw new Error('model menu unavailable or ambiguous');return matches[0];};
let available=[];let modelVerified=requestedModel==='';
try{
if(requestedModel!==''){let menu=await open();const modelRows=()=>[...menu.querySelectorAll(%s)].filter(visible);const matchingModelRows=()=>modelRows().filter(el=>modelKey(el.innerText||el.textContent)===modelKey(requestedModel));available=modelRows().map(el=>norm(el.innerText||el.textContent)).filter(Boolean);let rows=matchingModelRows();if(rows.length===0){const triggers=[...menu.querySelectorAll('[data-model-picker-view-toggle],[role="menuitem"][aria-expanded]')].filter(visible).filter(el=>!el.disabled&&el.getAttribute('aria-disabled')!=='true');const selectModel=triggers.filter(el=>/select model/i.test(norm(el.getAttribute('aria-label')||el.innerText||el.textContent))||el.hasAttribute('data-model-picker-view-toggle'));if(selectModel.length!==1)throw new Error('model picker toggle unavailable or ambiguous');selectModel[0].click();await sleep(150);menu=await open();rows=matchingModelRows();available=modelRows().map(el=>norm(el.innerText||el.textContent)).filter(Boolean);}if(rows.length!==1)throw new Error('requested model row unavailable or ambiguous');if(rows[0].getAttribute('aria-disabled')==='true'||rows[0].disabled)throw new Error('requested model is disabled');if(rows[0].getAttribute('aria-checked')!=='true'){rows[0].click();await sleep(150);menu=await open();rows=matchingModelRows();}modelVerified=rows.length===1&&rows[0].getAttribute('aria-checked')==='true';if(!modelVerified)throw new Error('requested model could not be verified');}
return {available_models:available,model_verified:modelVerified};
}finally{try{const control=findControl();if(control&&(control.getAttribute('aria-expanded')==='true'||control.getAttribute('data-state')==='open')){control.click();await sleep(80);}}catch{}}
})()`,
		visiblePrelude(), jsString(model), jsString(ComposerSelector), jsString(ModelControlSelector), jsString(ModelMenuSelector), jsString(ModelItemSelector), jsString(ModelItemSelector), jsString(ModelItemSelector))
}

func configureControls(ctx context.Context, tab browser.BrowserTab, model string) (controlResult, error) {
	model = strings.TrimSpace(model)
	if model == "" {
		return controlResult{ModelVerified: true}, nil
	}
	var result controlResult
	if err := tab.Evaluate(ctx, configureControlsExpression(model), &result); err != nil {
		return controlResult{}, err
	}
	return result, nil
}

func attachPromptExpression(prompt, connector string) string {
	route := connectorRoutePrefix(connector)
	return fmt.Sprintf(`/*codemcp:attach*/(()=>{%s
const norm=s=>(s||'').replace(/\r\n/g,'\n').trim();const canon=s=>(s||'').replace(/\s+/g,' ').trim().replace(/^@/,'').toLocaleLowerCase();const connector=%s;const target=canon(connector);const route=%s;const c=safeComposer();
document.execCommand('selectAll',false);document.execCommand('delete',false);const value=route+%s;if(!document.execCommand('insertText',false,value)){c.append(document.createTextNode(value));c.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:value}));}
const chosen=[...c.querySelectorAll(%s)].filter(el=>[el.getAttribute('app-mention-display-name'),el.getAttribute('data-keyword'),el.getAttribute('aria-label')].some(v=>canon(v)===target));if(chosen.length>1)throw new Error('duplicate connector mentions');const raw=c.innerText||c.textContent||'';let text=raw,count=0;if(connector!==''){let prefixes=[];if(chosen.length===1){const display=norm(chosen[0].innerText||chosen[0].textContent||chosen[0].getAttribute('app-mention-display-name')||connector).replace(/^@/,'');prefixes=[route,'@'+display+' ',display+' '];}else{prefixes=[route];}const prefix=prefixes.find(value=>raw.startsWith(value));if(prefix){text=raw.slice(prefix.length);count=1;}}return {text:norm(text),connector_count:count};})()`,
		composerSafetyPrelude(), jsString(connector), jsString(route), jsString(prompt), jsString(ConnectorMentionSelector))
}

func connectorRoutePrefix(connector string) string {
	connector = strings.TrimSpace(connector)
	if connector == "" {
		return ""
	}
	return "@" + connector + " "
}

func attachPrompt(ctx context.Context, tab browser.BrowserTab, prompt, connector string) (promptAttachResult, error) {
	var result promptAttachResult
	if err := tab.Evaluate(ctx, attachPromptExpression(prompt, connector), &result); err != nil {
		return promptAttachResult{}, err
	}
	return result, nil
}

func activateSendExpression() string {
	return fmt.Sprintf(`/*codemcp:send*/(async()=>{%sconst sleep=ms=>new Promise(r=>setTimeout(r,ms));const composers=[...document.querySelectorAll(%s)].filter(visible);if(composers.length!==1)throw new Error('expected one visible composer');const form=composers[0].closest('form');if(!form)throw new Error('composer form missing');for(let attempt=0;attempt<40;attempt++){const sends=[...form.querySelectorAll(%s)].filter(visible);if(sends.length>1)throw new Error('send control is ambiguous');if(sends.length===1){const send=sends[0];if(!send.disabled&&send.getAttribute('aria-disabled')!=='true'){send.click();return {activated:true};}}await sleep(100);}throw new Error('send control did not become ready');})()`, visiblePrelude(), jsString(ComposerSelector), jsString(SendButtonSelector))
}

func activateSend(ctx context.Context, tab browser.BrowserTab) (sendResult, error) {
	var result sendResult
	if err := tab.Evaluate(ctx, activateSendExpression(), &result); err != nil {
		return sendResult{}, err
	}
	return result, nil
}

func stopExpression() string {
	return fmt.Sprintf(`/*codemcp:stop*/(()=>{%sconst stops=[...document.querySelectorAll(%s)].filter(visible);if(stops.length>1)throw new Error('stop control is ambiguous');if(stops.length===1){stops[0].click();return {stopped:true};}return {stopped:false};})()`, visiblePrelude(), jsString(StopButtonSelector))
}

func stopTurn(ctx context.Context, tab browser.BrowserTab) (stopResult, error) {
	var result stopResult
	if err := tab.Evaluate(ctx, stopExpression(), &result); err != nil {
		return stopResult{}, err
	}
	return result, nil
}

type onboardingResult struct {
	Pending bool `json:"pending"`
	Clicked bool `json:"clicked"`
}

// temporaryChatOnboardingExpression is permitted to click only a unique,
// recognizable Temporary Chat education dialog on the exact temporary route.
// The caller remembers a prior click while waiting for slow React dismissal,
// so it never double-clicks Continue after a delayed state transition.
func temporaryChatOnboardingExpression(allowClick bool) string {
	return fmt.Sprintf(`/*codemcp:onboarding*/(async()=>{%s
if(location.origin!=='https://chatgpt.com'||location.pathname!=='/'||new URL(location.href).searchParams.get('temporary-chat')!=='true')throw new Error('onboarding requires Temporary Chat');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const visibleDialogs=()=>[...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(visible);
const recognized=el=>{
  const text=(el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
  return /\bNot in history\b/i.test(text)&&/\bNo model training\b/i.test(text)&&/\bMemory off\b/i.test(text);
};
const dialogs=visibleDialogs(),matches=dialogs.filter(recognized);
if(matches.length===0){
  if(dialogs.length!==0)throw new Error('unrelated dialog blocks Temporary Chat onboarding');
  return {pending:false,clicked:false};
}
if(matches.length!==1||dialogs.length!==1)throw new Error('Temporary Chat onboarding ambiguous or obstructed');
if(!%t)return {pending:true,clicked:false};
const buttons=[...matches[0].querySelectorAll('button')].filter(visible).filter(el=>(el.innerText||el.textContent||'').replace(/\s+/g,' ').trim()==='Continue');
if(buttons.length!==1)throw new Error('Temporary Chat onboarding Continue unavailable or ambiguous');
if(buttons[0].disabled||buttons[0].getAttribute('aria-disabled')==='true'||buttons[0].closest('[inert]'))throw new Error('Temporary Chat onboarding Continue disabled');
buttons[0].click();
for(let attempt=0;attempt<5;attempt++){
  await sleep(45);
  const now=visibleDialogs();
  if(now.length===0)return {pending:false,clicked:true};
  if(now.length!==1||!recognized(now[0]))throw new Error('unrelated dialog replaced Temporary Chat onboarding');
}
return {pending:true,clicked:true};
})()`, visiblePrelude(), allowClick)
}

func dismissTemporaryChatOnboarding(ctx context.Context, tab browser.BrowserTab, allowClick bool) (onboardingResult, error) {
	var result onboardingResult
	if err := tab.Evaluate(ctx, temporaryChatOnboardingExpression(allowClick), &result); err != nil {
		return onboardingResult{}, err
	}
	return result, nil
}

func normalizePrompt(value string) string {
	return strings.TrimSpace(strings.ReplaceAll(value, "\r\n", "\n"))
}
