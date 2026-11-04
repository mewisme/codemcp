package chatgptweb

import (
	"context"
	"errors"
	"fmt"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

// Recognize model picker portals by their own semantic markers, or by menu
// radio items while the unique model trigger is expanded. Unrelated menus
// must never be closed as part of composer recovery.
func modelPopoverDetectionPrelude() string {
	return fmt.Sprintf(`const controls=()=>{
  const editors=[...document.querySelectorAll(%s)].filter(visible);
  const form=editors.length===1?editors[0].closest('form'):null;
  if(form){
    const region=form.parentElement&&form.parentElement!==document.body?form.parentElement:form;
    const special=[...region.querySelectorAll('button[data-composer-navigation-target="reasoning"],button[data-testid*="effort"],button[data-testid*="thinking"],button[data-testid*="intelligence"],button[aria-label*="effort" i],button[aria-label*="thinking" i]')].filter(visible);
    if(special.length)return special;
    const popup=[...region.querySelectorAll('button[aria-haspopup="menu"],button[aria-haspopup="listbox"],button[aria-expanded]')].filter(visible)
      .filter(el=>!el.disabled&&((el.innerText||el.textContent||'').trim().length>0));
    if(popup.length)return popup;
  }
  return [...document.querySelectorAll('button[aria-label="Select ChatGPT model"],button[data-testid="model-switcher-dropdown-button"]')].filter(visible);
};
const expanded=el=>el.getAttribute('aria-expanded')==='true'||el.getAttribute('data-state')==='open';
const allModelPopovers=()=>{
  const triggers=controls(),triggerOpen=triggers.some(expanded);
  const linked=triggers.filter(expanded).map(el=>el.getAttribute('aria-controls')).filter(Boolean)
    .map(id=>document.getElementById(id)).filter(Boolean);
  return [...new Set([...document.querySelectorAll(%s),...linked])].filter(visible).filter(el=>
    el.matches('[data-testid="composer-intelligence-picker-content"],[data-model-picker-view]')||
    Boolean(el.querySelector('[data-model-picker-view],[data-model-picker-view-toggle],[data-model-picker-power-slider],[data-model-reasoning-effort-slider]'))||
    (triggerOpen&&Boolean(el.querySelector('[role="menuitemradio"],[role="radio"],[role="option"],[role="menuitem"]')))
  );
};
const knownPopovers=()=>{
  const menus=allModelPopovers();
  return menus.filter(el=>!menus.some(other=>other!==el&&other.contains(el)));
};`, jsString(ComposerSelector), jsString(ModelMenuSelector))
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
    // A long Lexical editor can extend behind the toolbar and beyond the
    // viewport. The bounding-box midpoint may hit the toolbar even when its
    // text input area is unobstructed. Require at least one reachable editor
    // point, rather than assuming the midpoint itself must be clickable.
    const top=Math.max(0,rect.top),bottom=Math.min(innerHeight,rect.bottom);
    const left=Math.max(0,rect.left),right=Math.min(innerWidth,rect.right);
    if(top>=bottom||left>=right)throw new Error('composer is outside the viewport');
    const x=left+(right-left)/2;
    const ys=[top+Math.min(8,(bottom-top)/4),top+Math.min(30,(bottom-top)/2),
      top+(bottom-top)/2,bottom-Math.min(8,(bottom-top)/4)];
    const reachable=ys.some(y=>{
      const hit=document.elementFromPoint(x,y);
      return hit&&(hit===editor||editor.contains(hit));
    });
    if(!reachable)throw new Error('composer is intercepted');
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
%s
const open=()=>allModelPopovers().length>0||controls().some(expanded);
if(location.origin!=='https://chatgpt.com')throw new Error('popover recovery origin changed');
if(!open())return {closed:true,steps:0};
for(let attempt=0;attempt<4;attempt++){
  if(controls().length>1)throw new Error('model popover is ambiguous');
  const menus=allModelPopovers();
  const siblings=knownPopovers();
  const nestedToggles=[...new Set(menus.flatMap(menu=>[...menu.querySelectorAll('[data-model-picker-view-toggle],[role="menuitem"][aria-expanded]')]))]
    .filter(el=>visible(el)&&expanded(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true');
  if(nestedToggles.length>1||siblings.length>1&&!nestedToggles.length)throw new Error('model popover is ambiguous');
  const control=controls()[0];
  // A Select model subview remains open under the outer model picker. Close
  // the innermost expanded view before touching the outer trigger.
  if(nestedToggles.length===1){nestedToggles[0].click();}
  else if(control&&expanded(control)){control.click();}
  else{
    const target=siblings[0]||document.activeElement||document;
    target.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));
  }
  if(await pollUI(()=>!open(),350,uiPollInput))return {closed:true,steps:attempt+1};
}
throw new Error('model popover remained open after bounded recovery');
})()`, visiblePrelude(), modelPopoverDetectionPrelude(), pagePollingPrelude())
}

func focusComposerExpression() string {
	return fmt.Sprintf(`/*codemcp:composer-focus*/(()=>{%s
safeComposer();
return {focused:true};})()`, composerSafetyPrelude())
}

// Inspect focus without modifying the editor. If ChatGPT has not focused the
// composer yet, a real key event can exercise its global typing shortcut.
func composerFocusStatusExpression() string {
	return fmt.Sprintf(`/*codemcp:focus-status*/(()=>{%s
%s
if(location.origin!=='https://chatgpt.com')throw new Error('composer focus origin changed');
const editors=[...document.querySelectorAll(%s)].filter(visible);
if(editors.length!==1)throw new Error('expected one visible composer for keyboard activation');
if(knownPopovers().length||controls().some(expanded))throw new Error('model picker intercepts keyboard activation');
if([...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].some(visible))throw new Error('dialog intercepts keyboard activation');
const editor=editors[0];return {focused:document.activeElement===editor||editor.contains(document.activeElement)};
})()`, visiblePrelude(), modelPopoverDetectionPrelude(), jsString(ComposerSelector))
}

type popoverRecoveryResult struct {
	Closed bool
}

type modelPopoverStatusResult struct {
	Open bool `json:"open"`
}

func modelPopoverStatusExpression() string {
	return fmt.Sprintf(`/*codemcp:popover-status*/(()=>{%s
%s
if(location.origin!=='https://chatgpt.com')throw new Error('model popover status origin changed');
if(controls().length>1||knownPopovers().length>1)throw new Error('model picker is ambiguous');
const owned=allModelPopovers();
if([...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(visible)
  .some(el=>!owned.some(pop=>pop===el||pop.contains(el))))throw new Error('dialog intercepts model picker recovery');
return {open:allModelPopovers().length>0||controls().some(expanded)};
})()`, visiblePrelude(), modelPopoverDetectionPrelude())
}

type composerFocusResult struct {
	Focused bool
}

type keyboardPrimeResult struct {
	Ready bool `json:"ready"`
}

func primeBrowserKeyboardExpression() string {
	return `/*codemcp:keyboard-prime*/(()=>{
  if(location.href!=='about:blank'||location.origin!=='null')throw new Error('keyboard prime requires a blank managed tab');
  if(!document.body)throw new Error('blank tab body is unavailable');
  const editor=document.createElement('textarea');
  editor.setAttribute('data-codemcp-keyboard-prime','');
  editor.style.position='fixed';editor.style.left='-10000px';
  document.body.append(editor);editor.focus();
  return {ready:document.activeElement===editor};
})()`
}

// primeBrowserKeyboard focuses a disposable editor on the managed blank tab
// before navigating to ChatGPT. On Windows-host Chrome this initializes the
// native CDP keyboard input path; without it keyDown can be silently lost even
// after ChatGPT's contenteditable receives DOM focus. Never touch a nonblank
// page and never type or submit anything during priming.
func primeBrowserKeyboard(ctx context.Context, tab browser.BrowserTab) error {
	if _, ok := tab.(browser.KeyboardInputTab); !ok {
		return fmt.Errorf("managed browser has no native keyboard input")
	}
	if err := primeBlankTabKeyboard(ctx, tab); err == nil {
		return nil
	} else {
		// A newly leased CDP tab can expose a transient/bootstrap document
		// before its first navigation commits. Reset only this owned tab to a
		// known blank surface, then retry exactly once before opening ChatGPT.
		// Never recover by typing into an unverified document.
		if resetErr := tab.Navigate(ctx, "about:blank"); resetErr != nil {
			return errors.Join(err, fmt.Errorf("reset keyboard bootstrap tab: %w", resetErr))
		}
		if retryErr := primeBlankTabKeyboard(ctx, tab); retryErr != nil {
			return errors.Join(err, fmt.Errorf("retry keyboard prime: %w", retryErr))
		}
		return nil
	}
}

func primeBlankTabKeyboard(ctx context.Context, tab browser.BrowserTab) error {
	var result keyboardPrimeResult
	if err := tab.Evaluate(ctx, primeBrowserKeyboardExpression(), &result); err != nil {
		return err
	}
	if !result.Ready {
		return fmt.Errorf("blank tab keyboard focus was not established")
	}
	return nil
}

func dismissModelPopover(ctx context.Context, tab browser.BrowserTab) error {
	if keyboard, ok := tab.(browser.KeyboardInputTab); ok {
		// ChatGPT's nested model picker can retain an expanded advanced view
		// after repeated trigger clicks. A native Escape closes the real popup
		// through its keyboard handler. Only send it while a uniquely recognized
		// model picker is open, and prove closure after each attempt.
		for attempt := 0; attempt < 3; attempt++ {
			var status modelPopoverStatusResult
			if err := tab.Evaluate(ctx, modelPopoverStatusExpression(), &status); err != nil {
				return err
			}
			if !status.Open {
				break
			}
			if err := keyboard.PressKey(ctx, "\x1b"); err != nil {
				return fmt.Errorf("native model picker Escape failed: %w", err)
			}
			err := pollUI(ctx, 350*time.Millisecond, uiPollInputInterval, func(pollCtx context.Context) (bool, error) {
				var state modelPopoverStatusResult
				if err := tab.Evaluate(pollCtx, modelPopoverStatusExpression(), &state); err != nil {
					return false, err
				}
				return !state.Open, nil
			})
			if err == nil {
				break
			}
			if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
				return err
			}
		}
	}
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
	if controlTimeout < 3*time.Second {
		return controlTimeout
	}
	return 3 * time.Second
}

// recoverComposer runs after optional and strict control preparation, including
// failure paths. A temporary evaluation-context loss may be retried once after
// React replaces the composer; a genuinely blocked editor remains a hard error.
func (driver *Driver) recoverComposer(ctx context.Context, tryKeyboardFocus bool) error {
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
		if tryKeyboardFocus {
			if keyboard, ok := driver.tab.(browser.KeyboardInputTab); ok {
				var state composerFocusResult
				if err := driver.tab.Evaluate(recoveryCtx, composerFocusStatusExpression(), &state); err != nil {
					last = err
					continue
				}
				if !state.Focused {
					_ = keyboard.PressKey(recoveryCtx, "ArrowLeft")
				}
			}
		}
		if err := focusComposer(recoveryCtx, driver.tab); err == nil {
			return nil
		} else {
			last = err
		}
	}
	return last
}
