package chatgptweb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

const (
	connectorMenuPollTimeout  = 5 * time.Second
	connectorMenuPollInterval = uiPollPopupInterval
)

type domSnapshot struct {
	Origin                          string `json:"origin"`
	Title                           string `json:"title"`
	Path                            string `json:"path"`
	TemporaryChat                   bool   `json:"temporary_chat"`
	ComposerCount                   int    `json:"composer_count"`
	ComposerText                    string `json:"composer_text"`
	UserTurns                       int    `json:"user_turns"`
	AssistantTurns                  int    `json:"assistant_turns"`
	LatestAssistantText             string `json:"latest_assistant_text"`
	LatestAssistantTurnKey          string `json:"latest_assistant_turn_key"`
	LatestAssistantReasoningText    string `json:"latest_assistant_reasoning_text"`
	LatestAssistantReasoningTurnKey string `json:"latest_assistant_reasoning_turn_key"`
	CompletionActionVisible         bool   `json:"completion_action_visible"`
	Generating                      bool   `json:"generating"`
	ToolActive                      bool   `json:"tool_active"`
	RateLimited                     bool   `json:"rate_limited"`
	SessionExpired                  bool   `json:"session_expired"`
	UpstreamError                   bool   `json:"upstream_error"`
	SendVisible                     bool   `json:"send_visible"`
	SendEnabled                     bool   `json:"send_enabled"`
}

type controlResult struct {
	AvailableModels []string `json:"available_models"`
	ModelVerified   bool     `json:"model_verified"`
}

type promptAttachResult struct {
	Text           string `json:"text"`
	ConnectorCount int    `json:"connector_count"`
}

type connectorProbeResult struct {
	Confirmed   bool `json:"confirmed"`
	PlainPrefix bool `json:"plain_prefix"`
	Focused     bool `json:"focused"`
	MenuCount   int  `json:"menu_count"`
	TokenCount  int  `json:"token_count"`
}

type connectorMenuSelectResult struct {
	Ready          bool `json:"ready"`
	Clicked        bool `json:"clicked"`
	Matches        int  `json:"matches"`
	AvailableItems int  `json:"available_items"`
}

type nativeTextStatus struct {
	Ready bool `json:"ready"`
}

// Reading a mention in a floating portal must not refocus the editor or
// perform the composer's hit-test: either can dismiss the portal while React
// is committing a selection. The strict safeComposer gate remains mandatory
// for prompt insertion and Send.
func connectorReadOnlyComposerPrelude() string {
	return fmt.Sprintf(`%s
const readComposer=()=>{
  if(location.origin!=='https://chatgpt.com')throw new Error('connector composer origin changed');
  const editors=[...document.querySelectorAll(%s)].filter(visible);
  if(editors.length!==1)throw new Error('expected exactly one visible connector composer');
  const editor=editors[0];
  if(!editor.closest('form')||!editor.isContentEditable&&!editor.matches('textarea,input,[contenteditable="true"]'))
    throw new Error('connector composer is not editable');
  if([...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].some(visible))
    throw new Error('unrelated dialog intercepts connector composer');
  return editor;
};`, visiblePrelude(), jsString(ComposerSelector))
}

type composerResetResult struct {
	Ready bool `json:"ready"`
}

type connectorAtTriggerStatus struct {
	Empty     bool `json:"empty"`
	Ready     bool `json:"ready"`
	Duplicate bool `json:"duplicate"`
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
const modernUsers=[...document.querySelectorAll(%s)].filter(visible);
const modernAssistants=[...document.querySelectorAll(%s)].filter(visible);
const users=modernUsers.length?modernUsers:[...document.querySelectorAll(%s)].filter(visible);
const assistants=modernAssistants.length?modernAssistants:[...document.querySelectorAll(%s)].filter(visible);
const latest=assistants.length?assistants[assistants.length-1]:null;
const answerRootSelector='.markdown, [data-message-author-role="assistant"] .puik-root.not-markdown > [class*="_DilResponseRoot"], [data-markdown-text-style="assistant-message"]';
const answerCandidates=latest?[...latest.querySelectorAll(answerRootSelector)].filter(visible).filter(candidate=>!candidate.parentElement?.closest(answerRootSelector)):[];
const statusContainers=latest?[...latest.querySelectorAll('[data-streaming-response-status]')].filter(visible):[];
const firstStatus=statusContainers[0];
const activityContainers=latest?[...latest.querySelectorAll('[data-chatgpt-agent-turn-start]')].map(marker=>marker.parentElement).filter(Boolean):[];
const answerRoots=answerCandidates.filter(candidate=>!candidate.closest('[data-streaming-response-status]')&&!candidate.closest('[data-testid^="cot-v5"]')&&!(firstStatus&&(candidate.compareDocumentPosition(firstStatus)&Node.DOCUMENT_POSITION_FOLLOWING))&&!(!candidate.closest('[data-content-search-unit-key]')&&activityContainers.some(container=>container.contains(candidate))));
const answerText=answerRoots.map(root=>(root.innerText||root.textContent||'').trim()).filter(Boolean).join('\n\n').trim();
const thinkingScope=latest?.matches('[data-content-search-unit-key$=":assistant"]')?latest.closest('[data-turn-key]'):latest;
const thinkingRoots=thinkingScope?[...thinkingScope.querySelectorAll('[data-testid^="cot-v5"]')].filter(visible).filter(el=>!el.parentElement?.closest('[data-testid^="cot-v5"]')&&!el.closest('[data-content-search-unit-key$=":user"],[data-turn="user"],[data-message-author-role="user"],[data-tool-call-id],[data-mcp-tool],[data-testid*="tool"]')):[];
const excludedThinking='button,[role="button"],input,textarea,[contenteditable],script,style,pre,code,[data-tool-call-id],[data-mcp-tool],[data-chatgpt-agent-turn-start],[data-testid*="tool"],[data-testid*="connector"],[data-testid*="prompt"],[data-testid*="user"],details:not([open])';
const thinkingText=root=>{
  let text='';
  const walk=node=>{
    if(node.nodeType===Node.TEXT_NODE){text+=node.nodeValue||'';return;}
    if(node.nodeType!==Node.ELEMENT_NODE||!visible(node)||node.matches(excludedThinking))return;
    const block=/^(DIV|P|LI|SECTION|ARTICLE|BR|H1|H2|H3|H4|H5|H6)$/.test(node.tagName);
    if(block&&text&&!text.endsWith('\n'))text+='\n';
    for(const child of node.childNodes)walk(child);
    if(block&&text&&!text.endsWith('\n'))text+='\n';
  };
  walk(root);
  return text.replace(/\n[ \t]*/g,'\n').trim();
};
// Some UI versions expose only a streaming thinking status, not a cot-v5 tree.
// Keep it separate from final-answer roots and ignore any tool-owned status.
const statusThinkingRoots=thinkingRoots.length?[]:statusContainers.filter(el=>!el.closest('[data-tool-call-id],[data-mcp-tool],[data-testid*="tool"],[data-chatgpt-agent-turn-start]'));
const reasoningText=(thinkingRoots.length?thinkingRoots:statusThinkingRoots).map(thinkingText).filter(Boolean).join('\n\n').slice(0,16000).trim();
// Completion evidence must be a recognizable final-message action owned by
// the newest assistant turn. Arbitrary in-turn buttons (e.g. tool progress,
// retries, or source controls) cannot prove that generation has finished.
const ownedBars=latest?[...latest.querySelectorAll(%s)].filter(visible).filter(el=>el.closest('[data-turn-key],[data-testid^="conversation-turn-"]')===latest):[];
const finalAction=button=>{
  const id=[button.getAttribute('data-testid'),button.getAttribute('aria-label'),button.getAttribute('title'),button.getAttribute('data-state')].filter(Boolean).join(' ').toLowerCase();
  return /(?:^|[^a-z])(?:copy|thumbs-up|thumbs-down|good-response|bad-response|read-aloud)(?:$|[^a-z])/.test(id);
};
const latestTurn=latest?.closest('[data-turn-key]');
const completedModernTurn=Boolean(latest?.matches('[data-content-search-unit-key$=":assistant"]')&&latestTurn?.querySelector('[data-talvt-turn-state="complete"]'));
const modernActions=completedModernTurn?[...latestTurn.querySelectorAll('button')].filter(visible).filter(button=>/^(copy|rate response|read aloud|regenerate response)$/i.test((button.getAttribute('aria-label')||'').trim())):[];
const completion=ownedBars.length===1&&[...ownedBars[0].querySelectorAll('button')].filter(visible).some(finalAction)||completedModernTurn&&modernActions.length>0;
const turnKey=latest?.getAttribute('data-turn-key')||latestTurn?.getAttribute('data-turn-key')||'';
const uniqueKey=turnKey!==''&&assistants.filter(el=>(el.getAttribute('data-turn-key')||el.closest('[data-turn-key]')?.getAttribute('data-turn-key'))===turnKey).length===1;
const stop=form?[...form.querySelectorAll(%s)].filter(visible):[];
const send=form?[...form.querySelectorAll(%s)].filter(visible):[];
const tool=latest?[...latest.querySelectorAll('[data-testid*="tool"], [data-tool-call-id], [data-mcp-tool], [data-state="running"], [data-testid*="connector"]')].some(visible):false;
const alerts=[...document.querySelectorAll('[role="alert"],[role="dialog"]')].filter(visible).map(el=>(el.textContent||'').replace(/\s+/g,' ').trim());
return {origin:location.origin,title:document.title,path:location.pathname,temporary_chat:location.origin==='https://chatgpt.com'&&location.pathname==='/'&&new URL(location.href).searchParams.get('temporary-chat')==='true',composer_count:composers.length,composer_text:(composer?.textContent||'').trim(),user_turns:users.length,assistant_turns:assistants.length,latest_assistant_text:answerText,latest_assistant_turn_key:uniqueKey?turnKey:'',latest_assistant_reasoning_text:uniqueKey?reasoningText:'',latest_assistant_reasoning_turn_key:uniqueKey&&reasoningText?turnKey:'',completion_action_visible:completion,generating:stop.length===1,tool_active:tool,rate_limited:alerts.some(t=>/too many requests|making requests too quickly/i.test(t)),session_expired:alerts.some(t=>/session has expired/i.test(t)),upstream_error:Boolean(document.querySelector('[data-testid="regenerate-thread-error-button"]'))||alerts.some(t=>/something went wrong[\s\S]*help\.openai\.com/i.test(t)),send_visible:send.length===1,send_enabled:send.length===1&&!send[0].disabled&&send[0].getAttribute('aria-disabled')!=='true'};})()`,
		visiblePrelude(), jsString(ComposerSelector), jsString(ModernUserUnitSelector), jsString(ModernAssistantUnitSelector), jsString(UserTurnSelector), jsString(AssistantTurnSelector), jsString(CompletionActionSelector), jsString(StopButtonSelector), jsString(SendButtonSelector))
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
%s
const norm=s=>(s||'').replace(/\s+/g,' ').trim();
const modelKey=s=>norm(s).replace(/\s+Pro$/i,'').toLowerCase();
const requestedModel=%s;
const findControl=()=>{const composers=[...document.querySelectorAll(%s)].filter(visible);if(composers.length!==1)throw new Error('expected one visible composer');const form=composers[0].closest('form');if(!form)throw new Error('composer form missing');const controls=[...form.querySelectorAll(%s)].filter(visible);const preferred=controls.filter(el=>el.getAttribute('data-testid')==='model-switcher-dropdown-button'||el.getAttribute('aria-label')==='Select ChatGPT model');if(preferred.length===1)return preferred[0];if(preferred.length>1)return null;if(controls.length===1)return controls[0];if(controls.length>1)return null;const global=[...document.querySelectorAll('button[aria-label="Select ChatGPT model"],button[data-testid="model-switcher-dropdown-button"]')].filter(visible);return global.length===1?global[0]:null;};
const menuNow=()=>{const menus=[...document.querySelectorAll(%s)].filter(visible).filter(m=>m.querySelector(%s)||m.querySelector('[data-model-picker-view-toggle],[role="menuitem"][aria-expanded]'));const deepest=menus.filter(m=>!menus.some(other=>other!==m&&m.contains(other)));const withRows=deepest.filter(m=>m.querySelector(%s));const matches=withRows.length?withRows:deepest;if(matches.length>1)throw new Error('model menu ambiguous');return matches[0]||null;};
const open=async()=>{const control=findControl();if(!control)throw new Error('model control unavailable or ambiguous');if(control.getAttribute('aria-expanded')!=='true'&&control.getAttribute('data-state')!=='open')control.click();const menu=await pollUI(menuNow,1500,uiPollControl);if(!menu)throw new Error('model menu unavailable');return menu;};
const rowsOf=menu=>[...menu.querySelectorAll(%s)].filter(visible);
const matchesOf=menu=>rowsOf(menu).filter(el=>modelKey(el.innerText||el.textContent)===modelKey(requestedModel));
let available=[];let modelVerified=requestedModel==='';
try{
if(requestedModel!==''){
  let menu=await open(),rows=matchesOf(menu);
  available=rowsOf(menu).map(el=>norm(el.innerText||el.textContent)).filter(Boolean);
  if(rows.length===0){
    const triggers=[...menu.querySelectorAll('[data-model-picker-view-toggle],[role="menuitem"][aria-expanded]')].filter(visible).filter(el=>!el.disabled&&el.getAttribute('aria-disabled')!=='true');
    const selectModel=triggers.filter(el=>/select model/i.test(norm(el.getAttribute('aria-label')||el.innerText||el.textContent))||el.hasAttribute('data-model-picker-view-toggle'));
    if(selectModel.length!==1)throw new Error('model picker toggle unavailable or ambiguous');
    selectModel[0].click();
    menu=await pollUI(()=>{const found=menuNow();return found&&matchesOf(found).length?found:null;},1500,uiPollControl);
    if(!menu)throw new Error('requested model submenu unavailable');
    rows=matchesOf(menu);
    available=rowsOf(menu).map(el=>norm(el.innerText||el.textContent)).filter(Boolean);
  }
  if(rows.length!==1)throw new Error('requested model row unavailable or ambiguous');
  if(rows[0].getAttribute('aria-disabled')==='true'||rows[0].disabled)throw new Error('requested model is disabled');
  if(rows[0].getAttribute('aria-checked')!=='true'){
    rows[0].click();
    modelVerified=!!(await pollUI(async()=>{const updated=await open(),matches=matchesOf(updated);if(matches.length>1)throw new Error('requested model rows ambiguous');return matches.length===1&&matches[0].getAttribute('aria-checked')==='true';},1500,uiPollControl));
  }else modelVerified=true;
  if(!modelVerified)throw new Error('requested model could not be verified');
}
return {available_models:available,model_verified:modelVerified};
}finally{try{const control=findControl();if(control&&(control.getAttribute('aria-expanded')==='true'||control.getAttribute('data-state')==='open')){control.click();await pollUI(()=>!menuNow()&&control.getAttribute('aria-expanded')!=='true',400,uiPollInput);}}catch{}}
})()`,
		visiblePrelude(), pagePollingPrelude(), jsString(model), jsString(ComposerSelector), jsString(ModelControlSelector), jsString(ModelMenuSelector), jsString(ModelItemSelector), jsString(ModelItemSelector), jsString(ModelItemSelector))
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

// A connector is proven only by a structured mention in the composer.
// Merely displaying a literal @connector prefix is not evidence of activation.
func connectorMentionPrelude() string {
	return fmt.Sprintf(`const norm=s=>(s||'').replace(/\r\n/g,'\n').trim();
const canon=s=>(s||'').replace(/\s+/g,' ').trim().replace(/^@/,'').toLocaleLowerCase();
// Reconstruct editor line boundaries from DOM blocks. textContent drops
// paragraph separators, while innerText can insert presentation-only gaps.
// Retain spaces, tabs, and intentional blank lines inside each text node.
const composerText=root=>{
  let text='';
  const append=s=>{text+=s;};
  const walk=node=>{
    if(node.nodeType===3){append(node.nodeValue||'');return;}
    if(node.nodeType!==1)return;
    if(node.tagName==='BR'){append('\n');return;}
    const block=node!==root&&/^(P|DIV|LI)$/.test(node.tagName);
    if(block&&text&&!text.endsWith('\n'))append('\n');
    for(const child of node.childNodes)walk(child);
    if(block&&!text.endsWith('\n'))append('\n');
  };
  walk(root);
  return text.replace(/\n$/,'');
};
const connectorTokens=(editor,name)=>[...editor.querySelectorAll(%s)].filter(el=>
  [el.getAttribute('app-mention-display-name'),el.getAttribute('data-keyword'),el.getAttribute('aria-label')]
    .some(v=>v!==null&&canon(v)===canon(name)));
const connectorAtStart=(editor,token)=>{
  if(!token||!editor.contains(token))return false;
  const before=document.createRange();before.setStart(editor,0);before.setEndBefore(token);
  return before.toString().trim()==='';
};
const textAfterConnector=(editor,token)=>{
  // Lexical often turns a multiline insertion into <p> blocks. A DOM Range
  // spanning those blocks drops their *visual* paragraph separators, which
  // corrupts integrity verification even when every word was retained.
  // Read rendered editor text instead and strip only the leading, verified
  // token's rendered label. The Go gate checks the entire remaining body.
  if(!connectorAtStart(editor,token))throw new Error('connector is not at composer start');
  const full=composerText(editor),label=composerText(token);
  if(!label||!full.startsWith(label))throw new Error('connector rendered label cannot be isolated');
  // The connector owns one separator; don't flatten the task's lines.
  return full.slice(label.length).replace(/^[ \t]*\n?/,'');
};`, jsString(ConnectorMentionSelector))
}

func resetComposerForConnectorExpression() string {
	return fmt.Sprintf(`/*codemcp:connector-reset*/(()=>{%s
const c=safeComposer();document.execCommand('selectAll',false);document.execCommand('delete',false);
if((c.innerText||c.textContent||'').trim()!=='')throw new Error('composer could not be cleared');
return {ready:true};})()`, composerSafetyPrelude())
}

func connectorAtTriggerExpression() string {
	return fmt.Sprintf(`/*codemcp:connector-at-trigger*/(()=>{%s
const c=readComposer(),text=(c.innerText||c.textContent||'').replace(/[\u200B-\u200D\uFEFF\u00A0]/g,'').trim();
return {empty:text==='',ready:text==='@'||text.startsWith('@'),duplicate:text.startsWith('@@')};})()`, connectorReadOnlyComposerPrelude())
}

func nativeComposerTextExpression(expected string) string {
	return fmt.Sprintf(`/*codemcp:native-text-status*/(()=>{%s
%s
const c=readComposer(),expected=%s;
return {ready:norm(composerText(c))===norm(expected)};})()`,
		connectorReadOnlyComposerPrelude(), connectorMentionPrelude(), jsString(expected))
}

func waitNativeComposerText(ctx context.Context, tab browser.BrowserTab, expected string, timeout time.Duration) error {
	stable := 0
	needed := 2
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) < 2*uiPollInputInterval {
		needed = 1
	}
	err := pollUI(ctx, timeout, uiPollInputInterval, func(pollCtx context.Context) (bool, error) {
		var status nativeTextStatus
		if err := tab.Evaluate(pollCtx, nativeComposerTextExpression(expected), &status); err != nil {
			return false, err
		}
		if !status.Ready {
			stable = 0
			return false, nil
		}
		stable++
		return stable >= needed, nil
	})
	if err != nil {
		return fmt.Errorf("native composer text was not confirmed stable: %w", err)
	}
	return nil
}

func clearConnectorBeforeRetry(ctx context.Context, tab browser.BrowserTab) error {
	if err := dismissConnectorMentionPicker(ctx, tab); err != nil {
		return fmt.Errorf("dismiss connector picker before retry: %w", err)
	}
	var reset composerResetResult
	if err := tab.Evaluate(ctx, resetComposerForConnectorExpression(), &reset); err != nil {
		return fmt.Errorf("clear composer before retry: %w", err)
	}
	if !reset.Ready {
		return fmt.Errorf("composer clear before retry was not verified")
	}
	var status connectorAtTriggerStatus
	if err := tab.Evaluate(ctx, connectorAtTriggerExpression(), &status); err != nil {
		return fmt.Errorf("verify cleared composer before retry: %w", err)
	}
	if !status.Empty {
		return fmt.Errorf("composer was not empty after retry cleanup")
	}
	return nil
}

// Native key dispatch can report success without inserting @ into ChatGPT's
// controlled editor, especially when its webview is not the active OS target.
// Input.insertText is an independent native input path. Check the editor
// before and after this fallback to avoid duplicate '@' or stale content.
func enterConnectorAtTrigger(ctx context.Context, tab browser.BrowserTab, keyboard browser.KeyboardInputTab) error {
	var status connectorAtTriggerStatus
	if err := tab.Evaluate(ctx, connectorAtTriggerExpression(), &status); err != nil {
		return err
	}
	if status.Ready {
		return nil
	}
	if status.Duplicate {
		if err := clearConnectorBeforeRetry(ctx, tab); err != nil {
			return err
		}
	} else if !status.Empty {
		return fmt.Errorf("unexpected composer content before native @ trigger")
	}
	keyErr := keyboard.PressKey(ctx, "@")
	clearedAfterDuplicate := false
	pollErr := pollUI(ctx, 850*time.Millisecond, uiPollInputInterval, func(pollCtx context.Context) (bool, error) {
		if err := tab.Evaluate(pollCtx, connectorAtTriggerExpression(), &status); err != nil {
			return false, err
		}
		if status.Ready {
			return true, nil
		}
		if status.Duplicate {
			if err := clearConnectorBeforeRetry(pollCtx, tab); err != nil {
				return false, fmt.Errorf("duplicate native @ trigger could not be safely cleared: %w", err)
			}
			clearedAfterDuplicate = true
			return true, nil
		}
		if !status.Empty {
			return false, fmt.Errorf("native @ trigger left unexpected composer content")
		}
		return false, nil
	})
	if pollErr == nil && !clearedAfterDuplicate {
		return nil
	}
	if pollErr != nil && (!errors.Is(pollErr, context.DeadlineExceeded) || ctx.Err() != nil) {
		return pollErr
	}
	if !clearedAfterDuplicate {
		if err := clearConnectorBeforeRetry(ctx, tab); err != nil {
			return err
		}
	}
	if err := keyboard.InsertText(ctx, "@"); err != nil {
		if keyErr != nil {
			return fmt.Errorf("native @ key and text insertion failed: %w", err)
		}
		return err
	}
	if err := tab.Evaluate(ctx, connectorAtTriggerExpression(), &status); err != nil {
		return err
	}
	if !status.Ready {
		if status.Duplicate {
			_ = clearConnectorBeforeRetry(ctx, tab)
		}
		return fmt.Errorf("native @ trigger did not persist in composer")
	}
	checks := 0
	if err := pollUI(ctx, 250*time.Millisecond, uiPollInputInterval, func(pollCtx context.Context) (bool, error) {
		if err := tab.Evaluate(pollCtx, connectorAtTriggerExpression(), &status); err != nil {
			return false, err
		}
		if !status.Ready {
			return false, fmt.Errorf("native @ trigger became unstable after text fallback")
		}
		checks++
		return checks >= 2, nil
	}); err != nil {
		_ = clearConnectorBeforeRetry(ctx, tab)
		return err
	}
	return nil
}

func probeConnectorExpression(connector string) string {
	return fmt.Sprintf(`/*codemcp:connector-probe*/(()=>{%s
%s
const c=readComposer(),name=%s,chosen=connectorTokens(c,name);
if(chosen.length>1)throw new Error('duplicate connector mentions');
return {confirmed:chosen.length===1&&connectorAtStart(c,chosen[0]),
plain_prefix:(c.innerText||c.textContent||'').trimStart().toLocaleLowerCase().startsWith(('@'+name).toLocaleLowerCase()),
focused:document.activeElement===c||c.contains(document.activeElement),
menu_count:[...document.querySelectorAll('[role="menu"],[role="listbox"],[data-mention-list-scroll-area]')].filter(visible).length,
token_count:chosen.length};})()`,
		connectorReadOnlyComposerPrelude(), connectorMentionPrelude(), jsString(connector))
}

// Resolve a full connector name against ChatGPT's real @ menu instead of
// typing it into the editor. Names containing spaces cannot safely be
// completed by a trailing Space key (the editor treats it as a delimiter).
// Only items in the plugin section are eligible, never ordinary @ actions.
func selectConnectorMenuItemExpression(connector string) string {
	return fmt.Sprintf(`/*codemcp:connector-menu-select*/(()=>{%s
const name=%s,canon=s=>(s||'').trim().replace(/\s+/g,' ').toLocaleLowerCase();
const editor=readComposer();
const cleanText=s=>(s||'').replace(/[\u200B-\u200D\uFEFF\u00A0]/g,'').trim();
if(!cleanText(editor.innerText||editor.textContent).startsWith('@'))return {ready:false,clicked:false,matches:0,available_items:0};
const menus=[...document.querySelectorAll('[data-composer-overlay-floating-ui="true"] [data-mention-list-scroll-area],[data-mention-list-scroll-area],[data-composer-overlay-floating-ui="true"]')].filter(visible);
if(menus.length===0)return {ready:false,clicked:false,matches:0,available_items:0};
const deepestMenus=menus.filter(m=>!menus.some(other=>other!==m&&m.contains(other)));
if(deepestMenus.length>1)throw new Error('multiple visible ChatGPT mention menus');
const menu=deepestMenus[0];
const pluginSections=[...menu.querySelectorAll('[data-mention-section-id="plugins"]')].filter(visible);
if(pluginSections.length>1)throw new Error('multiple ChatGPT plugin sections');
const sections=pluginSections.length?pluginSections:[...menu.querySelectorAll('[data-mention-section-id],[data-mention-section-items]')].filter(visible);
if(sections.length===0)return {ready:true,clicked:false,matches:0,available_items:0};
const buttons=sections.flatMap(s=>[...s.querySelectorAll('[data-mention-section-items] > button,[data-mention-section-items] > [role="option"],[data-mention-section-items] > [role="menuitem"],button[data-list-navigation-item="true"]')]).filter(visible);
const uniqueButtons=[...new Set(buttons)];
if(uniqueButtons.length===0)return {ready:true,clicked:false,matches:0,available_items:0};
const label=button=>{
  const row=button.querySelector('[data-menu-row-content]')||button;
  const specific=row.querySelector('[data-menu-item-label],[data-menu-row-title],span.truncate,[class*="truncate"]');
  if(specific&&(specific.textContent||'').trim().length>0)return specific.textContent.trim();
  const textSpan=[...row.querySelectorAll('span')].find(s=>(s.textContent||'').trim().length>0);
  if(textSpan)return textSpan.textContent.trim();
  return (button.getAttribute('aria-label')||button.innerText||button.textContent||'').trim();
};
const matches=uniqueButtons.filter(button=>{
  const l=canon(label(button)), n=canon(name);
  if(l===n)return true;
  const aria=canon(button.getAttribute('aria-label')||'');
  if(aria===n)return true;
  const full=canon(button.innerText||button.textContent||'');
  return full===n||full.startsWith(n+' ')||full.startsWith(n+'\n');
});
const exact=matches.filter(b=>canon(label(b))===canon(name)||canon(b.getAttribute('aria-label')||'')===canon(name));
const finalMatches=exact.length===1?exact:matches;
if(finalMatches.length>1)throw new Error('duplicate ChatGPT connector menu items');
if(finalMatches.length===0)return {ready:true,clicked:false,matches:0,available_items:uniqueButtons.length};
const chosen=finalMatches[0];
if(chosen.disabled||chosen.getAttribute('aria-disabled')==='true')throw new Error('connector menu item is disabled');
if(!chosen.isConnected)throw new Error('connector menu changed before selection');
chosen.focus();
if(typeof PointerEvent!=='undefined'){try{chosen.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true}));}catch(_){}}
try{chosen.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true}));}catch(_){}
if(typeof PointerEvent!=='undefined'){try{chosen.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,cancelable:true}));}catch(_){}}
try{chosen.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true}));}catch(_){}
chosen.click();
return {ready:true,clicked:true,matches:1,available_items:uniqueButtons.length};})()`,
		connectorReadOnlyComposerPrelude(), jsString(connector))
}

// activateConnector attempts verified routing in order: exact @ picker item,
// then native @name plus Space. An ordinary text prefix is handled by the
// caller, not mistaken for a successful structured connector mention.
func activateConnector(ctx context.Context, tab browser.BrowserTab, connector string) (ConnectorRoute, error) {
	route, _, err := activateConnectorWithDiagnostics(ctx, tab, connector)
	return route, err
}

// This classification is intentionally small: browser exceptions may contain
// page text and must never be copied into agent results or diagnostics.
func connectorFailureCategory(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout"
	}
	switch {
	case strings.Contains(err.Error(), "token disappeared"):
		return "token_lost_after_picker_close"
	case strings.Contains(err.Error(), "did not resolve the configured plugin"):
		return "plugin_item_or_token_not_resolved"
	case strings.Contains(err.Error(), "did not resolve to a structured mention"):
		return "typed_mention_not_resolved"
	case strings.Contains(err.Error(), "mention menu remained open"):
		return "picker_not_dismissed"
	default:
		return "browser_ui_error"
	}
}

func activateConnectorWithDiagnostics(ctx context.Context, tab browser.BrowserTab, connector string) (ConnectorRoute, ConnectorRouteDiagnostics, error) {
	var diagnostics ConnectorRouteDiagnostics
	connector = strings.TrimSpace(connector)
	if connector == "" {
		return ConnectorRouteNone, diagnostics, fmt.Errorf("configured connector name is required")
	}
	keyboard, ok := tab.(browser.KeyboardInputTab)
	if !ok {
		diagnostics.Menu, diagnostics.Typed = "native_keyboard_unavailable", "native_keyboard_unavailable"
		return ConnectorRoutePlainText, diagnostics, nil
	}
	menuBudget := 2*connectorMenuPollTimeout + 2*time.Second
	if deadline, ok := ctx.Deadline(); ok {
		menuBudget = min(menuBudget, time.Until(deadline)*2/3)
		if menuBudget <= 0 {
			return ConnectorRouteNone, diagnostics, ctx.Err()
		}
	}
	menuCtx, stopMenu := context.WithTimeout(ctx, menuBudget)
	menuErr := activateConnectorByMenu(menuCtx, tab, connector, keyboard)
	stopMenu()
	if menuErr == nil {
		return ConnectorRouteMenu, diagnostics, nil
	}
	diagnostics.Menu = connectorFailureCategory(menuErr)
	if err := ctx.Err(); err != nil {
		return ConnectorRouteNone, diagnostics, err
	}
	typedBudget := 4 * time.Second
	if deadline, ok := ctx.Deadline(); ok {
		typedBudget = time.Until(deadline) * 2 / 3
	}
	if typedBudget <= 0 {
		diagnostics.Typed = "time_budget_exhausted"
		return ConnectorRoutePlainText, diagnostics, nil
	}
	typedCtx, stopTyping := context.WithTimeout(ctx, typedBudget)
	typedErr := activateConnectorByTyping(typedCtx, tab, connector, keyboard)
	stopTyping()
	if typedErr == nil {
		return ConnectorRouteTyped, diagnostics, nil
	}
	diagnostics.Typed = connectorFailureCategory(typedErr)
	if err := ctx.Err(); err != nil {
		return ConnectorRouteNone, diagnostics, err
	}
	return ConnectorRoutePlainText, diagnostics, nil
}

func activateConnectorByMenu(ctx context.Context, tab browser.BrowserTab, connector string, keyboard browser.KeyboardInputTab) error {
	return activateConnectorByMenuAttempts(ctx, tab, connector, keyboard, 2)
}

func activateConnectorByMenuCandidates(ctx context.Context, tab browser.BrowserTab, connectors []string, keyboard browser.KeyboardInputTab) (string, error) {
	var lastErr error
	attempts := orderedConnectorAttempts(connectors, 2)
	for index, connector := range attempts {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		remaining := time.Until(deadlineOr(ctx, time.Now().Add(5*time.Second)))
		remainingSlots := len(attempts) - index
		budget := remaining / time.Duration(remainingSlots)
		if budget <= 0 {
			return "", context.DeadlineExceeded
		}
		attemptCtx, cancel := context.WithTimeout(ctx, budget)
		err := activateConnectorByMenuAttempts(attemptCtx, tab, connector, keyboard, 1)
		cancel()
		if err == nil {
			return connector, nil
		}
		lastErr = err
	}
	return "", lastErr
}

func orderedConnectorAttempts(connectors []string, retries int) []string {
	attempts := make([]string, 0, len(connectors)*retries)
	for retry := 0; retry < retries; retry++ {
		attempts = append(attempts, connectors...)
	}
	return attempts
}

func deadlineOr(ctx context.Context, fallback time.Time) time.Time {
	if deadline, ok := ctx.Deadline(); ok {
		return deadline
	}
	return fallback
}

func activateConnectorByMenuAttempts(ctx context.Context, tab browser.BrowserTab, connector string, keyboard browser.KeyboardInputTab, maxAttempts int) error {
	var last connectorProbeResult
	var lastMenu connectorMenuSelectResult
	// Rerenders can briefly hide the menu after @. Retry once, clearing only
	// the local empty composer; neither attempt inserts the task or presses Send.
	for attempt := 0; attempt < maxAttempts; attempt++ {
		// If a prior selection never committed, its floating portal may still
		// intercept the editor. Dismiss it *before* focusing/resetting the
		// editor, including on the second attempt.
		if err := clearConnectorBeforeRetry(ctx, tab); err != nil {
			return err
		}
		if err := enterConnectorAtTrigger(ctx, tab, keyboard); err != nil {
			return err
		}
		clicked := false
		pollUntil := time.Now().Add(connectorMenuPollTimeout)
		if deadline, ok := ctx.Deadline(); ok {
			deadline = deadline.Add(-min(250*time.Millisecond, time.Until(deadline)/4))
			if attempt < maxAttempts-1 {
				deadline = time.Now().Add(time.Until(deadline) * time.Duration(maxAttempts-attempt) /
					time.Duration(maxAttempts-attempt+1))
			}
			if deadline.Before(pollUntil) {
				pollUntil = deadline
			}
		}
		for {
			if err := tab.Evaluate(ctx, selectConnectorMenuItemExpression(connector), &lastMenu); err != nil {
				return err
			}
			if lastMenu.Clicked {
				clicked = true
				break
			}
			remaining := time.Until(pollUntil)
			if remaining <= 0 {
				break
			}
			if err := waitConnectorControl(ctx, min(uiPollPopupInterval, remaining)); err != nil {
				return err
			}
		}
		if !clicked {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := clearConnectorBeforeRetry(ctx, tab); err != nil {
				return err
			}
			continue
		}
		if err := pollUI(ctx, 1100*time.Millisecond, uiPollControlInterval, func(pollCtx context.Context) (bool, error) {
			if err := tab.Evaluate(pollCtx, probeConnectorExpression(connector), &last); err != nil {
				return false, err
			}
			return last.Confirmed, nil
		}); err == nil {
			if err := dismissConnectorMentionPicker(ctx, tab); err != nil {
				return err
			}
			var retained connectorProbeResult
			if err := tab.Evaluate(ctx, probeConnectorExpression(connector), &retained); err != nil {
				return err
			}
			if !retained.Confirmed {
				return fmt.Errorf("connector token disappeared while closing the mention menu")
			}
			return nil
		} else if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
			return err
		}
	}
	return fmt.Errorf("ChatGPT connector menu did not resolve the configured plugin after %d bounded attempts (menu_ready=%t available_plugins=%d clicked=%t token_count=%d)", maxAttempts, lastMenu.Ready, lastMenu.AvailableItems, lastMenu.Clicked, last.TokenCount)
}

func activateConnectorByTyping(ctx context.Context, tab browser.BrowserTab, connector string, keyboard browser.KeyboardInputTab) error {
	// A failed floating-list click can leave the menu in front of the editor.
	// Without this cleanup the next route may fail at safeComposer() before
	// the native @+name attempt even begins.
	if err := dismissConnectorMentionPicker(ctx, tab); err != nil {
		return err
	}
	var reset composerResetResult
	if err := tab.Evaluate(ctx, resetComposerForConnectorExpression(), &reset); err != nil {
		return err
	}
	if !reset.Ready {
		return fmt.Errorf("composer reset before keyboard connector fallback was not verified")
	}
	if err := enterConnectorAtTrigger(ctx, tab, keyboard); err != nil {
		return err
	}
	if err := keyboard.InsertText(ctx, connector); err != nil {
		return err
	}
	if err := waitNativeComposerText(ctx, tab, "@"+connector, 1100*time.Millisecond); err != nil {
		return err
	}
	if err := keyboard.PressKey(ctx, " "); err != nil {
		return err
	}
	err := pollUI(ctx, 1400*time.Millisecond, uiPollControlInterval, func(pollCtx context.Context) (bool, error) {
		var proof connectorProbeResult
		if err := tab.Evaluate(pollCtx, probeConnectorExpression(connector), &proof); err != nil {
			return false, err
		}
		return proof.Confirmed, nil
	})
	if err != nil {
		return fmt.Errorf("native typed connector did not resolve to a structured mention: %w", err)
	}
	return nil
}

func waitConnectorControl(ctx context.Context, duration time.Duration) error {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func attachPromptExpression(prompt, connector string) string {
	return fmt.Sprintf(`/*codemcp:attach*/(()=>{%s
%s
const c=safeComposer(),name=%s,chosen=name?connectorTokens(c,name):[];
if(name&&chosen.length!==1)throw new Error('connector mention is not resolved');
if(!name){document.execCommand('selectAll',false);document.execCommand('delete',false);}
else{
  if(!connectorAtStart(c,chosen[0]))throw new Error('connector mention is not at composer start');
  const selection=window.getSelection(),range=document.createRange();range.selectNodeContents(c);range.collapse(false);
  selection.removeAllRanges();selection.addRange(range);
}
const value=%s;
if(!document.execCommand('insertText',false,value)){
  if(name)throw new Error('native composer insertion failed with connector mention');
  c.append(document.createTextNode(value));c.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:value}));
}
const after=name?connectorTokens(c,name):[];
if(name&&after.length!==1)throw new Error('connector mention disappeared during insertion');
if(name&&!connectorAtStart(c,after[0]))throw new Error('connector mention is no longer at composer start');
return {text:norm(name?textAfterConnector(c,after[0]):composerText(c)),connector_count:after.length};})()`,
		composerSafetyPrelude(), connectorMentionPrelude(), jsString(connector), jsString(prompt))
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

// attachPlainPrompt is an explicitly unverified last resort. It replaces the
// composer with the exact literal @name prefix plus prompt and rejects any
// unexpected structured mention so the submitted route cannot be misreported.
func attachPlainPromptExpression(prompt, connector string) string {
	return fmt.Sprintf(`/*codemcp:attach-plain*/(()=>{%s
%s
const c=safeComposer(),name=%s,prefix=%s,task=%s,full=prefix+task;
document.execCommand('selectAll',false);document.execCommand('delete',false);
if((c.innerText||c.textContent||'').trim()!=='')throw new Error('plain connector composer reset failed');
if(!document.execCommand('insertText',false,full)){
  c.append(document.createTextNode(full));c.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:full}));
}
const text=composerText(c);
if(norm(text)!==norm(full))throw new Error('plain connector prompt changed during insertion');
if(connectorTokens(c,name).length!==0)throw new Error('plain fallback unexpectedly created a structured connector mention');
return {text,connector_count:0};})()`,
		composerSafetyPrelude(), connectorMentionPrelude(), jsString(connector), jsString(connectorRoutePrefix(connector)), jsString(prompt))
}

func attachPlainPrompt(ctx context.Context, tab browser.BrowserTab, prompt, connector string) (promptAttachResult, error) {
	if err := dismissConnectorMentionPicker(ctx, tab); err != nil {
		return promptAttachResult{}, err
	}
	if keyboard, ok := tab.(browser.KeyboardInputTab); ok {
		// Native Input.insertText creates editor input events that Lexical/React
		// can observe. A long managed-agent bootstrap must not be inserted via
		// DOM mutation alone: WebView2 can discard that untracked mutation.
		// If the native transport is unavailable, reset and use the DOM fallback.
		var reset composerResetResult
		if err := tab.Evaluate(ctx, resetComposerForConnectorExpression(), &reset); err != nil {
			return promptAttachResult{}, err
		}
		if !reset.Ready {
			return promptAttachResult{}, fmt.Errorf("plain-text composer could not be reset for native input")
		}
		full := connectorRoutePrefix(connector) + prompt
		if err := insertPlainTextChunks(ctx, keyboard, full); err == nil {
			if err := waitNativeComposerText(ctx, tab, full, 900*time.Millisecond); err != nil {
				return promptAttachResult{}, err
			}
			// Inserting a literal @prefix through native CDP can reopen the
			// mention picker even though no plugin item was selected. Close that
			// overlay before inspecting the editor or attempting Send.
			if err := dismissConnectorMentionPicker(ctx, tab); err != nil {
				return promptAttachResult{}, err
			}
			var result promptAttachResult
			if err := tab.Evaluate(ctx, verifyPlainPromptExpression(prompt, connector), &result); err != nil {
				return promptAttachResult{}, err
			}
			return result, nil
		} else if ctx.Err() != nil {
			return promptAttachResult{}, ctx.Err()
		}
		// Native input can fail on older Desktop hosts lacking keyboard CDP.
		// The legacy DOM route below rebuilds the editor from a blank state.
	}
	var result promptAttachResult
	if err := tab.Evaluate(ctx, attachPlainPromptExpression(prompt, connector), &result); err != nil {
		return promptAttachResult{}, err
	}
	return result, nil
}

func insertPlainTextChunks(ctx context.Context, keyboard browser.KeyboardInputTab, value string) error {
	// WebSurface native text input is bounded to 4096 UTF-8 bytes/call. Split
	// only between runes and preserve the complete prompt without truncation.
	const maxChunkBytes = 3072
	for len(value) > 0 {
		end := len(value)
		if end > maxChunkBytes {
			end = maxChunkBytes
			for end > 0 && end < len(value) && (value[end]&0xc0) == 0x80 {
				end--
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := keyboard.InsertText(ctx, value[:end]); err != nil {
			return err
		}
		value = value[end:]
	}
	return nil
}

func verifyPlainPromptExpression(prompt, connector string) string {
	return fmt.Sprintf(`/*codemcp:verify-plain*/(()=>{%s
%s
const c=safeComposer(),name=%s,expected=%s;
const text=composerText(c);
if(norm(text)!==norm(expected))throw new Error('native plain prompt did not persist intact');
if(connectorTokens(c,name).length!==0)throw new Error('native plain prompt unexpectedly created a connector mention');
return {text,connector_count:0};})()`,
		composerSafetyPrelude(), connectorMentionPrelude(), jsString(connector), jsString(connectorRoutePrefix(connector)+prompt))
}

type connectorPickerStatus struct {
	Open bool `json:"open"`
}

func connectorPickerStatusExpression() string {
	return fmt.Sprintf(`/*codemcp:mention-picker-status*/(()=>{%s
if(location.origin!=='https://chatgpt.com')throw new Error('mention picker origin changed');
const panels=[...document.querySelectorAll('[data-mention-list-scroll-area]')].filter(visible);
if(panels.length>1)throw new Error('multiple visible mention menus');
return {open:panels.length===1};})()`, visiblePrelude())
}

// Escape only the verified, single ChatGPT @ picker. This is used solely for
// dismissal, never to synthesize connector selection or Send. React can
// receive this focused-editor keydown when native CDP dispatch is dropped.
func dismissConnectorPickerDOMExpression() string {
	return fmt.Sprintf(`/*codemcp:mention-picker-dismiss*/(()=>{%s
const c=readComposer(),menus=[...document.querySelectorAll('[data-mention-list-scroll-area]')].filter(visible);
if(menus.length>1)throw new Error('multiple mention pickers before dismissal');
if(menus.length===0)return {attempted:false};
c.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));
return {attempted:true};})()`, connectorReadOnlyComposerPrelude())
}

func dismissConnectorMentionPicker(ctx context.Context, tab browser.BrowserTab) error {
	isOpen := func(probeCtx context.Context) (bool, error) {
		var status connectorPickerStatus
		if err := tab.Evaluate(probeCtx, connectorPickerStatusExpression(), &status); err != nil {
			return false, err
		}
		return status.Open, nil
	}
	closed := func(probeCtx context.Context) (bool, error) {
		open, err := isOpen(probeCtx)
		return !open, err
	}
	open, err := isOpen(ctx)
	if err != nil || !open {
		return err
	}
	if keyboard, ok := tab.(browser.KeyboardInputTab); ok {
		// CDP may report success yet never deliver the native key event.
		// Check DOM state rather than trusting the callback response.
		if keyboard.PressKey(ctx, "\x1b") == nil {
			if err := pollUI(ctx, 350*time.Millisecond, uiPollInputInterval, closed); err == nil {
				return nil
			} else if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
				return err
			}
		}
	}
	var dismissal struct {
		Attempted bool `json:"attempted"`
	}
	if err := tab.Evaluate(ctx, dismissConnectorPickerDOMExpression(), &dismissal); err != nil {
		return err
	}
	if err := pollUI(ctx, 350*time.Millisecond, uiPollInputInterval, closed); err == nil {
		return nil
	} else if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
		return err
	}
	return fmt.Errorf("ChatGPT mention menu remained open after bounded native and DOM dismissal")
}

// The plain-text Send path checks the full prefix+body and ensures that no
// structured token was silently added between attachment and submission.
func activatePlainSendExpression(connector, prompt string) string {
	return fmt.Sprintf(`/*codemcp:send-plain*/(async()=>{%s
%s
%s
const c=safeComposer(),name=%s,expected=%s;
const form=c.closest('form');
const integrity=s=>(s||'').replace(/\r\n/g,'\n').trim();
const sent=await pollUI(()=>{
  const sends=[...form.querySelectorAll(%s)].filter(visible);
  if(sends.length>1)throw new Error('send control is ambiguous');
  if(sends.length===1&&sends[0].disabled!==true&&sends[0].getAttribute('aria-disabled')!=='true'){
    if(safeComposer()!==c)throw new Error('composer replaced before plain fallback Send');
    if(integrity(composerText(c))!==integrity(expected))throw new Error('plain connector prompt changed before Send');
    if(connectorTokens(c,name).length!==0)throw new Error('unexpected structured mention in plain fallback');
    if([...document.querySelectorAll('[data-mention-list-scroll-area]')].some(visible))throw new Error('mention picker still open before plain fallback Send');
    sends[0].click();return true;
  }
  return false;
},4000,uiPollControl);
if(!sent)throw new Error('send control did not become ready');
return {activated:true};})()`,
		composerSafetyPrelude(), connectorMentionPrelude(), pagePollingPrelude(), jsString(connector), jsString(connectorRoutePrefix(connector)+prompt), jsString(SendButtonSelector))
}

func activatePlainSend(ctx context.Context, tab browser.BrowserTab, connector, prompt string) (sendResult, error) {
	var result sendResult
	if err := tab.Evaluate(ctx, activatePlainSendExpression(connector, prompt), &result); err != nil {
		return sendResult{}, err
	}
	return result, nil
}

func activateSendExpression(connector ...string) string {
	name := ""
	prompt := ""
	if len(connector) != 0 {
		name = connector[0]
	}
	if len(connector) > 1 {
		prompt = connector[1]
	}
	return fmt.Sprintf(`/*codemcp:send*/(async()=>{%s
%s
%s
const name=%s,expected=%s;
const composer=safeComposer(),form=composer.closest('form');
const sent=await pollUI(()=>{
  const sends=[...form.querySelectorAll(%s)].filter(visible);
  if(sends.length>1)throw new Error('send control is ambiguous');
  if(sends.length===1){
    const send=sends[0];
    if(!send.disabled&&send.getAttribute('aria-disabled')!=='true'){
      const current=safeComposer();
      if(current!==composer)throw new Error('composer changed before submission');
      if(name){const chosen=connectorTokens(current,name);
        if(chosen.length!==1||!connectorAtStart(current,chosen[0]))throw new Error('connector mention lost before submission');
        if(expected&&norm(textAfterConnector(current,chosen[0]))!==norm(expected))throw new Error('structured connector prompt changed before Send');
      }else if(expected&&norm(composerText(current))!==norm(expected))throw new Error('composer prompt changed before Send');
      send.click();return true;
    }
  }
  return false;
},4000,uiPollControl);
if(!sent)throw new Error('send control did not become ready');
return {activated:true};})()`,
		composerSafetyPrelude(), connectorMentionPrelude(), pagePollingPrelude(), jsString(name), jsString(prompt), jsString(SendButtonSelector))
}

func activateSend(ctx context.Context, tab browser.BrowserTab, connector, prompt string) (sendResult, error) {
	var result sendResult
	if err := tab.Evaluate(ctx, activateSendExpression(connector, prompt), &result); err != nil {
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
%s
if(location.origin!=='https://chatgpt.com'||location.pathname!=='/'||new URL(location.href).searchParams.get('temporary-chat')!=='true')throw new Error('onboarding requires Temporary Chat');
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
const closed=await pollUI(()=>{
  const now=visibleDialogs();
  if(now.length===0)return true;
  if(now.length!==1||!recognized(now[0]))throw new Error('unrelated dialog replaced Temporary Chat onboarding');
  return false;
},500,uiPollInput);
return {pending:!closed,clicked:true};
})()`, visiblePrelude(), pagePollingPrelude(), allowClick)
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
