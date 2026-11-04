package chatgptweb

import (
	"context"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

// Paid control expressions run exclusively inside the owned ChatGPT managed
// tab. They never inspect account information or access undocumented APIs.
func paidPickerPrelude() string {
	return fmt.Sprintf(`%s
%s
%s
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const label=el=>(el.getAttribute('aria-label')||el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
const disabled=el=>!!(el.disabled||el.closest('[aria-disabled="true"],[inert]')||el.getAttribute('data-disabled')==='true');
const modelControl=()=>{const buttons=controls();if(buttons.length!==1)throw new Error('model control unavailable or ambiguous');return buttons[0];};
const triggerClick=btn=>{
  try{btn.focus();}catch(_){}
  if(typeof PointerEvent!=='undefined'){try{btn.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true}));}catch(_){}}
  try{btn.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true}));}catch(_){}
  if(typeof PointerEvent!=='undefined'){try{btn.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,cancelable:true}));}catch(_){}}
  try{btn.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true}));}catch(_){}
  btn.click();
};
const sliderAttr=(el,name)=>el?(el.getAttribute(name)||el.closest('['+name+']')?.getAttribute(name)||el.querySelector('['+name+']')?.getAttribute(name)||''):'';
const sliderCandidates=menu=>{
  const levels=[
    '[role="slider"][aria-valuenow]',
    '[data-model-picker-power-slider] [aria-valuenow][aria-valuemin][aria-valuemax],[data-model-reasoning-effort-slider] [aria-valuenow][aria-valuemin][aria-valuemax]',
    '[data-model-picker-power-slider][aria-valuenow][aria-valuemin][aria-valuemax],[data-model-reasoning-effort-slider][aria-valuenow][aria-valuemin][aria-valuemax],[role="menuitem"][data-reasoning-slider][aria-valuenow][aria-valuemin][aria-valuemax]'
  ];
  for(const selector of levels){
    const matches=menu.matches?.(selector)?[menu]:[];
    const items=[...matches,...menu.querySelectorAll(selector)].filter(el=>{
      const owner=el.closest('[data-model-picker-power-slider],[data-model-reasoning-effort-slider]');
      const row=el.closest('[role="menuitem"][data-reasoning-slider]');
      return (owner&&visible(owner))||(row&&visible(row))||visible(el);
    });
    if(items.length)return items;
  }
  return [];
};
const sliderKeyTarget=slider=>{
  const row=slider.closest('[role="menuitem"][data-reasoning-slider]');
  return row&&visible(row)?row:slider;
};
const openPicker=async()=>{
  if(location.origin!=='https://chatgpt.com')throw new Error('model picker origin changed');
  if([...document.querySelectorAll(%s)].filter(visible).length!==1)throw new Error('composer count changed');
  let lastClick=0;
  const menu=await pollUI(()=>{
    const menus=knownPopovers();
    if(menus.length>1)return null;
    if(menus.length===1)return menus[0].closest('[role="menu"]')||menus[0];
    const button=modelControl();
    if(!expanded(button)&&Date.now()-lastClick>=600){
      lastClick=Date.now();
      triggerClick(button);
    }
    return null;
  },4000,uiPollControl);
  if(!menu)throw new Error('model picker unavailable or ambiguous');
  return menu;
};
const preferChatMode=async()=>{
  const editors=[...document.querySelectorAll(%s)].filter(visible);
  if(editors.length!==1)throw new Error('composer unavailable');
  const form=editors[0].closest('form');
  if(!form)throw new Error('composer form unavailable');
  const modeLists=[...document.querySelectorAll('[data-testid="composer-mode-switcher"],[data-chat-mode-switcher], [role="tablist"]')].filter(visible)
    .filter(el=>el.closest('form')===form||form.parentElement?.contains(el));
  const candidates=modeLists.filter(list=>{
    const options=[...list.querySelectorAll('button,[role="tab"],[role="radio"]')].filter(visible).map(label);
    return options.includes('Chat')&&options.includes('Work');
  });
  if(candidates.length>1)throw new Error('Chat/Work mode list ambiguous');
  if(candidates.length!==1)return;
  const list=candidates[0];
  const chat=[...list.querySelectorAll('button,[role="tab"],[role="radio"]')].filter(visible).filter(el=>label(el)==='Chat');
  const work=[...list.querySelectorAll('button,[role="tab"],[role="radio"]')].filter(visible).filter(el=>label(el)==='Work');
  if(chat.length!==1||work.length!==1)throw new Error('Chat/Work mode option ambiguous');
  const active=el=>el.getAttribute('aria-selected')==='true'||el.getAttribute('aria-checked')==='true'||el.getAttribute('data-state')==='active';
  if(active(work[0])&&!active(chat[0])){
    if(disabled(chat[0]))throw new Error('Chat mode disabled');
    chat[0].click();
    const verified=await pollUI(()=>{
    const refreshed=[...document.querySelectorAll('[data-testid="composer-mode-switcher"],[data-chat-mode-switcher], [role="tablist"]')].filter(visible)
      .filter(el=>el.closest('form')===form||form.parentElement?.contains(el));
    const chatNow=refreshed.flatMap(el=>[...el.querySelectorAll('button,[role="tab"],[role="radio"]')]).filter(visible).filter(el=>label(el)==='Chat');
    if(chatNow.length>1)throw new Error('Chat mode was not verified');
    return chatNow.length===1&&active(chatNow[0]);
    },650,uiPollInput);
    if(!verified)throw new Error('Chat mode was not verified');
  }
};`, visiblePrelude(), modelPopoverDetectionPrelude(), pagePollingPrelude(), jsString(ComposerSelector), jsString(ComposerSelector))
}

func inspectSelectedReasoningEffortExpression(effort EffortIntent) string {
	level := "medium"
	if effort == EffortHigh {
		level = "high"
	}
	return fmt.Sprintf(`/*codemcp:selected-effort-inspect*/(()=>{%s
const editors=[...document.querySelectorAll(%s)].filter(visible);
if(location.origin!=='https://chatgpt.com'||editors.length!==1)return {verified:false};
const form=editors[0].closest('form');
if(!form)return {verified:false};
const region=form.parentElement&&form.parentElement!==document.body?form.parentElement:form;
const controls=[...region.querySelectorAll('button[data-composer-navigation-target="reasoning"][data-selected-reasoning-effort]')].filter(visible);
if(controls.length!==1||!form.contains(controls[0])||controls[0].disabled)return {verified:false};
const marker=(controls[0].getAttribute('data-selected-reasoning-effort')||'').trim().toLowerCase();
if(!marker)return {verified:false};
const value=(controls[0].innerText||controls[0].textContent||'').replace(/\s+/g,' ').trim();
const selected=[...value.matchAll(/(?:^|\s)(Instant|Medium|High|Extra High)(?=\s|$)/gi)].map(m=>m[1].toLowerCase());
if(selected.length>1)return {verified:false};
const aliases={medium:'medium',standard:'medium',high:'high',extended:'high',xhigh:'extra high','extra-high':'extra high',extra_high:'extra high',instant:'instant'};
const canonical=aliases[marker]||'';
if(selected.length===1&&canonical&&selected[0]!==canonical)return {verified:false};
const actual=selected[0]||canonical,required=%s;
return {verified:actual==='high'||actual==='extra high'||required==='medium'&&actual==='medium'};
})()`, visiblePrelude(), jsString(ComposerSelector), jsString(level))
}

type selectedEffortSnapshot struct {
	Verified bool `json:"verified"`
}

func inspectSelectedReasoningEffort(ctx context.Context, tab browser.BrowserTab, effort EffortIntent) (bool, error) {
	var state selectedEffortSnapshot
	if err := tab.Evaluate(ctx, inspectSelectedReasoningEffortExpression(effort), &state); err != nil {
		return false, err
	}
	return state.Verified, nil
}

func preferChatModeExpression() string {
	return fmt.Sprintf(`/*codemcp:prefer-chat-mode*/(async()=>{%s
if(location.origin!=='https://chatgpt.com')throw new Error('Chat mode origin changed');
await preferChatMode();
return {verified:true};})()`, paidPickerPrelude())
}

func preferChatMode(ctx context.Context, tab browser.BrowserTab) error {
	var result struct {
		Verified bool `json:"verified"`
	}
	if err := tab.Evaluate(ctx, preferChatModeExpression(), &result); err != nil {
		return err
	}
	if !result.Verified {
		return fmt.Errorf("chat mode preference could not be verified")
	}
	return nil
}

type paidSliderSnapshot struct {
	Available   bool   `json:"available"`
	Minimum     string `json:"minimum"`
	Maximum     string `json:"maximum"`
	Step        string `json:"step"`
	Current     string `json:"current"`
	Description string `json:"description"`
	Error       string `json:"error,omitempty"`
}

func inspectPaidSliderExpression() string {
	return fmt.Sprintf(`/*codemcp:paid-slider-inspect*/(async()=>{%s
try{
  await openPicker();
  const found=await pollUI(()=>{
    const menus=knownPopovers();
    if(menus.length>1)return null;
    if(menus.length===0)return null;
    const menu=menus[0].closest('[role="menu"]')||menus[0];
    const sliders=sliderCandidates(menu);
    if(sliders.length>1)return {available:false};
    if(sliders.length===1){
      const slider=sliders[0];
      if(disabled(slider))return {available:false};
      return {available:true,minimum:sliderAttr(slider,'aria-valuemin'),maximum:sliderAttr(slider,'aria-valuemax'),
        step:sliderAttr(slider,'aria-valuestep')||sliderAttr(slider,'step')||sliderAttr(slider,'data-step'),
        current:sliderAttr(slider,'aria-valuenow'),description:(sliderAttr(slider,'aria-valuetext')||sliderAttr(slider,'aria-label')).slice(0,80)};
    }
    return null;
  },1500,uiPollControl);
  return found||{available:false};
}catch(err){
  return {available:false,error:String(err&&err.message||err)};
}
})()`, paidPickerPrelude())
}

func inspectPaidSlider(ctx context.Context, tab browser.BrowserTab) (paidSliderSnapshot, error) {
	var result paidSliderSnapshot
	if err := tab.Evaluate(ctx, inspectPaidSliderExpression(), &result); err != nil {
		return paidSliderSnapshot{}, err
	}
	return result, nil
}

type effortMenuSnapshot struct {
	Available     bool `json:"available"`
	Count         int  `json:"count"`
	Selected      int  `json:"selected"`
	RadioCount    int  `json:"radio_count"`
	ItemCount     int  `json:"item_count"`
	ComposerOwned bool `json:"composer_owned"`
}

func inspectEffortMenuExpression() string {
	return fmt.Sprintf(`/*codemcp:effort-menu-inspect*/(async()=>{%s
const button=modelControl();
const composer=[...document.querySelectorAll(%s)].filter(visible);
const form=composer.length===1?composer[0].closest('form'):null;
const region=form?.parentElement&&form.parentElement!==document.body?form.parentElement:form;
if(!region?.contains(button))return {available:false,composer_owned:false};
const menu=await openPicker();
const radio=[...menu.querySelectorAll('[role="menuitemradio"],[role="radio"],[role="option"]')].filter(visible);
const items=[...menu.querySelectorAll('[role="menuitem"]')].filter(visible);
const details={radio_count:radio.length,item_count:items.length,composer_owned:true};
if(menu.querySelector('[data-model-picker-view-toggle],[data-model-picker-power-slider],[data-model-reasoning-effort-slider],[data-reasoning-slider]'))return {available:false,...details};
if(sliderCandidates(menu).length)return {available:false,...details};
const entries=radio.length?radio:items.filter(el=>!el.hasAttribute('aria-haspopup'));
if(entries.length<2||entries.length>8||entries.some(disabled))return {available:false,...details};
const plainLabel=el=>(el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
const current=plainLabel(button);
const selected=el=>el.getAttribute('aria-checked')==='true'||el.getAttribute('aria-selected')==='true'||el.getAttribute('data-state')==='checked'||el.getAttribute('data-selected')==='true'||el.getAttribute('aria-current')==='true';
const checked=entries.map((el,i)=>(selected(el)||(current&&plainLabel(el)===current))?i:-1).filter(i=>i>=0);
if(checked.length>1||checked.length===0&&(radio.length||entries.length!==2))return {available:false,...details};
const descriptions=entries.map(plainLabel);
if(descriptions.some(text=>!text)||new Set(descriptions).size!==entries.length)return {available:false,...details};
return {available:true,count:entries.length,selected:checked.length?checked[0]:-1,...details};
})()`, paidPickerPrelude(), jsString(ComposerSelector))
}

func inspectEffortMenu(ctx context.Context, tab browser.BrowserTab) (effortMenuSnapshot, error) {
	var snapshot effortMenuSnapshot
	if err := tab.Evaluate(ctx, inspectEffortMenuExpression(), &snapshot); err != nil {
		return effortMenuSnapshot{}, err
	}
	return snapshot, nil
}

func selectEffortMenuExpression(count, target int) string {
	return fmt.Sprintf(`/*codemcp:effort-menu-select*/(async()=>{%s
const button=modelControl(),composer=[...document.querySelectorAll(%s)].filter(visible);
const form=composer.length===1?composer[0].closest('form'):null;
const region=form?.parentElement&&form.parentElement!==document.body?form.parentElement:form;
if(!region?.contains(button))throw new Error('effort control must belong to composer');
const plainLabel=el=>(el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
const selected=el=>el.getAttribute('aria-checked')==='true'||el.getAttribute('aria-selected')==='true'||el.getAttribute('data-state')==='checked'||el.getAttribute('data-selected')==='true'||el.getAttribute('aria-current')==='true';
const entries=menu=>{
  const radio=[...menu.querySelectorAll('[role="menuitemradio"],[role="radio"],[role="option"]')].filter(visible);
  return radio.length?radio:[...menu.querySelectorAll('[role="menuitem"]')].filter(visible).filter(el=>!el.hasAttribute('aria-haspopup'));
};
const menu=await openPicker(),options=entries(menu),count=%d,target=%d;
if(menu.querySelector('[data-model-picker-view-toggle],[data-model-picker-power-slider],[data-model-reasoning-effort-slider],[data-reasoning-slider]'))throw new Error('combined model and effort picker is not a selectable effort menu');
if(count<2||count>8||target<1||target>=count||options.length!==count||options.some(disabled))throw new Error('effort menu structure changed');
const current=plainLabel(button);
const checked=menu=>(entries(menu).map((el,i)=>(selected(el)||(current&&plainLabel(el)===current))?i:-1).filter(i=>i>=0));
const before=checked(menu);
const plain=options.every(el=>el.getAttribute('role')==='menuitem');
if(before.length>1||before.length===0&&(!plain||count!==2))throw new Error('effort menu selection ambiguous');
if(before.length===1&&before[0]===target)return {verified:true,changed:false};
const targetLabel=plainLabel(options[target]);
if(!targetLabel||options.some((el,i)=>i!==target&&plainLabel(el)===targetLabel))throw new Error('effort menu entries ambiguous');
options[target].click();
const deadline=Date.now()+1000;
while(Date.now()<deadline){
  const updated=plainLabel(modelControl());
  const changed=updated!==current;
  const labelMatch=updated&&targetLabel&&(targetLabel===updated||targetLabel.startsWith(updated+' '));
  if(plain&&changed&&labelMatch)return {verified:true,changed:true};
  const next=await openPicker();
  const refreshed=entries(next);
  if(refreshed.length!==count||refreshed.some(disabled))throw new Error('effort menu changed after selection');
  const triggerLabel=plainLabel(modelControl());
  const matches=refreshed.map((el,i)=>(selected(el)||(targetLabel&&triggerLabel&&(plainLabel(el)===targetLabel||plainLabel(el).startsWith(triggerLabel+' '))&&i===target))?i:-1).filter(i=>i>=0);
  if(matches.length===1&&matches[0]===target)return {verified:true,changed:true};
  if(matches.length>1)throw new Error('effort menu selection ambiguous');
  await sleep(uiPollControl);
}
throw new Error('effort menu selection not verified');
})()`, paidPickerPrelude(), jsString(ComposerSelector), count, target)
}

func selectEffortMenu(ctx context.Context, tab browser.BrowserTab, effort EffortIntent) (sliderAdjustmentResult, effortMenuSnapshot, error) {
	state, err := inspectEffortMenu(ctx, tab)
	if err != nil || !state.Available {
		return sliderAdjustmentResult{}, state, fmt.Errorf("composer effort menu unavailable")
	}
	target := state.Count / 2
	if effort == EffortHigh {
		target = state.Count - 1
	}
	var result sliderAdjustmentResult
	if err := tab.Evaluate(ctx, selectEffortMenuExpression(state.Count, target), &result); err != nil {
		return sliderAdjustmentResult{}, state, err
	}
	if !result.Verified {
		return sliderAdjustmentResult{}, state, fmt.Errorf("composer effort menu choice was not verified")
	}
	return result, state, nil
}

type sliderAdjustmentResult struct {
	Verified bool `json:"verified"`
	Changed  bool `json:"changed"`
}

type focusedPaidSlider struct {
	Focused bool   `json:"focused"`
	Current string `json:"current"`
	Minimum string `json:"minimum"`
	Maximum string `json:"maximum"`
}

func focusPaidSliderExpression() string {
	return fmt.Sprintf(`/*codemcp:paid-slider-focus*/(async()=>{%s
const menu=await openPicker();
const sliders=sliderCandidates(menu);
if(sliders.length!==1||disabled(sliders[0]))throw new Error('slider unavailable or ambiguous');
const slider=sliders[0];
const keyTarget=sliderKeyTarget(slider);
if(!keyTarget.hasAttribute('tabindex'))keyTarget.setAttribute('tabindex','-1');
keyTarget.focus();
return {focused:Boolean(document.activeElement&&(document.activeElement===keyTarget||keyTarget.contains(document.activeElement))),current:sliderAttr(slider,'aria-valuenow'),minimum:sliderAttr(slider,'aria-valuemin'),maximum:sliderAttr(slider,'aria-valuemax')};
})()`, paidPickerPrelude())
}

func adjustPaidSliderNative(ctx context.Context, tab browser.BrowserTab, keyboard browser.KeyboardInputTab, target float64, ticks []float64) (sliderAdjustmentResult, error) {
	indexOf := func(raw string) int {
		value, err := strconv.ParseFloat(raw, 64)
		if err != nil {
			return -1
		}
		for index, tick := range ticks {
			if math.Abs(value-tick) < 1e-7 {
				return index
			}
		}
		return -1
	}
	var focus focusedPaidSlider
	if err := tab.Evaluate(ctx, focusPaidSliderExpression(), &focus); err != nil {
		return sliderAdjustmentResult{}, err
	}
	if !focus.Focused || indexOf(focus.Minimum) != 0 || indexOf(focus.Maximum) != len(ticks)-1 {
		return sliderAdjustmentResult{}, fmt.Errorf("paid slider focus or bounds could not be verified")
	}
	current := indexOf(focus.Current)
	targetIndex := -1
	for index, tick := range ticks {
		if math.Abs(tick-target) < 1e-7 {
			targetIndex = index
			break
		}
	}
	if current < 0 || targetIndex < 0 {
		return sliderAdjustmentResult{}, fmt.Errorf("paid slider tick is unknown")
	}
	changed := false
	for current != targetIndex {
		key, expected := "ArrowRight", current+1
		if targetIndex < current {
			key, expected = "ArrowLeft", current-1
		}
		if err := keyboard.PressKey(ctx, key); err != nil {
			return sliderAdjustmentResult{}, err
		}
		err := pollUI(ctx, 550*time.Millisecond, uiPollInputInterval, func(pollCtx context.Context) (bool, error) {
			observed, err := inspectPaidSlider(pollCtx, tab)
			if err != nil || !observed.Available || indexOf(observed.Minimum) != 0 || indexOf(observed.Maximum) != len(ticks)-1 {
				return false, fmt.Errorf("native paid slider state could not be verified")
			}
			next := indexOf(observed.Current)
			if next == expected {
				return true, nil
			}
			if next != current {
				return false, fmt.Errorf("native paid slider step moved unexpectedly")
			}
			return false, nil
		})
		if err != nil {
			return sliderAdjustmentResult{}, fmt.Errorf("native paid slider step could not be verified: %w", err)
		}
		changed = true
		current = expected
		if current != targetIndex {
			focus = focusedPaidSlider{}
			if err := tab.Evaluate(ctx, focusPaidSliderExpression(), &focus); err != nil || !focus.Focused || indexOf(focus.Current) != current {
				return sliderAdjustmentResult{}, fmt.Errorf("paid slider lost focus between steps")
			}
		}
	}
	return sliderAdjustmentResult{Verified: true, Changed: changed}, nil
}

func adjustPaidSliderExpression(target float64, ticks []float64) string {
	// The numeric tick sequence was checked by sliderTicks and effortSliderTarget.
	// Copy only bounded numeric arguments into browser JavaScript, never task text.
	values := make([]string, len(ticks))
	for index, tick := range ticks {
		values[index] = strconv.FormatFloat(tick, 'g', -1, 64)
	}
	return fmt.Sprintf(`/*codemcp:paid-slider-set*/(async()=>{%s
const started=Date.now(),maxActionMillis=1350;
const ticks=[%s],target=%s;
const menu=await openPicker();
const locate=()=>{
  const menus=knownPopovers();
  if(menus.length!==1)throw new Error('slider picker lost during selection');
  const root=menus[0].closest('[role="menu"]')||menus[0];
  const items=sliderCandidates(root);
  if(items.length!==1||disabled(items[0]))throw new Error('slider unavailable or ambiguous');
  return items[0];
};
const matchingIndex=value=>ticks.findIndex(tick=>Math.abs(tick-value)<0.000001);
let slider=locate();
const min=Number(sliderAttr(slider,'aria-valuemin')),max=Number(sliderAttr(slider,'aria-valuemax'));
if(Math.abs(min-ticks[0])>0.000001||Math.abs(max-ticks[ticks.length-1])>0.000001)throw new Error('slider bounds changed');
let currentIndex=matchingIndex(Number(sliderAttr(slider,'aria-valuenow')));
const targetIndex=matchingIndex(target);
if(currentIndex<0||targetIndex<0)throw new Error('slider ticks ambiguous');
if(currentIndex===targetIndex)return {verified:true,changed:false};
const beforeLabel=sliderAttr(slider,'aria-valuetext')||sliderAttr(slider,'aria-label');
const key=targetIndex>currentIndex?'ArrowRight':'ArrowLeft';
const steps=Math.abs(targetIndex-currentIndex);
for(let index=0;index<steps;index++){
  // Keep all asynchronous page-side input bounded *below* the native/CDP
  // Evaluate deadline; do not continue clicking after Go has soft-skipped.
  if(Date.now()-started>maxActionMillis)throw new Error('slider adjustment timed out');
  slider=locate();
  const keyTarget=sliderKeyTarget(slider);
  if(!keyTarget.hasAttribute('tabindex'))keyTarget.setAttribute('tabindex','-1');
  keyTarget.focus();
  keyTarget.dispatchEvent(new KeyboardEvent('keydown',{key,code:key,bubbles:true,cancelable:true}));
  const advanced=await pollUI(()=>{
    if(Date.now()-started>maxActionMillis)throw new Error('slider adjustment timed out');
    slider=locate();
    const next=matchingIndex(Number(sliderAttr(slider,'aria-valuenow')));
    if(next===currentIndex+Math.sign(targetIndex-currentIndex)){currentIndex=next;return true;}
    if(next!==currentIndex)throw new Error('slider moved unexpectedly');
    return false;
  },300,50);
  if(!advanced)throw new Error('slider keyboard control unavailable');
}
slider=locate();
const finalValue=Number(sliderAttr(slider,'aria-valuenow'));
const finalLabel=sliderAttr(slider,'aria-valuetext')||sliderAttr(slider,'aria-label');
if(matchingIndex(finalValue)!==targetIndex)throw new Error('slider effort not verified');
// ARIA text may legitimately repeat across adjacent numeric ticks on a
// longer scale. Verify that the label remains exposed, not that it is unique.
if(beforeLabel&&!finalLabel)throw new Error('slider effort label disappeared');
return {verified:true,changed:true};
})()`, paidPickerPrelude(), strings.Join(values, ","), strconv.FormatFloat(target, 'g', -1, 64))
}

func adjustPaidSlider(ctx context.Context, tab browser.BrowserTab, target float64, ticks []float64) (sliderAdjustmentResult, error) {
	if keyboard, ok := tab.(browser.KeyboardInputTab); ok {
		return adjustPaidSliderNative(ctx, tab, keyboard, target, ticks)
	}
	var result sliderAdjustmentResult
	if err := tab.Evaluate(ctx, adjustPaidSliderExpression(target, ticks), &result); err != nil {
		return sliderAdjustmentResult{}, err
	}
	if !result.Verified {
		return sliderAdjustmentResult{}, fmt.Errorf("slider adjustment verification unavailable")
	}
	return result, nil
}
