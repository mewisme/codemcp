package chatgptweb

import (
	"context"
	"fmt"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

type menuEffortSelection struct {
	Verified bool `json:"verified"`
}

func selectPaidEffortMenuExpression(effort EffortIntent) string {
	return fmt.Sprintf(`/*codemcp:paid-effort-menu*/(async()=>{%s
const expected=%s;
const options=menu=>{
  const root=menu.matches('[data-testid="composer-intelligence-picker-content"]')?menu:menu.querySelector('[data-testid="composer-intelligence-picker-content"]');
  if(!root)return [];
  return [...root.querySelectorAll('[role="menuitemradio"]')].filter(visible)
    .filter(item=>!item.closest('[data-model-picker-view="advanced"],[data-model-picker-view="models"]'));
};
const items=options(await openPicker());
if(items.length<2||items.length>8||items.filter(item=>item.getAttribute('aria-checked')==='true').length!==1)
  throw new Error('effort picker is unavailable or ambiguous');
const index=expected==='high'?Math.min(2,items.length-1):1;
if(disabled(items[index]))throw new Error('requested effort is disabled');
if(items[index].getAttribute('aria-checked')!=='true')items[index].click();
await sleep(90);
const refreshed=options(await openPicker());
if(refreshed.length!==items.length||disabled(refreshed[index])||refreshed[index].getAttribute('aria-checked')!=='true')
  throw new Error('selected effort not verified');
return {verified:true};
})()`, paidPickerPrelude(), jsString(string(effort)))
}

func selectPaidEffortMenu(ctx context.Context, tab browser.BrowserTab, effort EffortIntent) error {
	if effort != EffortMedium && effort != EffortHigh {
		return fmt.Errorf("only medium or high menu effort is supported")
	}
	var result menuEffortSelection
	if err := tab.Evaluate(ctx, selectPaidEffortMenuExpression(effort), &result); err != nil {
		return err
	}
	if !result.Verified {
		return fmt.Errorf("ChatGPT Web effort menu verification failed")
	}
	return nil
}
