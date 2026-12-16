/*codemcp:surface*/(()=>{__PRELUDE__
const norm=s=>(s||'').replace(/\s+/g,' ').trim();
const composers=[...document.querySelectorAll(__COMPOSER__)].filter(visible);
const composer=composers.length===1?composers[0]:null;
const users=[...document.querySelectorAll(__USER_TURN__)].filter(visible);
const assistants=[...document.querySelectorAll(__ASSISTANT_TURN__)].filter(visible);
const latest=assistants.length?assistants[assistants.length-1]:null;
const answerRoots=latest?[...latest.querySelectorAll(__ANSWER__)].filter(visible).filter(el=>!el.parentElement?.closest(__ANSWER__)):[];
// While a turn is still working its answer block holds a `role=status` line (`Thinking…`, the connector's name): not answer text.
const statusLines=[...(latest?latest.querySelectorAll('[role="status"]'):[])].map(el=>(el.innerText||el.textContent||'').trim()).filter(Boolean);
const stripStatus=t=>statusLines.reduce((acc,s)=>acc.replace(s,''),t).trim();
const answerText=answerRoots.map(root=>stripStatus((root.innerText||root.textContent||'').trim())).filter(Boolean).join('\n\n').trim();
const completion=latest?[...document.querySelectorAll(__COMPLETION__)].filter(visible).some(el=>latest.contains(el)||(latest.compareDocumentPosition(el)&Node.DOCUMENT_POSITION_FOLLOWING)):false;
const stops=[...document.querySelectorAll(__STOP__)].filter(visible);
const generating=stops.length>=1;
// The status line shows a generic word while the model only thinks and the connector's name while it calls one. The
// name is also the text of the chip in the latest user turn, so the two are compared instead of any wording.
const lastUser=users.length?norm(users[users.length-1].textContent):'';
const tool=generating&&latest?[...latest.querySelectorAll(__TOOL__)].filter(visible).some(el=>{const t=norm(el.textContent);return t!==''&&lastUser.includes(t);}):false;
const alerts=[...document.querySelectorAll(__ALERTS__)].filter(visible).map(el=>norm(el.textContent));
// A confirmation prompt (Google asks to confirm write actions) is DETECTED here; the approve script presses it.
const scopes=[...document.querySelectorAll(__APPROVAL__)].filter(visible);if(latest)scopes.push(latest);
const approvalWords=/^(confirm|allow once|always allow|allow always|allow|approve|deny|don.?t allow|decline|reject)$/i;
const approval=scopes.some(scope=>[...scope.querySelectorAll('button,[role="button"]')].filter(visible).some(b=>approvalWords.test(norm(b.innerText||b.textContent))));
const body=norm((document.body&&document.body.innerText)||'').slice(0,4000);
const privacy=/(gemini apps )?activity is (off|paused)|turn on (gemini apps )?activity/i.test(body)?'history_off':(new URL(location.href).searchParams.has('temp')||/temporary chat/i.test(norm(document.querySelector('[data-test-id="temp-chat-button"][aria-pressed="true"]')?.getAttribute('aria-label'))) ?'temporary':'history_unknown');
return {origin:location.origin,path:location.pathname,fresh_surface:location.origin===__ORIGIN__&&/^(\/u\/\d+)?\/app\/?$/.test(location.pathname)&&users.length===0,composer_count:composers.length,composer_text:(composer?.textContent||'').trim(),user_turns:users.length,assistant_turns:assistants.length,latest_assistant_text:answerText,completion_action_visible:completion,generating,tool_active:tool,
rate_limited:alerts.some(t=>/too many requests|rate limit|reached (your|the) .{0,40}limit|usage limit|try again later/i.test(t)),
session_expired:alerts.some(t=>/session (has )?expired|(log|sign) in again/i.test(t)),
upstream_error:alerts.some(t=>/something went wrong|an error occurred|couldn.?t (complete|process)|unable to (send|respond)/i.test(t))||[...document.querySelectorAll(__RETRY__)].some(visible),
provider_approval_pending:approval,privacy,notice:(()=>{const hit=alerts.find(t=>/something went wrong|an error occurred|couldn.?t (complete|process)|unable to (send|respond)/i.test(t));if(hit)return hit.slice(0,200);const r=[...document.querySelectorAll(__RETRY__)].find(visible);return r?norm((r.closest('[role="alert"],model-response,[data-test-id="model-response"]')||r.parentElement||r).textContent).slice(0,200):'';})()};})()
