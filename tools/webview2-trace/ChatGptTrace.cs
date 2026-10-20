using System.Text.Json;

namespace CodeMcp.WebView2Trace;

internal sealed partial class TraceWindow
{
    private const string TemporaryChat = "https://chatgpt.com/?temporary-chat=true";
    private bool effortTraceAttempted;
    private bool effortTraceVerified;

    private const string ChatStateScript = """
    (()=>{
      const shown=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'};
      const editors=[...document.querySelectorAll('[data-testid="prompt-textarea"],#prompt-textarea,[contenteditable="true"][data-lexical-editor="true"],[contenteditable="true"][role="textbox"]')].filter(shown);
      const messages=[...document.querySelectorAll('[data-message-author-role]')];
      const turns=[...document.querySelectorAll('[data-testid^="conversation-turn-"],[data-turn]')];
      return {temporary:location.origin==='https://chatgpt.com'&&location.pathname==='/'&&new URL(location.href).searchParams.get('temporary-chat')==='true',
        pathType:location.pathname==='/'?'root':location.pathname.startsWith('/c/')?'conversation':'other',
        editorCount:editors.length,composerEmpty:editors.length===1&&(editors[0].innerText||editors[0].textContent||'').trim()==='',
        userTurns:messages.filter(e=>e.getAttribute('data-message-author-role')==='user').length,
        assistantTurns:messages.filter(e=>e.getAttribute('data-message-author-role')==='assistant').length,
        totalTurnElements:turns.length,
        roleSamples:messages.slice(0,5).map(e=>e.getAttribute('data-message-author-role')),
        generating:!!document.querySelector('[data-testid="stop-button"]')};
    })()
    """;

    private const string PostSubmitDiagnosticScript = """
    (()=>{
      const main=[...document.querySelectorAll('main')];
      const info=e=>({tag:e.tagName.toLowerCase(),role:e.getAttribute('role'),testid:e.getAttribute('data-testid')});
      const messageLike=[...document.querySelectorAll('[data-message-author-role],[data-testid*="turn"],[data-testid*="message"],[data-turn]')];
      const alerts=[...document.querySelectorAll('[role="alert"],[role="status"]')];
      const buttons=[...document.querySelectorAll('main button')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0});
      return {mainCount:main.length,mainExcerpt:main.map(e=>(e.innerText||'').slice(-450)).slice(0,2),
        messages:messageLike.length,messageElements:messageLike.slice(0,14).map(info),
        alerts:alerts.slice(0,5).map(e=>(e.innerText||'').slice(0,180)),
        buttons:buttons.slice(-12).map(e=>({text:(e.innerText||'').slice(0,35),title:e.getAttribute('title'),testid:e.getAttribute('data-testid')}))};
    })()
    """;

    private static string SubmissionProofScript(string name, string prompt) =>
        "(()=>{const name=" + JsonSerializer.Serialize(name) + ",expected=" + JsonSerializer.Serialize(prompt) + ";" + """
        const normalize=s=>(s||'').replace(/\s+/g,' ').trim();
        const editors=[...document.querySelectorAll('[data-testid="prompt-textarea"],#prompt-textarea,[contenteditable="true"][data-lexical-editor="true"],[contenteditable="true"][role="textbox"]')]
          .filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0});
        const main=document.querySelector('main');
        const chatText=normalize(main?.innerText);
        const promptSeen=normalize(expected).length>0&&chatText.includes(normalize(expected));
        const connectorSeen=chatText.includes(normalize(name));
        const composerEmpty=editors.length===1&&normalize(editors[0].innerText||editors[0].textContent)==='';
        const conversation=location.origin==='https://chatgpt.com'&&location.pathname.startsWith('/c/');
        return {ok:conversation&&composerEmpty&&promptSeen&&connectorSeen,conversation,composerEmpty,promptSeen,connectorSeen};
        })()
        """;

    private const string EffortTriggerScript = """
    (()=>{
      const shown=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'};
      const editors=[...document.querySelectorAll('[data-testid="prompt-textarea"],#prompt-textarea,[contenteditable="true"][data-lexical-editor="true"],[contenteditable="true"][role="textbox"]')].filter(shown);
      if(editors.length!==1)return {ok:false,reason:'editor_ambiguous'};
      const form=editors[0].closest('form');if(!form)return {ok:false,reason:'form_missing'};
      const region=form.parentElement&&form.parentElement!==document.body?form.parentElement:form;
      const buttons=[...region.querySelectorAll('button')].filter(shown);
      const special=buttons.filter(e=>/effort|thinking|intelligence/i.test((e.getAttribute('data-testid')||'')+' '+(e.getAttribute('aria-label')||'')));
      const popups=buttons.filter(e=>(e.getAttribute('aria-haspopup')==='menu'||e.getAttribute('aria-haspopup')==='listbox'||e.hasAttribute('aria-expanded'))&&
        (e.innerText||e.textContent||'').trim()!=='');
      const choices=special.length?special:popups;
      if(choices.length!==1)return {ok:false,reason:'trigger_ambiguous',count:choices.length};
      const e=choices[0],r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
      const hit=document.elementFromPoint(x,y);
      return {ok:!!hit&&(hit===e||e.contains(hit)),x,y};
    })()
    """;

    private const string EffortSliderScript = """
    (()=>{
      const shown=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'};
      const rows=[...document.querySelectorAll('[role="menuitem"][data-reasoning-slider="true"]')].filter(shown);
      if(rows.length!==1)return {ok:false,reason:'power_row_ambiguous',count:rows.length};
      const thumbs=[...rows[0].querySelectorAll('[role="slider"][aria-valuenow]')];
      if(thumbs.length!==1)return {ok:false,reason:'slider_thumb_ambiguous'};
      const thumb=thumbs[0];rows[0].focus();
      const minimum=Number(thumb.getAttribute('aria-valuemin')),
            maximum=Number(thumb.getAttribute('aria-valuemax')),
            current=Number(thumb.getAttribute('aria-valuenow'));
      if(!Number.isSafeInteger(minimum)||!Number.isSafeInteger(maximum)||!Number.isSafeInteger(current)||
         maximum<=minimum||maximum-minimum>20||current<minimum||current>maximum)
         return {ok:false,reason:'slider_bounds_invalid'};
      return {ok:document.activeElement===rows[0],minimum,maximum,current};
    })()
    """;

    private const string FocusEmptyComposerScript = """
    (()=>{
      const nodes=[...document.querySelectorAll('[data-testid="prompt-textarea"],#prompt-textarea,[contenteditable="true"][data-lexical-editor="true"],[contenteditable="true"][role="textbox"]')]
        .filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0});
      if(nodes.length!==1)return {ok:false,reason:'editor_ambiguous'};
      const e=nodes[0];if(!e.closest('form')||!e.isContentEditable||
        (e.innerText||e.textContent||'').trim()!=='')return {ok:false,reason:'editor_not_empty'};
      e.focus();const selection=window.getSelection(),range=document.createRange();
      range.selectNodeContents(e);range.collapse(false);selection.removeAllRanges();selection.addRange(range);
      return {ok:document.activeElement===e};
    })()
    """;

    private const string AtTriggerScript = """
    (()=>{
      const editors=[...document.querySelectorAll('[data-testid="prompt-textarea"],#prompt-textarea,[contenteditable="true"][data-lexical-editor="true"],[contenteditable="true"][role="textbox"]')]
        .filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0});
      if(editors.length!==1)return {ok:false};
      const text=(editors[0].innerText||editors[0].textContent||'').trim();
      return {ok:text==='@',duplicate:text==='@@',empty:text===''};
    })()
    """;

    private const string CloseEffortPopupScript = """
    (()=>{
      const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0};
      const open=[...document.querySelectorAll('[role="menuitem"][data-reasoning-slider="true"]')].filter(visible);
      return {closed:open.length===0};
    })()
    """;

    private static string PluginMenuScript(string name) =>
        "(()=>{const name=" + JsonSerializer.Serialize(name) + ";" + """
        const shown=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'};
        const canon=s=>(s||'').replace(/\s+/g,' ').trim().toLocaleLowerCase();
        const menus=[...document.querySelectorAll('[data-composer-overlay-floating-ui="true"] [data-mention-list-scroll-area]')].filter(shown);
        if(menus.length!==1)return {ready:false,reason:'mention_menu_unavailable',count:menus.length};
        const sections=[...menus[0].querySelectorAll('[data-mention-section-id="plugins"]')].filter(shown);
        if(sections.length!==1)return {ready:false,reason:'plugin_section_unavailable',count:sections.length};
        const buttons=[...sections[0].querySelectorAll(':scope > [data-mention-section-items] > button[data-list-navigation-item="true"]')].filter(shown);
        const text=b=>b.querySelector('[data-menu-row-content] span.min-w-0.truncate.shrink-0')?.textContent||'';
        const matches=buttons.filter(b=>canon(text(b))===canon(name));
        if(matches.length!==1)return {ready:false,reason:'plugin_match_not_unique',matches:matches.length,available:buttons.length};
        const b=matches[0];if(b.disabled||b.getAttribute('aria-disabled')==='true')return {ready:false,reason:'plugin_disabled'};
        const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);
        if(!hit||hit!==b&&!b.contains(hit))return {ready:false,reason:'plugin_obscured'};
        return {ok:true,ready:true,x,y};
        })()
        """;

    private static string MentionProbeScript(string name, string? prompt = null) =>
        "(()=>{const name=" + JsonSerializer.Serialize(name) + ",expected=" + JsonSerializer.Serialize(prompt) + ";" + """
        const editors=[...document.querySelectorAll('[data-testid="prompt-textarea"],#prompt-textarea,[contenteditable="true"][data-lexical-editor="true"],[contenteditable="true"][role="textbox"]')]
          .filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0});
        if(editors.length!==1)return {ok:false,reason:'editor_ambiguous'};
        const editor=editors[0],canon=s=>(s||'').replace(/\s+/g,' ').trim().replace(/^@/,'').toLocaleLowerCase();
        const tokens=[...editor.querySelectorAll('[data-id^="plugin:"][data-keyword],[app-mention-display-name]')].filter(el=>
          [el.getAttribute('app-mention-display-name'),el.getAttribute('data-keyword'),el.getAttribute('aria-label')].some(v=>v!==null&&canon(v)===canon(name)));
        if(tokens.length!==1)return {ok:false,reason:'connector_token_count',count:tokens.length};
        const before=document.createRange();before.setStart(editor,0);before.setEndBefore(tokens[0]);
        if(before.toString().trim()!=='')return {ok:false,reason:'connector_not_first'};
        const after=document.createRange();after.selectNodeContents(editor);after.setStartAfter(tokens[0]);
        const trailing=after.toString().replace(/\r\n/g,'\n').trim();
        if(expected!==null&&trailing!==expected.trim())return {ok:false,reason:'prompt_mismatch',length:trailing.length};
        return {ok:true,connectorCount:1,promptVerified:expected!==null};
        })()
        """;

    private const string FocusAfterMentionScript = """
    (()=>{
      const editors=[...document.querySelectorAll('[data-testid="prompt-textarea"],#prompt-textarea,[contenteditable="true"][data-lexical-editor="true"],[contenteditable="true"][role="textbox"]')]
        .filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0});
      if(editors.length!==1)return {ok:false};
      const editor=editors[0];editor.focus();
      const selection=window.getSelection(),range=document.createRange();
      range.selectNodeContents(editor);range.collapse(false);selection.removeAllRanges();selection.addRange(range);
      return {ok:document.activeElement===editor};
    })()
    """;

    private const string SendPositionScript = """
    (()=>{
      const editors=[...document.querySelectorAll('[data-testid="prompt-textarea"],#prompt-textarea,[contenteditable="true"][data-lexical-editor="true"],[contenteditable="true"][role="textbox"]')]
        .filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0});
      if(editors.length!==1)return {ok:false};
      const form=editors[0].closest('form');if(!form)return {ok:false};
      const candidates=[...form.querySelectorAll('[data-testid="send-button"],button[type="submit"]')].filter(e=>{
        const r=e.getBoundingClientRect();return r.width>0&&r.height>0});
      if(candidates.length!==1)return {ok:false,reason:'send_ambiguous',count:candidates.length};
      const b=candidates[0];if(b.disabled||b.getAttribute('aria-disabled')==='true')return {ok:false,reason:'send_disabled'};
      const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);
      if(!hit||hit!==b&&!b.contains(hit))return {ok:false,reason:'send_obscured'};
      return {ok:true,x,y};
    })()
    """;

    private async Task<JsonElement> ChatStepAsync(string stage, string expression)
    {
        var result = await EvaluateAsync(expression);
        log.Write("chatgpt-trace", new { stage, result });
        return result;
    }

    private static bool True(JsonElement result, string name) =>
        result.TryGetProperty(name, out var property) && property.ValueKind == JsonValueKind.True;

    private static int Number(JsonElement result, string name) => result.GetProperty(name).GetInt32();

    private static void Verify(JsonElement result, string property, string stage)
    {
        if (!True(result, property)) throw new InvalidOperationException($"ChatGPT trace failed at {stage}");
    }

    private async Task<JsonElement> WaitChatStepAsync(string stage, string expression, int timeoutMs = 9000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        JsonElement last = default;
        while (DateTime.UtcNow < deadline)
        {
            last = await EvaluateAsync(expression);
            if (True(last, "ok") || True(last, "ready") || True(last, "closed"))
            {
                log.Write("chatgpt-trace", new { stage, result = last });
                return last;
            }
            await Task.Delay(120);
        }
        log.Write("chatgpt-trace-timeout", new { stage, result = last });
        throw new TimeoutException($"ChatGPT trace timed out at {stage}");
    }

    private async Task<JsonElement> EnsureTemporaryComposerAsync(bool empty)
    {
        var state = await EvaluateAsync(ChatStateScript);
        if (!True(state, "temporary"))
        {
            await NavigateAsync(TemporaryChat);
            state = await EvaluateAsync(ChatStateScript);
        }
        var deadline = DateTime.UtcNow.AddSeconds(18);
        while (DateTime.UtcNow < deadline && (!True(state, "temporary") || Number(state, "editorCount") != 1))
        {
            await Task.Delay(180);
            state = await EvaluateAsync(ChatStateScript);
        }
        if (!True(state, "temporary") || Number(state, "editorCount") != 1 ||
            Number(state, "userTurns") != 0 || Number(state, "assistantTurns") != 0 || True(state, "generating") ||
            empty && !True(state, "composerEmpty"))
            throw new InvalidOperationException("ChatGPT trace requires a fresh, idle Temporary Chat with one composer");
        log.Write("chatgpt-trace", new { stage = "temporary-chat-preflight", result = state });
        return state;
    }

    private async Task ClickAtAsync(JsonElement position)
    {
        Verify(position, "ok", "click-target");
        var x = (int)Math.Round(position.GetProperty("x").GetDouble());
        var y = (int)Math.Round(position.GetProperty("y").GetDouble());
        foreach (var type in new[] { "mousePressed", "mouseReleased" })
            await browser.CoreWebView2.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent",
                JsonSerializer.Serialize(new { type, x, y, button = "left", clickCount = 1 }));
    }

    private async Task<object> TraceEffortAsync(TraceCommand command)
    {
        effortTraceAttempted = true;
        effortTraceVerified = false;
        await EnsureTemporaryComposerAsync(empty: true);
        var targetLevel = command.Optional("level") ?? "high";
        if (targetLevel is not ("medium" or "high"))
            throw new ArgumentException("Effort trace level must be medium or high");
        var trigger = await WaitChatStepAsync("effort-trigger", EffortTriggerScript, 15000);
        await ClickAtAsync(trigger);
        var slider = await WaitChatStepAsync("effort-slider", EffortSliderScript);
        var minimum = Number(slider, "minimum");
        var maximum = Number(slider, "maximum");
        var desired = targetLevel == "high" ? maximum : minimum + 1;
        if (desired <= minimum || desired > maximum) throw new InvalidOperationException("Requested non-first effort tick unavailable");
        var current = Number(slider, "current");
        while (current != desired)
        {
            var direction = desired > current ? "ArrowRight" : "ArrowLeft";
            await SendKeyAsync(direction);
            var expected = current + (direction == "ArrowRight" ? 1 : -1);
            var deadline = DateTime.UtcNow.AddMilliseconds(900);
            do
            {
                await Task.Delay(65);
                slider = await EvaluateAsync(EffortSliderScript);
                if (!True(slider, "ok") || Number(slider, "minimum") != minimum || Number(slider, "maximum") != maximum)
                    throw new InvalidOperationException("Effort slider bounds or focus changed");
                if (Number(slider, "current") == expected) break;
                if (Number(slider, "current") != current) throw new InvalidOperationException("Effort slider skipped a tick");
            } while (DateTime.UtcNow < deadline);
            if (Number(slider, "current") != expected) throw new TimeoutException("Native effort key did not move slider");
            current = expected;
            log.Write("chatgpt-trace", new { stage = "effort-verified-step", current, minimum, maximum });
        }
        await SendKeyAsync("Escape");
        var closed = await WaitChatStepAsync("effort-popup-closed", CloseEffortPopupScript, 2500);
        Verify(closed, "closed", "effort-popup-closed");
        effortTraceVerified = true;
        return new { level = targetLevel, current, maximum, verified = true };
    }

    private async Task<object> TraceConnectorPromptAsync(TraceCommand command)
    {
        if (effortTraceAttempted && !effortTraceVerified)
            throw new InvalidOperationException("Previous effort trace failed; refusing to insert or submit a prompt");
        var prompt = command.Optional("prompt") ?? "CodeMCP Temporary Chat trace: please reply with a brief confirmation.";
        if (string.IsNullOrWhiteSpace(prompt) || prompt.Length > 6000 || prompt.Any(char.IsControl))
            throw new ArgumentException("Temporary Chat trace prompt must be 1..6000 printable characters");
        var name = await RuntimeConnectorConfig.ResolveAsync(options);
        await EnsureTemporaryComposerAsync(empty: true);
        var focus = await ChatStepAsync("composer-focus", FocusEmptyComposerScript);
        Verify(focus, "ok", "composer-focus");
        await browser.CoreWebView2.CallDevToolsProtocolMethodAsync("Input.insertText", JsonSerializer.Serialize(new { text = "@" }));
        var at = await WaitChatStepAsync("connector-at-trigger", AtTriggerScript, 2500);
        Verify(at, "ok", "connector-at-trigger");
        var plugin = await WaitChatStepAsync("connector-exact-plugin", PluginMenuScript(name), 11000);
        await ClickAtAsync(plugin);
        var token = await WaitChatStepAsync("connector-token", MentionProbeScript(name), 4500);
        Verify(token, "ok", "connector-token");
        await SendKeyAsync("Escape");
        token = await WaitChatStepAsync("connector-retained", MentionProbeScript(name), 2500);
        Verify(token, "ok", "connector-retained");
        focus = await ChatStepAsync("composer-caret", FocusAfterMentionScript);
        Verify(focus, "ok", "composer-caret");
        await browser.CoreWebView2.CallDevToolsProtocolMethodAsync("Input.insertText", JsonSerializer.Serialize(new { text = " " + prompt }));
        var checkedPrompt = await WaitChatStepAsync("composer-prompt-verified", MentionProbeScript(name, prompt), 4500);
        Verify(checkedPrompt, "ok", "composer-prompt-verified");
        var send = await WaitChatStepAsync("send-ready", SendPositionScript, 4000);
        await EnsureTemporaryComposerAsync(empty: false);
        checkedPrompt = await ChatStepAsync("pre-submit-integrity", MentionProbeScript(name, prompt));
        Verify(checkedPrompt, "ok", "pre-submit-integrity");
        send = await ChatStepAsync("send-revalidated", SendPositionScript);
        await ClickAtAsync(send);
        log.Write("chatgpt-trace", new { stage = "send-activated", connector = name, promptLength = prompt.Length });
        var deadline = DateTime.UtcNow.AddSeconds(28);
        JsonElement state = default;
        var observations = 0;
        var diagnosticCaptured = false;
        while (DateTime.UtcNow < deadline)
        {
            state = await EvaluateAsync(ChatStateScript);
            var proof = await EvaluateAsync(SubmissionProofScript(name, prompt));
            if (True(proof, "ok"))
            {
                log.Write("chatgpt-trace", new { stage = "submission-accepted", result = proof });
                return new { connector = name, submitted = true, accepted = true };
            }
            if (++observations % 15 == 1)
                log.Write("chatgpt-trace", new { stage = "submission-poll", result = state });
            if (!diagnosticCaptured && observations >= 15)
            {
                diagnosticCaptured = true;
                await ChatStepAsync("post-submit-diagnostic", PostSubmitDiagnosticScript);
                log.Write("chatgpt-trace", new { stage = "post-submit-screenshot", result = await ScreenshotAsync("post-submit") });
            }
            await Task.Delay(180);
        }
        log.Write("chatgpt-trace", new { stage = "submission-ambiguous", result = state });
        throw new TimeoutException("Prompt was activated once but submission acceptance was not proven; not resending");
    }
}
