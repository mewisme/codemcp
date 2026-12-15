/*codemcp:surface*/(()=>{__PRELUDE__
const norm=s=>(s||'').replace(/\s+/g,' ').trim();
const composers=[...document.querySelectorAll(__COMPOSER__)].filter(visible);
const composer=composers.length===1?composers[0]:null;
const box=composer?(composer.closest('fieldset')||composer.closest('form')):null;
const users=[...document.querySelectorAll(__USER_TURN__)].filter(visible);
const assistants=[...document.querySelectorAll(__ASSISTANT_TURN__)].filter(visible).filter(el=>!el.parentElement?.closest(__ASSISTANT_TURN__));
const latest=assistants.length?assistants[assistants.length-1]:null;
const answerRoots=latest?[...latest.querySelectorAll(__ANSWER__)].filter(visible).filter(el=>!el.parentElement?.closest(__ANSWER__)):[];
const answerText=answerRoots.map(root=>(root.innerText||root.textContent||'').trim()).filter(Boolean).join('\n\n').trim();
const completion=latest?[...document.querySelectorAll(__COMPLETION__)].filter(visible).some(el=>latest.contains(el)||(latest.compareDocumentPosition(el)&Node.DOCUMENT_POSITION_FOLLOWING)):false;
const stops=[...document.querySelectorAll(__STOP__)].filter(visible);
const generating=stops.length>=1||(latest?latest.getAttribute('data-is-streaming')==='true':false);
const tool=generating&&latest?[...latest.querySelectorAll(__TOOL__)].some(visible):false;
const alerts=[...document.querySelectorAll(__ALERTS__)].filter(visible).map(el=>norm(el.textContent));
// A permission prompt is only DETECTED: the person decides, no script here ever clicks it.
const scopes=[...document.querySelectorAll(__APPROVAL__)].filter(visible);if(latest)scopes.push(latest);
const approvalWords=/^(allow once|always allow|allow always|allow|deny|reject|don.?t allow|approve)$/i;
const approval=scopes.some(scope=>[...scope.querySelectorAll('button,[role="button"]')].filter(visible).some(b=>approvalWords.test(norm(b.innerText||b.textContent))));
const incognito=Boolean(document.querySelector(__INCOGNITO__));
return {origin:location.origin,path:location.pathname,fresh_surface:location.origin===__ORIGIN__&&location.pathname==='/new'&&incognito,composer_count:composers.length,composer_text:(composer?.textContent||'').trim(),user_turns:users.length,assistant_turns:assistants.length,latest_assistant_text:answerText,completion_action_visible:completion,generating,tool_active:tool,
rate_limited:alerts.some(t=>/too many requests|rate limit|usage limit|message limit|reached (your|the) .{0,40}limit/i.test(t)),
session_expired:alerts.some(t=>/session (has )?expired|(log|sign) in again/i.test(t)),
upstream_error:alerts.some(t=>/something went wrong|an error occurred|failed to (send|respond)|unable to (send|respond)/i.test(t)),
provider_approval_pending:approval,privacy:incognito?'incognito':'history_on'};})()
