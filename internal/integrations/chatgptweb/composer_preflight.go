package chatgptweb

import (
	"context"
	"fmt"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

// Recognize model picker portals by their own semantic markers, or by menu
// radio items while the unique model trigger is expanded. Unrelated menus
// must never be closed as part of composer recovery.
func modelPopoverDetectionPrelude() string {
	return fmt.Sprintf(`const controls=()=>[...document.querySelectorAll('button[aria-label="Select ChatGPT model"],button[data-testid="model-switcher-dropdown-button"]')].filter(visible);
const expanded=el=>el.getAttribute('aria-expanded')==='true'||el.getAttribute('data-state')==='open';
const knownPopovers=()=>{
  const triggerOpen=controls().some(expanded);
  const menus=[...document.querySelectorAll(%s)].filter(visible).filter(el=>
    el.matches('[data-testid="composer-intelligence-picker-content"],[data-model-picker-view]')||
    Boolean(el.querySelector('[data-model-picker-view],[data-model-picker-view-toggle],[data-model-picker-power-slider]'))||
    (triggerOpen&&Boolean(el.querySelector('[role="menuitemradio"]')))
  );
  return menus.filter(el=>!menus.some(other=>other!==el&&other.contains(el)));
};`, jsString(ModelMenuSelector))
}

// composerSafetyPrelude is re-evaluated immediately before prompt insertion,
// even if the editor was already inspected before a React rerender.
func composerSafetyPrelude() string {
	return fmt.Sprintf(`%s
%s
const visibleEditors=()=>[...document.querySelectorAll(%s)].filter(visible);
const safeComposer=()=>{
  if(location.origin!=='https://chatgpt.com')throw new Error('composer origin is not ChatGPT');
  const editors=visibleEditors();
  if(editors.length!==1)throw new Error('expected exactly one visible composer');
  const editor=editors[0];
  if(!editor.closest('form'))throw new Error('composer form is missing');
  if(!editor.isContentEditable&&!editor.matches('textarea,input,[contenteditable="true"]'))throw new Error('composer is not editable');
  if(knownPopovers().length>0)throw new Error('model popover is still open');
  if(controls().some(expanded))throw new Error('model picker remains expanded');
  if([...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].some(visible))throw new Error('dialog intercepts composer');
  editor.focus();
  if(!editor.isConnected||visibleEditors().length!==1||visibleEditors()[0]!==editor)throw new Error('composer changed during focus');
  if(document.activeElement!==editor&&!editor.contains(document.activeElement))throw new Error('composer focus was not retained');
  const rect=editor.getBoundingClientRect();
  if(rect.width<=0||rect.height<=0)throw new Error('composer has no usable bounds');
  if(typeof document.elementFromPoint==='function'){
    const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
    if(!hit||hit!==editor&&!editor.contains(hit))throw new Error('composer is intercepted');
  }
  return editor;
};`, visiblePrelude(), modelPopoverDetectionPrelude(), jsString(ComposerSelector))
}

// closeModelPopoverExpression only closes recognized in-page model pickers;
// it never dismisses unrelated permissions, upgrade prompts, or dialogs.
// The result carries no page text, model name, or account information.
func closeModelPopoverExpression() string {
	return fmt.Sprintf(`/*codemcp:popover-recovery*/(async()=>{%s
%s
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const open=()=>knownPopovers().length>0||controls().some(expanded);
if(location.origin!=='https://chatgpt.com')throw new Error('popover recovery origin changed');
if(!open())return {closed:true};
for(let attempt=0;attempt<3;attempt++){
  if(knownPopovers().length>1||controls().length>1)throw new Error('model popover is ambiguous');
  const control=controls()[0];
  if(control&&expanded(control)){control.click();}
  else{
    const target=knownPopovers()[0]||document.activeElement||document;
    target.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));
  }
  await sleep(65);
  if(!open())return {closed:true};
  if(attempt===1){
    const editors=[...document.querySelectorAll(%s)].filter(visible);
    if(editors.length===1)editors[0].focus();
  }
}
throw new Error('model popover remained open after bounded recovery');
})()`, visiblePrelude(), modelPopoverDetectionPrelude(), jsString(ComposerSelector))
}

func focusComposerExpression() string {
	return fmt.Sprintf(`/*codemcp:composer-focus*/(()=>{%s
safeComposer();
return {focused:true};})()`, composerSafetyPrelude())
}

type popoverRecoveryResult struct {
	Closed bool
}

type composerFocusResult struct {
	Focused bool
}

func dismissModelPopover(ctx context.Context, tab browser.BrowserTab) error {
	var result popoverRecoveryResult
	if err := tab.Evaluate(ctx, closeModelPopoverExpression(), &result); err != nil {
		return err
	}
	if !result.Closed {
		return fmt.Errorf("model popover closure was not verified")
	}
	return nil
}

func focusComposer(ctx context.Context, tab browser.BrowserTab) error {
	var result composerFocusResult
	if err := tab.Evaluate(ctx, focusComposerExpression(), &result); err != nil {
		return err
	}
	if !result.Focused {
		return fmt.Errorf("composer focus was not verified")
	}
	return nil
}

func boundedRecoveryTimeout(controlTimeout time.Duration) time.Duration {
	if controlTimeout < 1500*time.Millisecond {
		return controlTimeout
	}
	return 1500 * time.Millisecond
}

// recoverComposer runs after optional and strict control preparation, including
// failure paths. A temporary evaluation-context loss may be retried once after
// React replaces the composer; a genuinely blocked editor remains a hard error.
func (driver *Driver) recoverComposer(ctx context.Context) error {
	recoveryCtx, cancel := context.WithTimeout(ctx, boundedRecoveryTimeout(driver.controlTimeout))
	defer cancel()
	var last error
	for attempt := 0; attempt < 2; attempt++ {
		if err := recoveryCtx.Err(); err != nil {
			return err
		}
		if err := dismissModelPopover(recoveryCtx, driver.tab); err != nil {
			last = err
			continue
		}
		if err := focusComposer(recoveryCtx, driver.tab); err == nil {
			return nil
		} else {
			last = err
		}
	}
	return last
}
