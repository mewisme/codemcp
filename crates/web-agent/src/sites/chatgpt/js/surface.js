/*codemcp:surface*/(async()=>{__PRELUDE__
const composers=[...document.querySelectorAll(__COMPOSER__)].filter(visible);
const composer=composers.length===1?composers[0]:null;
const form=composer?.closest('form')??null;
const users=[...document.querySelectorAll(__USER_TURN__)].filter(visible);
const assistants=[...document.querySelectorAll(__ASSISTANT_TURN__)].filter(visible);
const latest=assistants.length?assistants[assistants.length-1]:null;
const answerRootSelector='.markdown, [data-message-author-role="assistant"] .puik-root.not-markdown > [class*="_DilResponseRoot"], [data-markdown-text-style="assistant-message"]';
const answerCandidates=latest?[...latest.querySelectorAll(answerRootSelector)].filter(visible).filter(candidate=>!candidate.parentElement?.closest(answerRootSelector)):[];
const statusContainers=latest?[...latest.querySelectorAll('[data-streaming-response-status]')].filter(visible):[];
const firstStatus=statusContainers[0];
const activityContainers=latest?[...latest.querySelectorAll('[data-chatgpt-agent-turn-start]')].map(marker=>marker.parentElement).filter(Boolean):[];
const answerRoots=answerCandidates.filter(candidate=>!candidate.closest('[data-streaming-response-status]')&&!candidate.closest('[data-testid^="cot-v5"]')&&!(firstStatus&&(candidate.compareDocumentPosition(firstStatus)&Node.DOCUMENT_POSITION_FOLLOWING))&&!(!candidate.closest('[data-content-search-unit-key]')&&activityContainers.some(container=>container.contains(candidate))));
const answerText=answerRoots.map(root=>(root.innerText||root.textContent||'').trim()).filter(Boolean).join('\n\n').trim();
const completion=latest?[...document.querySelectorAll(__COMPLETION__)].filter(visible).some(el=>latest.compareDocumentPosition(el)&Node.DOCUMENT_POSITION_FOLLOWING):false;
const stop=form?[...form.querySelectorAll(__STOP__)].filter(visible):[];
const send=form?[...form.querySelectorAll(__SEND__)].filter(visible):[];
const tool=latest?[...latest.querySelectorAll('[data-testid*="tool"], [data-tool-call-id], [data-mcp-tool], [data-state="running"], [data-testid*="connector"]')].some(visible):false;
const alerts=[...document.querySelectorAll('[role="alert"],[role="dialog"]')].filter(visible).map(el=>(el.textContent||'').replace(/\s+/g,' ').trim());
return {origin:location.origin,path:location.pathname,fresh_surface:location.origin===__ORIGIN__&&location.pathname==='/'&&new URL(location.href).searchParams.get('temporary-chat')==='true',composer_count:composers.length,composer_text:(composer?.textContent||'').trim(),user_turns:users.length,assistant_turns:assistants.length,latest_assistant_text:answerText,completion_action_visible:completion,generating:stop.length===1,tool_active:tool,rate_limited:alerts.some(t=>/too many requests|making requests too quickly/i.test(t)),session_expired:alerts.some(t=>/session has expired/i.test(t)),upstream_error:Boolean(document.querySelector('[data-testid="regenerate-thread-error-button"]'))||alerts.some(t=>/something went wrong[\s\S]*help\.openai\.com/i.test(t)),notice:(()=>{const hit=alerts.find(t=>/something went wrong[\s\S]*help\.openai\.com/i.test(t));return hit?hit.slice(0,200):'';})(),send_visible:send.length===1,send_enabled:send.length===1&&!send[0].disabled&&send[0].getAttribute('aria-disabled')!=='true'};})()