package chatgptweb

import (
	"context"
	"fmt"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

// freeThinkResult contains only the verified control outcome. Never expose
// page text or button labels outside the owned browser evaluation.
type freeThinkResult struct {
	Verified bool   `json:"verified"`
	Changed  bool   `json:"changed"`
	Reason   string `json:"reason"`
}

// configureFreeThinkExpression changes only the standalone Think control
// within one authenticated Temporary Chat composer. It re-reads the control
// after a React rerender, and an already matching state is never clicked.
func configureFreeThinkExpression(enabled bool) string {
	return fmt.Sprintf(`/*codemcp:free-think*/(async()=>{%s
%s
%s
const desired=%t;
const findThink=()=>{
  if(location.origin!=='https://chatgpt.com'||location.pathname!=='/'||new URL(location.href).searchParams.get('temporary-chat')!=='true')throw new Error('Think requires owned Temporary Chat');
  if([...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].some(visible))throw new Error('dialog obstructs Think control');
  if(knownPopovers().length>0||controls().some(expanded))throw new Error('model picker obstructs Think control');
  const editors=[...document.querySelectorAll(%s)].filter(visible);
  if(editors.length!==1)throw new Error('Think composer unavailable or ambiguous');
  const form=editors[0].closest('form');
  if(!form)throw new Error('Think composer form missing');
  const candidates=[...form.querySelectorAll(%s)].filter(visible).filter(el=>{
    const name=(el.getAttribute('aria-label')||el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
    return name==='Think'||(el.getAttribute('data-testid')==='think-button'&&name==='Think');
  });
  if(candidates.length===0)return null;
  if(candidates.length!==1)throw new Error('Think control ambiguous');
  const button=candidates[0];
  return {button,disabled:!!(button.disabled||button.closest('[aria-disabled="true"],[inert]')||button.getAttribute('data-disabled')==='true'),
    state:button.getAttribute('aria-pressed')??button.getAttribute('aria-checked')};
};
let current=findThink();
if(current===null)return {verified:false,changed:false,reason:'unavailable'};
if(current.disabled)return {verified:false,changed:false,reason:'disabled'};
if(current.state!=='true'&&current.state!=='false')return {verified:false,changed:false,reason:'state_unknown'};
if((current.state==='true')===desired)return {verified:true,changed:false,reason:'already_selected'};
current.button.click();
const confirmed=await pollUI(()=>{
  current=findThink();
  if(current===null||current.disabled)throw new Error('Think control disappeared after toggle');
  if(current.state==='true'||current.state==='false'){
    if((current.state==='true')===desired)return true;
  }
  return false;
},500,uiPollInput);
if(confirmed)return {verified:true,changed:true,reason:'verified'};
throw new Error('Think state was not verified after toggle');
})()`, visiblePrelude(), modelPopoverDetectionPrelude(), pagePollingPrelude(), enabled, jsString(ComposerSelector), jsString(ThinkControlSelector))
}

func configureFreeThink(ctx context.Context, tab browser.BrowserTab, enabled bool) (freeThinkResult, error) {
	var result freeThinkResult
	if err := tab.Evaluate(ctx, configureFreeThinkExpression(enabled), &result); err != nil {
		return freeThinkResult{}, err
	}
	if result.Verified && result.Reason != "verified" && result.Reason != "already_selected" {
		return freeThinkResult{}, fmt.Errorf("think verification result was inconsistent")
	}
	return result, nil
}
