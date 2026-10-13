package chatgptweb

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"strings"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

// This guard is installed before navigating the managed agent tab. It
// intercepts Clipboard API writes and native execCommand copy/cut inside
// the page; it never reads, writes or restores the OS clipboard.
//
// This is a best-effort guard, not proof of native Windows clipboard
// isolation. Any missing guard, ambiguous action or capture failure leaves
// the existing plaintext result intact.

//go:embed assistant_copy_guard.js
var pageCopyGuardSource string

type guardedPageCopy struct{}

func (guardedPageCopy) Prepare(ctx context.Context, tab browser.BrowserTab) error {
	target, ok := tab.(browser.DocumentScriptTab)
	if !ok {
		return errors.New("page document-start interception is not available")
	}
	return target.InstallDocumentScript(ctx, pageCopyGuardSource)
}

type pageCopyResult struct {
	Status string `json:"status"`
	Text   string `json:"text"`
}

func (guardedPageCopy) Capture(ctx context.Context, tab browser.BrowserTab, turnKey string) (string, error) {
	const expression = `/*codemcp:page-copy*/(async()=>{
const key=%s,gate=globalThis.__codemcpPageCopyGate;
if(!gate?.ready)return {status:'guard_not_ready'};
if(location.origin!=='https://chatgpt.com'||!new URL(location.href).searchParams.has('temporary-chat'))return {status:'wrong_surface'};
const visible=el=>Boolean(el?.isConnected&&el.getClientRects().length);
const candidates=[...document.querySelectorAll('[data-turn-key]')].filter(visible).filter(turn=>
  turn.querySelector('[data-conversation-role="assistant"],[data-message-author-role="assistant"]'));
const assistants=candidates.filter(turn=>!candidates.some(other=>other!==turn&&other.contains(turn)));
const latest=assistants.at(-1);
if(!latest||latest.getAttribute('data-turn-key')!==key||
   assistants.filter(turn=>turn.getAttribute('data-turn-key')===key).length!==1)return {status:'turn_changed'};
const controls=[...latest.querySelectorAll('.turn-action-controls')].filter(visible)
  .filter(bar=>bar.closest('[data-turn-key]')===latest);
if(controls.length!==1)return {status:'missing_action_bar'};
const buttons=[...controls[0].querySelectorAll('button[aria-label="Copy"]')].filter(visible)
  .filter(button=>button.closest('.turn-action-controls')===controls[0]);
if(buttons.length!==1||buttons[0].disabled||
   buttons[0].getAttribute('aria-disabled')==='true')return {status:'ambiguous_copy'};
if(!gate.begin())return {status:'guard_not_armed'};
let clicked=false;
try{
  buttons[0].click();clicked=true;
  await new Promise(resolve=>setTimeout(resolve,180));
  const result=await gate.finish();
  if(!clicked||result.status!=='captured'||typeof result.text!=='string'||!result.text.trim())
    return {status:'no_verified_markdown'};
  if(!buttons[0].isConnected||latest!==assistants.at(-1)||latest.getAttribute('data-turn-key')!==key)
    return {status:'stale_turn'};
  return result;
}catch{
  await gate.finish();
  return {status:'copy_handler_failed'};
}
})()`
	var output pageCopyResult
	if err := tab.Evaluate(ctx, fmt.Sprintf(expression, jsString(turnKey)), &output); err != nil {
		return "", err
	}
	if output.Status != "captured" || strings.TrimSpace(output.Text) == "" {
		return "", fmt.Errorf("assistant Copy Markdown unavailable (%s)", output.Status)
	}
	return output.Text, nil
}
