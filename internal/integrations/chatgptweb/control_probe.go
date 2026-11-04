package chatgptweb

import (
	"context"
	"fmt"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

// controlCapabilities is a bounded, read-only description of supported UI controls.
// It intentionally excludes page HTML, account details, and arbitrary dialog text.
type controlCapabilities struct {
	Origin                string            `json:"origin"`
	ComposerCount         int               `json:"composer_count"`
	ComposerButtons       int               `json:"composer_buttons"`
	ComposerPopupButtons  int               `json:"composer_popup_buttons"`
	ComposerTextButtons   int               `json:"composer_text_buttons"`
	ComposerEffortButtons int               `json:"composer_effort_buttons"`
	ModelControlCount     int               `json:"model_control_count"`
	ModelMenuCount        int               `json:"model_menu_count"`
	NestedModelPicker     bool              `json:"nested_model_picker"`
	ModelPickerView       string            `json:"model_picker_view"`
	ModelRows             []modelCapability `json:"model_rows"`
	ThinkControlCount     int               `json:"think_control_count"`
	ThinkPressed          *bool             `json:"think_pressed,omitempty"`
	SliderCount           int               `json:"slider_count"`
	SliderValue           string            `json:"slider_value"`
	SliderMinimum         string            `json:"slider_minimum"`
	SliderMaximum         string            `json:"slider_maximum"`
	SliderDescription     string            `json:"slider_description"`
	OnboardingVisible     bool              `json:"onboarding_visible"`
}

type modelCapability struct {
	Name     string `json:"name"`
	Disabled bool   `json:"disabled"`
	Selected bool   `json:"selected"`
}

// The same expression is passed through browser.BrowserTab.Evaluate for both
// owned CDP tabs and native Desktop surfaces. No clicks or mutations occur.
func controlProbeExpression() string {
	return fmt.Sprintf(`/*codemcp:control-probe*/(()=>{%s
const query=(root,selector)=>[...root.querySelectorAll(selector)].filter(visible);
const label=el=>(el.getAttribute('aria-label')||el.innerText||el.textContent||'').replace(/\s+/g,' ').trim().slice(0,100);
const disabled=el=>Boolean(el.disabled||el.closest('[aria-disabled="true"],[inert]')||el.getAttribute('data-disabled')==='true');
const composers=query(document,%s);
const out={origin:location.origin,composer_count:composers.length,model_control_count:0,model_menu_count:0,nested_model_picker:false,model_picker_view:'',model_rows:[],think_control_count:0,slider_count:0,slider_value:'',slider_minimum:'',slider_maximum:'',slider_description:'',onboarding_visible:false};
if(composers.length!==1)return out;
const form=composers[0].closest('form');
if(!form)return out;
const buttons=query(form,'button');
out.composer_buttons=buttons.length;
out.composer_popup_buttons=buttons.filter(el=>['menu','listbox'].includes(el.getAttribute('aria-haspopup'))||el.hasAttribute('aria-expanded')).length;
out.composer_text_buttons=buttons.filter(el=>((el.innerText||el.textContent||'').trim().length>0)).length;
const region=form.parentElement&&form.parentElement!==document.body?form.parentElement:form;
const special=query(region,'button[data-composer-navigation-target="reasoning"],button[data-testid*="effort"],button[data-testid*="thinking"],button[data-testid*="intelligence"],button[aria-label*="effort" i],button[aria-label*="thinking" i]');
out.composer_effort_buttons=special.length;
const popup=query(region,'button[aria-haspopup="menu"],button[aria-haspopup="listbox"],button[aria-expanded]')
  .filter(el=>!disabled(el)&&((el.innerText||el.textContent||'').trim().length>0));
const global=query(document,'button[aria-label="Select ChatGPT model"],button[data-testid="model-switcher-dropdown-button"]');
const controls=special.length?special:(popup.length?popup:global);
out.model_control_count=controls.length;
const menus=query(document,%s).filter(el=>query(el,%s).length>0||query(el,%s).length>0||query(el,%s).length>0||query(el,'[role="radio"],[role="option"],[role="menuitem"]').length>0);
const deepest=menus.filter(el=>!menus.some(other=>other!==el&&el.contains(other)));
out.model_menu_count=deepest.length;
if(deepest.length===1){
  const menu=deepest[0];
  const view=menu.closest('[data-model-picker-view]')||menu.querySelector('[data-model-picker-view]');
  out.model_picker_view=(view?.getAttribute('data-model-picker-view')||'').slice(0,24);
  out.nested_model_picker=query(menu,%s).some(el=>/select model/i.test(label(el))||el.hasAttribute('data-model-picker-view-toggle'));
  out.model_rows=query(menu,%s).slice(0,24).map(el=>({name:label(el),disabled:disabled(el),selected:el.getAttribute('aria-checked')==='true'}));
  const sliders=query(menu,%s);
  out.slider_count=sliders.length;
  if(sliders.length===1){const slider=sliders[0];out.slider_value=(slider.getAttribute('aria-valuenow')||'').slice(0,24);out.slider_minimum=(slider.getAttribute('aria-valuemin')||'').slice(0,24);out.slider_maximum=(slider.getAttribute('aria-valuemax')||'').slice(0,24);out.slider_description=(slider.getAttribute('aria-valuetext')||'').slice(0,80);}
}
const think=query(form,%s).filter(el=>/^think$/i.test(label(el))||el.getAttribute('data-testid')==='think-button');
out.think_control_count=think.length;
if(think.length===1){const value=think[0].getAttribute('aria-pressed')??think[0].getAttribute('aria-checked');if(value==='true'||value==='false')out.think_pressed=value==='true';}
const onboarding=query(document,'[role="dialog"]').filter(el=>{const text=(el.innerText||el.textContent||'').replace(/\s+/g,' ');return /Not in history/i.test(text)&&/No model training/i.test(text)&&/Memory off/i.test(text);});
out.onboarding_visible=onboarding.length===1&&query(onboarding[0],'button').some(el=>label(el)==='Continue');
return out;})()`,
		visiblePrelude(), jsString(ComposerSelector),
		jsString(ModelMenuSelector), jsString(ModelItemSelector), jsString(ModelViewToggleSelector),
		jsString(EffortSliderSelector), jsString(ModelViewToggleSelector),
		jsString(ModelItemSelector), jsString(EffortSliderSelector), jsString(ThinkControlSelector))
}

func inspectControlCapabilities(ctx context.Context, tab browser.BrowserTab) (controlCapabilities, error) {
	var capabilities controlCapabilities
	if err := tab.Evaluate(ctx, controlProbeExpression(), &capabilities); err != nil {
		return controlCapabilities{}, err
	}
	return capabilities, nil
}
