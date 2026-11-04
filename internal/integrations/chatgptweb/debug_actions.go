package chatgptweb

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

type DebugAction struct {
	Kind          string `json:"kind"`
	Selector      string `json:"selector,omitempty"`
	Key           string `json:"key,omitempty"`
	Text          string `json:"text,omitempty"`
	DeltaY        int    `json:"delta_y,omitempty"`
	TimeoutMS     int    `json:"timeout_ms,omitempty"`
	IntervalMS    int    `json:"interval_ms,omitempty"`
	ExpectedCount *int   `json:"expected_count,omitempty"`
	Attribute     string `json:"attribute,omitempty"`
	Equals        string `json:"equals,omitempty"`
}

type DebugNode struct {
	Tag      string `json:"tag,omitempty"`
	Role     string `json:"role,omitempty"`
	TestID   string `json:"testid,omitempty"`
	Label    string `json:"label,omitempty"`
	Text     string `json:"text,omitempty"`
	Value    string `json:"value,omitempty"`
	Expanded string `json:"expanded,omitempty"`
	Checked  string `json:"checked,omitempty"`
	Disabled bool   `json:"disabled"`
}

type DebugUIEvent struct {
	Sequence  int    `json:"sequence"`
	Timestamp float64 `json:"timestamp"`
	Kind      string `json:"kind"`
	Tag       string `json:"tag,omitempty"`
	Role      string `json:"role,omitempty"`
	TestID    string `json:"testid,omitempty"`
	Attribute string `json:"attribute,omitempty"`
	Previous  string `json:"previous,omitempty"`
	Value     string `json:"value,omitempty"`
}

type DebugActionResult struct {
	Kind        string         `json:"kind"`
	Count       int            `json:"count,omitempty"`
	Nodes       []DebugNode    `json:"nodes,omitempty"`
	Executed    bool           `json:"executed,omitempty"`
	MutationSeq int            `json:"mutation_seq,omitempty"`
	Matched     bool           `json:"matched,omitempty"`
	Events      []DebugUIEvent `json:"events,omitempty"`
}

func ValidateDebugAction(action DebugAction) error {
	switch action.Kind {
	case "inspect", "wait", "click", "focus", "scroll":
		lower := strings.ToLower(action.Selector)
		if len(action.Selector) == 0 || len(action.Selector) > 256 ||
			!utf8.ValidString(action.Selector) ||
			strings.ContainsAny(action.Selector, "\n\r\x00") ||
			strings.Contains(lower, ":has(") || strings.Contains(lower, ":not(") ||
			strings.TrimSpace(action.Selector) == "*" {
			return errors.New("debug selector must be a bounded safe CSS selector")
		}
	case "key":
		switch action.Key {
		case "ArrowLeft", "ArrowRight", "\x1b", " ":
		default:
			return errors.New("debug native key is not allowlisted")
		}
	case "text":
		if action.Text == "" || len(action.Text) > 512 || !utf8.ValidString(action.Text) ||
			strings.ContainsAny(action.Text, "\r\n\x00") {
			return errors.New("debug native text must be bounded single-line UTF-8")
		}
	case "events":
	default:
		return fmt.Errorf("unsupported debug action %q", action.Kind)
	}
	if action.TimeoutMS < 0 || action.TimeoutMS > 5000 || action.IntervalMS < 0 || action.IntervalMS > 1000 {
		return errors.New("debug polling timeout/interval exceeds bounds")
	}
	if action.DeltaY < -1200 || action.DeltaY > 1200 || action.Kind == "scroll" && action.DeltaY == 0 {
		return errors.New("debug scroll distance must be within 1 to 1200 pixels")
	}
	if action.ExpectedCount != nil {
		if action.Kind != "wait" || *action.ExpectedCount < 0 || *action.ExpectedCount > 80 {
			return errors.New("expected_count is only valid for wait in the range 0..80")
		}
	}
	if action.Attribute != "" {
		if action.Kind != "wait" || action.ExpectedCount != nil && *action.ExpectedCount != 1 {
			return errors.New("attribute assertions require exactly one awaited control")
		}
		switch action.Attribute {
		case "aria-valuenow", "aria-expanded", "aria-checked", "data-state", "data-selected-reasoning-effort":
		default:
			return errors.New("debug wait attribute is not allowlisted")
		}
	}
	if (action.Equals != "" && action.Attribute == "") || len(action.Equals) > 100 || !utf8.ValidString(action.Equals) {
		return errors.New("debug wait equals requires a bounded attribute assertion")
	}
	return nil
}

func debugFocusOrScrollExpression(action DebugAction) string {
	return fmt.Sprintf(`/*codemcp:debug-focus-scroll*/(()=>{%s
const selector=%s,kind=%s,delta=%d;
const url=new URL(location.href);
if(url.origin!=='https://chatgpt.com'||url.pathname!=='/'||url.searchParams.get('temporary-chat')!=='true')
  throw new Error('debug focus/scroll requires Temporary Chat');
const candidates=[...document.querySelectorAll(selector)].filter(el=>visible(el)&&!el.closest('[contenteditable="true"],[data-message-author-role]')&&
  el.closest('form,[role="menu"],[role="listbox"],[data-composer-overlay-floating-ui],header'));
if(candidates.length!==1)throw new Error('debug focus/scroll requires exactly one visible UI control');
const el=candidates[0];
if(kind==='focus'){
  if(!el.matches('[role="slider"],[data-reasoning-slider],button[aria-haspopup="menu"],button[aria-haspopup="listbox"],[role="menuitemradio"]'))
    throw new Error('debug focus is limited to model or effort controls');
  el.focus();
  if(document.activeElement!==el)throw new Error('debug control did not receive focus');
}else{
  if(!el.matches('[role="menu"],[role="listbox"],[data-mention-list-scroll-area],[data-model-picker-view]')||
     typeof el.scrollBy!=='function')throw new Error('debug scroll requires a menu scroll container');
  el.scrollBy(0,delta);
}
return {kind,count:1,executed:true};
})()`, visiblePrelude(), jsString(action.Selector), jsString(action.Kind), action.DeltaY)
}

func debugDOMExpression(selector string, click bool, condition ...DebugAction) string {
	expectedCount, attribute, equals := 1, "", ""
	if len(condition) > 0 {
		if condition[0].ExpectedCount != nil {
			expectedCount = *condition[0].ExpectedCount
		}
		attribute, equals = condition[0].Attribute, condition[0].Equals
	}
	return fmt.Sprintf(`/*codemcp:debug-dom*/(()=>{%s
const selector=%s,click=%t,expectedCount=%d,attribute=%s,equals=%s;
if(location.origin!=='https://chatgpt.com')throw new Error('debug session navigation origin changed');
const permitted=el=>!!el.closest('form,[role="menu"],[role="listbox"],[data-composer-overlay-floating-ui="true"],header')
  &&!el.closest('[data-message-author-role],[data-testid*="conversation-turn"],[contenteditable="true"],[role="textbox"]');
const debugControl=el=>el.matches('button,[role="menuitem"],[role="menuitemradio"],[role="option"],[role="slider"],[role="menu"],[role="listbox"],[aria-valuenow],[data-reasoning-slider],[data-model-picker-power-slider],[data-model-reasoning-effort-slider],input[type="range"]');
const candidates=[...document.querySelectorAll(selector)].filter(el=>visible(el)&&permitted(el)&&debugControl(el));
const limit=80,short=(text,size=80)=>(text||'').replace(/\s+/g,' ').trim().slice(0,size);
const describe=el=>({tag:el.tagName.toLowerCase(),role:short(el.getAttribute('role'),35),
  testid:short(el.getAttribute('data-testid'),80),label:short(el.getAttribute('aria-label'),80),
  text:el.matches('[role="menu"],[role="listbox"]')?'':short(el.innerText||el.textContent,80),
  value:short(el.getAttribute('aria-valuenow')||el.getAttribute('data-selected-reasoning-effort'),40),
  expanded:short(el.getAttribute('aria-expanded'),8),checked:short(el.getAttribute('aria-checked'),8),
  disabled:!!el.disabled||el.getAttribute('aria-disabled')==='true'});
if(click){
  if(location.pathname!=='/'||new URL(location.href).searchParams.get('temporary-chat')!=='true')
    throw new Error('debug control requires Temporary Chat');
  if(candidates.length!==1)throw new Error('debug control must resolve to exactly one visible UI element');
  const el=candidates[0],role=el.getAttribute('role')||'',label=short(el.getAttribute('aria-label')||el.innerText||el.textContent,120);
  const safeButton=el.tagName==='BUTTON'&&(
    ['menu','listbox'].includes(el.getAttribute('aria-haspopup'))||
    el.hasAttribute('data-model-picker-view-toggle')||
    /model|thinking|effort|connector|temporary chat/i.test((el.getAttribute('data-testid')||'')+' '+(el.getAttribute('aria-label')||'')));
  const safeMenu=['menuitemradio','option'].includes(role);
  if((!safeButton&&!safeMenu)||(el.tagName==='BUTTON'&&el.type==='submit')||
      el.disabled||el.getAttribute('aria-disabled')==='true'||
      /send|submit|delete|remove|logout|sign out|upgrade|purchase|approve|save|share|publish|install|run|execute|reset|clear/i.test(label))
    throw new Error('debug control is not an allowlisted non-destructive menu control');
  el.click();
  return {kind:'click',count:1,nodes:[describe(el)],executed:true};
}
return {kind:'inspect',count:candidates.length,nodes:candidates.slice(0,limit).map(describe),
  matched:candidates.length===expectedCount&&(!attribute||candidates.length===1&&candidates[0].getAttribute(attribute)===equals)};
})()`, visiblePrelude(), jsString(selector), click, expectedCount, jsString(attribute), jsString(equals))
}

func debugEventsExpression() string {
	return `/*codemcp:debug-events*/(()=>{
if(location.origin!=='https://chatgpt.com')throw new Error('debug event origin changed');
if(!window.__codemcpDebugEventMonitor){
  const state={sequence:0,events:[]};
  const observer=new MutationObserver(list=>{
    for(const mutation of list.slice(-80)){
      const el=mutation.target;
      if(!(el instanceof Element)||el.closest('[contenteditable="true"],[role="textbox"],[data-message-author-role],[data-testid*="conversation-turn"]')||
         !el.closest('form,[role="menu"],[role="listbox"],header,[data-composer-overlay-floating-ui]'))continue;
      const attribute=mutation.type==='attributes'?mutation.attributeName:'';
      const value=attribute?(el.getAttribute(attribute)||'').slice(0,40):'';
      const previous=attribute?(mutation.oldValue||'').slice(0,40):'';
      state.sequence=Math.min(100000000,state.sequence+1);
      state.events.push({sequence:state.sequence,timestamp:Date.now(),kind:mutation.type,
        tag:el.tagName.toLowerCase(),role:(el.getAttribute('role')||'').slice(0,32),
        testid:(el.getAttribute('data-testid')||'').slice(0,64),attribute,previous,value});
      if(state.events.length>24)state.events.shift();
    }
  });
  observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeOldValue:true,
    attributeFilter:['aria-expanded','aria-valuenow','aria-checked','data-state','hidden']});
  window.__codemcpDebugEventMonitor={state,observer};
}
return {kind:'events',mutation_seq:window.__codemcpDebugEventMonitor.state.sequence,
  events:window.__codemcpDebugEventMonitor.state.events.slice(-24)};
})()`
}

func debugComposerFocusExpression() string {
	return fmt.Sprintf(`/*codemcp:debug-focus*/(()=>{%s
if(location.origin!=='https://chatgpt.com'||location.pathname!=='/'||
  new URL(location.href).searchParams.get('temporary-chat')!=='true')throw new Error('debug text requires Temporary Chat');
const editors=[...document.querySelectorAll(%s)].filter(visible);
if(editors.length!==1||!editors[0].closest('form')||(editors[0].innerText||editors[0].textContent||'').trim()!=='')
 throw new Error('debug text requires exactly one empty composer');
editors[0].focus();
return {executed:document.activeElement===editors[0]};
})()`, visiblePrelude(), jsString(ComposerSelector))
}

func debugTemporaryChatProofExpression() string {
	return fmt.Sprintf(`/*codemcp:debug-temporary-chat-proof*/(()=>{%s
const url=new URL(location.href);
const active=document.activeElement;
const editors=[...document.querySelectorAll(%s)].filter(visible);
return {ready:url.origin==='https://chatgpt.com'&&url.pathname==='/'&&url.searchParams.get('temporary-chat')==='true'&&
  editors.length===1&&!!editors[0].closest('form'),
 control_focused:!!active&&active.matches('[role="slider"],[data-reasoning-slider],button[aria-haspopup="menu"],button[aria-haspopup="listbox"],[role="menuitemradio"]')};
})()`, visiblePrelude(), jsString(ComposerSelector))
}

type debugTemporaryChatProof struct {
	Ready          bool `json:"ready"`
	ControlFocused bool `json:"control_focused"`
}

func ProbeDebugTemporaryChat(ctx context.Context, tab browser.BrowserTab) (debugTemporaryChatProof, error) {
	var proof debugTemporaryChatProof
	if err := tab.Evaluate(ctx, debugTemporaryChatProofExpression(), &proof); err != nil {
		return debugTemporaryChatProof{}, err
	}
	return proof, nil
}

func VerifyDebugTemporaryChat(ctx context.Context, tab browser.BrowserTab) error {
	proof, err := ProbeDebugTemporaryChat(ctx, tab)
	if err != nil {
		return err
	}
	if !proof.Ready {
		return errors.New("debug surface is not an active Temporary Chat")
	}
	return nil
}

func WaitForDebugTemporaryChat(ctx context.Context, tab browser.BrowserTab) error {
	var lastErr error
	err := pollUI(ctx, 20*time.Second, uiPollPopupInterval, func(probeCtx context.Context) (bool, error) {
		proof, err := ProbeDebugTemporaryChat(probeCtx, tab)
		if err != nil {
			lastErr = err
			return false, nil
		}
		return proof.Ready, nil
	})
	if err != nil {
		if lastErr != nil {
			return fmt.Errorf("debug Temporary Chat readiness was not verified: %w (last probe: %v)", err, lastErr)
		}
		return fmt.Errorf("debug Temporary Chat readiness was not verified: %w", err)
	}
	return nil
}

func RunDebugAction(ctx context.Context, tab browser.BrowserTab, action DebugAction) (DebugActionResult, error) {
	if err := ValidateDebugAction(action); err != nil {
		return DebugActionResult{}, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return DebugActionResult{}, err
	}
	probe := func(probeCtx context.Context) (DebugActionResult, error) {
		var state DebugActionResult
		switch action.Kind {
		case "events":
			if err := tab.Evaluate(probeCtx, debugEventsExpression(), &state); err != nil {
				return DebugActionResult{}, err
			}
		case "inspect", "wait", "click":
			if err := tab.Evaluate(probeCtx, debugDOMExpression(action.Selector, action.Kind == "click", action), &state); err != nil {
				return DebugActionResult{}, err
			}
		case "focus", "scroll":
			if err := tab.Evaluate(probeCtx, debugFocusOrScrollExpression(action), &state); err != nil {
				return DebugActionResult{}, err
			}
		default:
			return DebugActionResult{}, errors.New("unsupported probe")
		}
		state.Kind = action.Kind
		return state, nil
	}
	switch action.Kind {
	case "inspect", "events", "click", "focus", "scroll":
		return probe(ctx)
	case "wait":
		timeout := 5 * time.Second
		if action.TimeoutMS > 0 {
			timeout = time.Duration(action.TimeoutMS) * time.Millisecond
		}
		interval := 200 * time.Millisecond
		if action.IntervalMS > 0 {
			interval = time.Duration(action.IntervalMS) * time.Millisecond
		}
		var latest DebugActionResult
		err := pollUI(ctx, timeout, interval, func(probeCtx context.Context) (bool, error) {
			var err error
			latest, err = probe(probeCtx)
			return latest.Matched, err
		})
		return latest, err
	case "key", "text":
		temporary, err := ProbeDebugTemporaryChat(ctx, tab)
		if err != nil {
			return DebugActionResult{}, err
		}
		if !temporary.Ready {
			return DebugActionResult{}, errors.New("native debug input requires active Temporary Chat")
		}
		if action.Kind == "key" && !temporary.ControlFocused && action.Key != "\x1b" {
			return DebugActionResult{}, errors.New("native debug key requires a verified focused UI control")
		}
		keyboard, ok := tab.(browser.KeyboardInputTab)
		if !ok {
			return DebugActionResult{}, errors.New("debug native keyboard is unavailable")
		}
		if action.Kind == "key" {
			if err := keyboard.PressKey(ctx, action.Key); err != nil {
				return DebugActionResult{}, err
			}
		} else {
			var proof struct {
				Executed bool `json:"executed"`
			}
			if err := tab.Evaluate(ctx, debugComposerFocusExpression(), &proof); err != nil {
				return DebugActionResult{}, err
			}
			if !proof.Executed {
				return DebugActionResult{}, errors.New("debug composer focus was not verified")
			}
			if err := keyboard.InsertText(ctx, action.Text); err != nil {
				return DebugActionResult{}, err
			}
		}
		return DebugActionResult{Kind: action.Kind, Executed: true}, nil
	}
	return DebugActionResult{}, errors.New("unsupported debug action")
}
