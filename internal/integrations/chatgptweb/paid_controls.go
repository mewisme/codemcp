package chatgptweb

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

// Paid control expressions run exclusively inside the owned ChatGPT managed
// tab. They never inspect account information or access undocumented APIs.
func paidPickerPrelude() string {
	return fmt.Sprintf(`%s
%s
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const rows=menu=>[...menu.querySelectorAll(%s)].filter(visible);
const label=el=>(el.getAttribute('aria-label')||el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
const disabled=el=>!!(el.disabled||el.closest('[aria-disabled="true"],[inert]')||el.getAttribute('data-disabled')==='true');
const modelRow=el=>!!label(el)&&!disabled(el)&&!el.closest('[role="heading"]')&&!/^(latest|models|model|select model|recommended|other models)$/i.test(label(el));
const modelControl=()=>{const buttons=controls();if(buttons.length!==1)throw new Error('model control unavailable or ambiguous');return buttons[0];};
const openPicker=async()=>{
  if(location.origin!=='https://chatgpt.com')throw new Error('model picker origin changed');
  if([...document.querySelectorAll(%s)].filter(visible).length!==1)throw new Error('composer count changed');
  const button=modelControl();
  if(!expanded(button)&&knownPopovers().length===0)button.click();
  const until=Date.now()+1000;
  while(true){
    const menus=knownPopovers();
    if(menus.length===1)return menus[0].closest('[role="menu"]')||menus[0];
    if(menus.length>1||Date.now()>=until)throw new Error('model picker unavailable or ambiguous');
    await sleep(70);
  }
};
const openModelView=async()=>{
  let menu=await openPicker();
  const toggles=[...menu.querySelectorAll('[data-model-picker-view-toggle],[role="menuitem"][aria-expanded]')].filter(visible)
    .filter(el=>!disabled(el))
    .filter(el=>el.hasAttribute('data-model-picker-view-toggle')||/^select model$/i.test(label(el)));
  if(toggles.length>1)throw new Error('model view toggle ambiguous');
  if(toggles.length===1){
    const toggle=toggles[0];
    if(toggle.getAttribute('aria-expanded')!=='true'&&toggle.getAttribute('data-state')!=='open'){
      toggle.click();
      await sleep(80);
      menu=await openPicker();
    }
  }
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
    chat[0].click();await sleep(90);
    const refreshed=[...document.querySelectorAll('[data-testid="composer-mode-switcher"],[data-chat-mode-switcher], [role="tablist"]')].filter(visible)
      .filter(el=>el.closest('form')===form||form.parentElement?.contains(el));
    const chatNow=refreshed.flatMap(el=>[...el.querySelectorAll('button,[role="tab"],[role="radio"]')]).filter(visible).filter(el=>label(el)==='Chat');
    if(chatNow.length!==1||!active(chatNow[0]))throw new Error('Chat mode was not verified');
  }
};`, visiblePrelude(), modelPopoverDetectionPrelude(), jsString(ModelItemSelector), jsString(ComposerSelector), jsString(ComposerSelector))
}

type autoModelSelectionResult struct {
	Selected bool   `json:"selected"`
	Changed  bool   `json:"changed"`
	Reason   string `json:"reason"`
}

func autoModelSelectionExpression() string {
	return fmt.Sprintf(`/*codemcp:auto-model*/(async()=>{%s
if(location.origin!=='https://chatgpt.com')throw new Error('automatic model origin changed');
await preferChatMode();
let menu=await openModelView();
let selectable=rows(menu).filter(modelRow);
if(selectable.length===0)return {selected:false,changed:false,reason:'no_selectable_model'};
const first=selectable[0];
const requestedName=label(first).slice(0,100);
if(first.getAttribute('aria-checked')==='true')return {selected:true,changed:false,reason:'already_selected'};
first.click();
await sleep(110);
menu=await openModelView();
selectable=rows(menu).filter(modelRow);
const matches=selectable.filter(el=>label(el)===requestedName);
if(matches.length!==1||matches[0].getAttribute('aria-checked')!=='true')throw new Error('auto model choice not verified');
return {selected:true,changed:true,reason:'model_verified'};
})()`, paidPickerPrelude())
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

func selectAutomaticModel(ctx context.Context, tab browser.BrowserTab) (autoModelSelectionResult, error) {
	var result autoModelSelectionResult
	if err := tab.Evaluate(ctx, autoModelSelectionExpression(), &result); err != nil {
		return autoModelSelectionResult{}, err
	}
	return result, nil
}

type paidSliderSnapshot struct {
	Available   bool   `json:"available"`
	Minimum     string `json:"minimum"`
	Maximum     string `json:"maximum"`
	Step        string `json:"step"`
	Current     string `json:"current"`
	Description string `json:"description"`
}

func inspectPaidSliderExpression() string {
	return fmt.Sprintf(`/*codemcp:paid-slider-inspect*/(async()=>{%s
await openPicker();
const until=Date.now()+700;
while(true){
  const menus=knownPopovers();
  if(menus.length!==1)throw new Error('model picker changed during slider inspection');
  const menu=menus[0].closest('[role="menu"]')||menus[0];
  const sliders=[...menu.querySelectorAll('[role="slider"][aria-valuenow]')].filter(visible);
  if(sliders.length>1)return {available:false};
  if(sliders.length===1){
    const slider=sliders[0];
    if(disabled(slider))return {available:false};
    return {available:true,minimum:slider.getAttribute('aria-valuemin')||'',maximum:slider.getAttribute('aria-valuemax')||'',
      step:slider.getAttribute('aria-valuestep')||slider.getAttribute('step')||slider.getAttribute('data-step')||'',
      current:slider.getAttribute('aria-valuenow')||'',description:(slider.getAttribute('aria-valuetext')||'').slice(0,80)};
  }
  if(Date.now()>=until)return {available:false};
  await sleep(70);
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

type sliderAdjustmentResult struct {
	Verified bool `json:"verified"`
	Changed  bool `json:"changed"`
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
  const items=[...root.querySelectorAll('[role="slider"][aria-valuenow]')].filter(visible);
  if(items.length!==1||disabled(items[0]))throw new Error('slider unavailable or ambiguous');
  return items[0];
};
const matchingIndex=value=>ticks.findIndex(tick=>Math.abs(tick-value)<0.000001);
let slider=locate();
const min=Number(slider.getAttribute('aria-valuemin')),max=Number(slider.getAttribute('aria-valuemax'));
if(Math.abs(min-ticks[0])>0.000001||Math.abs(max-ticks[ticks.length-1])>0.000001)throw new Error('slider bounds changed');
let currentIndex=matchingIndex(Number(slider.getAttribute('aria-valuenow')));
const targetIndex=matchingIndex(target);
if(currentIndex<0||targetIndex<0)throw new Error('slider ticks ambiguous');
if(currentIndex===targetIndex)return {verified:true,changed:false};
const beforeLabel=slider.getAttribute('aria-valuetext')||'';
const key=targetIndex>currentIndex?'ArrowRight':'ArrowLeft';
const steps=Math.abs(targetIndex-currentIndex);
for(let index=0;index<steps;index++){
  // Keep all asynchronous page-side input bounded *below* the native/CDP
  // Evaluate deadline; do not continue clicking after Go has soft-skipped.
  if(Date.now()-started>maxActionMillis)throw new Error('slider adjustment timed out');
  slider=locate();
  slider.focus();
  slider.dispatchEvent(new KeyboardEvent('keydown',{key,code:key,bubbles:true,cancelable:true}));
  let advanced=false;
  for(let retry=0;retry<5;retry++){
    await sleep(35);
    if(Date.now()-started>maxActionMillis)throw new Error('slider adjustment timed out');
    slider=locate();
    const next=matchingIndex(Number(slider.getAttribute('aria-valuenow')));
    if(next===currentIndex+Math.sign(targetIndex-currentIndex)){currentIndex=next;advanced=true;break;}
    if(next!==currentIndex)throw new Error('slider moved unexpectedly');
  }
  if(!advanced)throw new Error('slider keyboard control unavailable');
}
slider=locate();
const finalValue=Number(slider.getAttribute('aria-valuenow'));
const finalLabel=slider.getAttribute('aria-valuetext')||'';
if(matchingIndex(finalValue)!==targetIndex)throw new Error('slider effort not verified');
// ARIA text may legitimately repeat across adjacent numeric ticks on a
// longer scale. Verify that the label remains exposed, not that it is unique.
if(beforeLabel&&!finalLabel)throw new Error('slider effort label disappeared');
return {verified:true,changed:true};
})()`, paidPickerPrelude(), strings.Join(values, ","), strconv.FormatFloat(target, 'g', -1, 64))
}

func adjustPaidSlider(ctx context.Context, tab browser.BrowserTab, target float64, ticks []float64) (sliderAdjustmentResult, error) {
	var result sliderAdjustmentResult
	if err := tab.Evaluate(ctx, adjustPaidSliderExpression(target, ticks), &result); err != nil {
		return sliderAdjustmentResult{}, err
	}
	if !result.Verified {
		return sliderAdjustmentResult{}, fmt.Errorf("slider adjustment verification unavailable")
	}
	return result, nil
}
