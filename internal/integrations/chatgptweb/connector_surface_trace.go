package chatgptweb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

type ConnectorSurfaceTrace struct {
	TemporaryChat        bool `json:"temporary_chat"`
	ComposerEmpty        bool `json:"composer_empty"`
	Generating           bool `json:"generating"`
	DialogCount          int  `json:"dialog_count"`
	ComposerCount        int  `json:"composer_count"`
	ComposerFocused      bool `json:"composer_focused"`
	AtTrigger            bool `json:"at_trigger"`
	MentionMenuCount     int  `json:"mention_menu_count"`
	PluginSectionCount   int  `json:"plugin_section_count"`
	PluginItemCount      int  `json:"plugin_item_count"`
	MatchingPluginCount  int  `json:"matching_plugin_count"`
	StructuredMentions   int  `json:"structured_mentions"`
	ModelTriggerCount    int  `json:"model_trigger_count"`
	ModelTriggerExpanded int  `json:"model_trigger_expanded"`
	ModelPopoverCount    int  `json:"model_popover_count"`
	VisibleSliderCount   int  `json:"visible_slider_count"`
	EffortOptionCount    int  `json:"effort_option_count"`
	PlusButtonCount      int  `json:"plus_button_count"`
	PickerMenuItemCount  int  `json:"picker_menu_item_count"`
	PickerButtonCount    int  `json:"picker_button_count"`
	PickerViewToggles    int  `json:"picker_view_toggles"`
	PickerSliderOwners   int  `json:"picker_slider_owners"`
	PickerReasoningRows  int  `json:"picker_reasoning_rows"`
	PickerReasoningKeys  int  `json:"picker_reasoning_keys"`
	PickerNumericRows    int  `json:"picker_numeric_rows"`
	PickerNumericNodes   int  `json:"picker_numeric_nodes"`
	PickerRangeInputs    int  `json:"picker_range_inputs"`
	PickerHiddenThumbs   int  `json:"picker_hidden_thumbs"`
	PickerPowerRegions   int  `json:"picker_power_regions"`
	PickerPowerNumeric   int  `json:"picker_power_numeric"`
	PickerEffortLabels   int  `json:"picker_effort_labels"`
	PickerToggleExpanded int  `json:"picker_toggle_expanded"`
}

func (trace ConnectorSurfaceTrace) Summary() string {
	return fmt.Sprintf("composer=%d focused=%t at=%t menus=%d sections=%d items=%d matching=%d mentions=%d model_triggers=%d expanded=%d popovers=%d sliders=%d effort_options=%d plus_buttons=%d menuitems=%d buttons=%d view_toggles=%d slider_owners=%d reasoning_rows=%d reasoning_keys=%d numeric_rows=%d numeric_nodes=%d range_inputs=%d hidden_thumbs=%d power_regions=%d power_numeric=%d effort_labels=%d toggles_expanded=%d",
		trace.ComposerCount, trace.ComposerFocused, trace.AtTrigger, trace.MentionMenuCount,
		trace.PluginSectionCount, trace.PluginItemCount, trace.MatchingPluginCount, trace.StructuredMentions,
		trace.ModelTriggerCount, trace.ModelTriggerExpanded, trace.ModelPopoverCount,
		trace.VisibleSliderCount, trace.EffortOptionCount, trace.PlusButtonCount,
		trace.PickerMenuItemCount, trace.PickerButtonCount, trace.PickerViewToggles, trace.PickerSliderOwners,
		trace.PickerReasoningRows, trace.PickerReasoningKeys, trace.PickerNumericRows, trace.PickerNumericNodes,
		trace.PickerRangeInputs, trace.PickerHiddenThumbs, trace.PickerPowerRegions, trace.PickerPowerNumeric,
		trace.PickerEffortLabels, trace.PickerToggleExpanded)
}

// Trace the exact leased surface that the subagent driver uses for its turns.
func (driver *Driver) TraceConnectorSurface(ctx context.Context, connectorNames []string) (ConnectorSurfaceTrace, error) {
	if driver == nil || driver.tab == nil {
		return ConnectorSurfaceTrace{}, errors.New("connector trace requires an active agent surface")
	}
	names := make([]string, 0, len(connectorNames))
	for _, name := range connectorNames {
		if name = strings.TrimSpace(name); name != "" {
			names = append(names, name)
		}
	}
	encoded, err := json.Marshal(names)
	if err != nil {
		return ConnectorSurfaceTrace{}, err
	}
	expression := fmt.Sprintf(`/*codemcp:connector-surface-trace*/(()=>{%s
%s
if(location.origin!=='https://chatgpt.com')throw new Error('connector trace requires ChatGPT origin');
const names=%s,canon=s=>(s||'').trim().replace(/\s+/g,' ').replace(/^@/,'').toLocaleLowerCase();
const targets=new Set(names.map(canon));
const composers=[...document.querySelectorAll(%s)].filter(visible);
const c=composers.length===1?composers[0]:null;
const temporary=location.pathname==='/'&&new URLSearchParams(location.search).get('temporary-chat')==='true';
const menus=[...document.querySelectorAll('[data-composer-overlay-floating-ui="true"] [data-mention-list-scroll-area],[data-mention-list-scroll-area],[data-composer-overlay-floating-ui="true"]')].filter(visible);
const pluginSections=menus.flatMap(menu=>[...menu.querySelectorAll('[data-mention-section-id="plugins"]')].filter(visible));
const sections=pluginSections.length?pluginSections:menus.flatMap(menu=>[...menu.querySelectorAll('[data-mention-section-id],[data-mention-section-items]')].filter(visible));
const items=sections.flatMap(section=>[...section.querySelectorAll('[data-mention-section-items] > button,[data-mention-section-items] > [role="option"],[data-mention-section-items] > [role="menuitem"],button[data-list-navigation-item="true"]')]).filter(visible);
const label=item=>{
 const row=item.querySelector('[data-menu-row-content]')||item;
 const specific=row.querySelector('[data-menu-item-label],[data-menu-row-title],span.truncate,[class*="truncate"]');
 if(specific&&(specific.textContent||'').trim().length>0)return specific.textContent.trim();
 const textSpan=[...row.querySelectorAll('span')].find(s=>(s.textContent||'').trim().length>0);
 if(textSpan)return textSpan.textContent.trim();
 return (item.getAttribute('aria-label')||item.innerText||item.textContent||'').trim();
};
const tokens=c?[...c.querySelectorAll(%s)].filter(token=>
 [token.getAttribute('app-mention-display-name'),token.getAttribute('data-keyword'),token.getAttribute('aria-label')].some(value=>value!==null&&targets.has(canon(value)))):[];
const triggers=controls(),popovers=knownPopovers();
const reasoningRows=popovers.flatMap(menu=>[...menu.querySelectorAll('[data-reasoning-slider]')].filter(visible));
const powerRegions=popovers.flatMap(menu=>[...menu.querySelectorAll('[data-model-picker-power-slider],[data-model-reasoning-effort-slider]')].filter(visible));
const numeric=el=>el.hasAttribute('aria-valuenow')&&el.hasAttribute('aria-valuemin')&&el.hasAttribute('aria-valuemax');
const labelledEffort=el=>/^(instant|thinking|medium|high|extended|standard|low|fast|slow)$/i.test((el.getAttribute('aria-label')||el.textContent||'').replace(/\s+/g,' ').trim());
const form=c?.closest('form'),plusButtons=form?[...form.querySelectorAll('button[data-testid="composer-plus-btn"],button[data-testid="composer-plus-button"],button[aria-label="Add files and more"],button[aria-label="Add files and tools"]')].filter(visible):[];
const cleanText=s=>(s||'').replace(/[\u200B-\u200D\uFEFF\u00A0]/g,'').trim();
const isMatchingItem=item=>{
 const l=canon(label(item));if(targets.has(l))return true;
 const a=canon(item.getAttribute('aria-label')||'');if(targets.has(a))return true;
 const full=canon(item.innerText||item.textContent||'');
 for(const t of targets){if(full===t||full.startsWith(t+' ')||full.startsWith(t+'\n'))return true;}
 return false;
};
return {temporary_chat:temporary,composer_empty:!!c&&cleanText(c.innerText||c.textContent)==='',generating:!!document.querySelector('[data-testid="stop-button"]'),
dialog_count:[...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(visible).length,
composer_count:composers.length,composer_focused:!!c&&(document.activeElement===c||c.contains(document.activeElement)),
at_trigger:!!c&&(cleanText(c.innerText||c.textContent)==='@'||cleanText(c.innerText||c.textContent).startsWith('@')),mention_menu_count:menus.length,
plugin_section_count:sections.length,plugin_item_count:items.length,
matching_plugin_count:items.filter(isMatchingItem).length,structured_mentions:tokens.length,
model_trigger_count:triggers.length,model_trigger_expanded:triggers.filter(expanded).length,
model_popover_count:popovers.length,visible_slider_count:[...document.querySelectorAll('[role="slider"][aria-valuenow]')].filter(visible).length,
effort_option_count:popovers.flatMap(menu=>[...menu.querySelectorAll('[role="menuitemradio"],[role="radio"],[role="option"]')].filter(visible)).length,
plus_button_count:plusButtons.length,
picker_menu_item_count:popovers.flatMap(menu=>[...menu.querySelectorAll('[role="menuitem"]')].filter(visible)).length,
picker_button_count:popovers.flatMap(menu=>[...menu.querySelectorAll('button')].filter(visible)).length,
picker_view_toggles:popovers.flatMap(menu=>[...menu.querySelectorAll('[data-model-picker-view-toggle],[role="menuitem"][aria-haspopup="menu"],[role="menuitem"][aria-expanded]')].filter(visible)).length,
picker_slider_owners:popovers.flatMap(menu=>[...menu.querySelectorAll('[data-model-picker-power-slider],[data-reasoning-slider]')].filter(visible)).length,
picker_reasoning_rows:reasoningRows.length,
picker_reasoning_keys:reasoningRows.filter(el=>(el.getAttribute('aria-keyshortcuts')||'').includes('ArrowRight')).length,
picker_numeric_rows:reasoningRows.filter(numeric).length,
picker_numeric_nodes:popovers.flatMap(menu=>[...menu.querySelectorAll('[aria-valuenow]')]).length,
picker_range_inputs:popovers.flatMap(menu=>[...menu.querySelectorAll('input[type="range"]')]).length,
picker_hidden_thumbs:popovers.flatMap(menu=>[...menu.querySelectorAll('[role="slider"]')]).length,
picker_power_regions:powerRegions.length,
picker_power_numeric:powerRegions.filter(el=>numeric(el)||[...el.querySelectorAll('[aria-valuenow],input[type="range"]')].length>0).length,
picker_effort_labels:popovers.flatMap(menu=>[...menu.querySelectorAll('[role="menuitem"],[role="menuitemradio"]')].filter(visible)).filter(labelledEffort).length,
picker_toggle_expanded:popovers.flatMap(menu=>[...menu.querySelectorAll('[data-model-picker-view-toggle]')].filter(visible)).filter(expanded).length};
})()`, visiblePrelude(), modelPopoverDetectionPrelude(), string(encoded), jsString(ComposerSelector), jsString(ConnectorMentionSelector))
	var result ConnectorSurfaceTrace
	if err := driver.tab.Evaluate(ctx, expression, &result); err != nil {
		return ConnectorSurfaceTrace{}, err
	}
	return result, nil
}
