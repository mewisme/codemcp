package chatgptweb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/integrations/browser"
)

// Read only the connector setting, avoiding a test import cycle through the
// runtime config service and its tool registrations. Never guess a connector
// name when the live config file is missing or the field is absent.
func configuredLiveConnectorName() (string, error) {
	path := filepath.Join(configformat.RootPath(), "config.json")
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read live config connector setting: %w", err)
	}
	var fields struct {
		Integrations struct {
			ChatGPTWeb struct {
				ConnectorName json.RawMessage `json:"connector_name"`
			} `json:"chatgpt_web"`
		} `json:"integrations"`
	}
	if err := json.Unmarshal(data, &fields); err != nil {
		return "", fmt.Errorf("decode live config connector setting: %w", err)
	}
	var names []string
	if err := json.Unmarshal(fields.Integrations.ChatGPTWeb.ConnectorName, &names); err != nil {
		var name string
		if err := json.Unmarshal(fields.Integrations.ChatGPTWeb.ConnectorName, &name); err == nil {
			names = []string{name}
		}
	}
	name := ""
	if len(names) > 0 {
		name = strings.TrimSpace(names[0])
	}
	if name == "" {
		return "", errors.New("integrations.chatgpt_web.connector_name is not configured")
	}
	return name, nil
}

func TestLiveConnectorSettingFollowsConfig(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if _, err := configuredLiveConnectorName(); err == nil {
		t.Fatal("missing config silently selected a connector")
	}
	path := filepath.Join(root, "config.json")
	for _, tc := range []struct {
		name, input, want string
	}{
		{"custom connector", `{"integrations":{"chatgpt_web":{"connector_name":"Studio Tools"}}}`, "Studio Tools"},
		{"another connector", `{"integrations":{"chatgpt_web":{"connector_name":"Local App"}}}`, "Local App"},
		{"multi-word connector", `{"integrations":{"chatgpt_web":{"connector_name":"MCP NAME WITH SPACE"}}}`, "MCP NAME WITH SPACE"},
		{"prioritized connectors", `{"integrations":{"chatgpt_web":{"connector_name":["Primary", "Backup"]}}}`, "Primary"},
		{"missing connector", `{"integrations":{"chatgpt_web":{}}}`, ""},
		{"invalid config", `{"integrations":`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(tc.input), 0600); err != nil {
				t.Fatal(err)
			}
			name, err := configuredLiveConnectorName()
			if name != tc.want || (tc.want == "" && err == nil) || (tc.want != "" && err != nil) {
				t.Fatalf("config-derived connector=%q err=%v want=%q", name, err, tc.want)
			}
			if name != "" {
				if got := connectorRoutePrefix(name); got != "@"+name+" " {
					t.Fatalf("plain text route does not use config connector name: %q", got)
				}
				for _, expression := range []string{selectConnectorMenuItemExpression(name), probeConnectorExpression(name), attachPromptExpression("task", name), attachPlainPromptExpression("task", name), activatePlainSendExpression(name, "task")} {
					if !strings.Contains(expression, jsString(name)) {
						t.Fatal("connector routing expression ignored configured connector name")
					}
				}
			}
		})
	}
}

// This opt-in acceptance test uses the CodeMCP-owned authenticated browser
// profile. It clicks Send only with a separate explicit opt-in, and always
// resolves the connector from integrations.chatgpt_web.connector_name.
// This CDP test owns a separate Chromium profile. It is not a Desktop WebView2
// trace; use Driver.TraceConnectorSurface on the leased Desktop tab instead.
// Never point Chromium at Desktop's active WebView2 data directory.
func TestNativeConnectorLiveChatGPT(t *testing.T) {
	if os.Getenv("CM_NATIVE_CONNECTOR_LIVE") != "1" {
		t.Skip("requires explicit opt-in to authenticated ChatGPT browser")
	}
	connector, err := configuredLiveConnectorName()
	if err != nil {
		t.Fatalf("resolve live connector from integrations.chatgpt_web.connector_name: %v", err)
	}
	timeout := 65 * time.Second
	if os.Getenv("CM_NATIVE_CONNECTOR_LIVE_SEND") == "1" {
		timeout = 140 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	capability := browser.Detect(ctx, browser.Options{Enabled: true, StateRoot: t.TempDir(), Passive: true})
	if !capability.Available || !capability.Launchable {
		t.Fatalf("managed browser is unavailable: %s", capability.Reason)
	}
	manager, err := browser.NewManager(browser.ManagerOptions{
		Capability: capability, MaxTabs: 1, AgentIdleTTL: time.Minute, BrowserWarmTTL: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		closeCtx, done := context.WithTimeout(context.Background(), 8*time.Second)
		defer done()
		_ = manager.Release(closeCtx, "native-connector-acceptance")
		_ = manager.Close(closeCtx)
	})
	if _, err := manager.Acquire(ctx, "native-connector-acceptance"); err != nil {
		if errors.Is(err, browser.ErrProfileBusy) {
			t.Skip("managed ChatGPT profile is in use by an active agent; refusing to interfere")
		}
		t.Fatalf("managed browser acquisition failed: %v", err)
	}
	tab, ok := manager.Tab("native-connector-acceptance")
	if !ok {
		t.Fatal("owned browser tab is missing")
	}
	if os.Getenv("CM_LIVE_FORCE_BLANK_REPRIME") == "1" {
		if err := tab.Navigate(ctx, "about:blank#probe"); err != nil {
			t.Fatalf("prepare safe blank-tab retry fixture: %v", err)
		}
	}
	primeCtx, primeDone := context.WithTimeout(ctx, boundedRecoveryTimeout(DefaultControlTimeout))
	primeAt := time.Now()
	primeErr := primeBrowserKeyboard(primeCtx, tab)
	primeDone()
	t.Logf("production keyboard prime duration=%s error=%v", time.Since(primeAt), primeErr)
	if err := primeErr; err != nil {
		t.Fatalf("production blank tab keyboard prime failed: %v", err)
	}
	if err := tab.Navigate(ctx, TemporaryChatURL); err != nil {
		t.Fatalf("temporary ChatGPT navigation failed: %v", err)
	}
	ready := false
	for i := 0; i < 55; i++ {
		state, err := inspectDOM(ctx, tab)
		if err == nil && state.Origin == "https://chatgpt.com" && state.ComposerCount == 1 {
			if state.SessionExpired || state.RateLimited {
				t.Fatal("ChatGPT session expired or rate-limited")
			}
			ready = true
			break
		}
		select {
		case <-ctx.Done():
			t.Fatalf("ChatGPT composer not ready: %v", ctx.Err())
		case <-time.After(200 * time.Millisecond):
		}
	}
	if !ready {
		t.Fatal("authenticated ChatGPT composer did not become available")
	}
	if focusable, ok := tab.(interface{ BringToFront(context.Context) error }); ok {
		if err := focusable.BringToFront(ctx); err != nil {
			t.Fatalf("CDP tab foreground activation: %v", err)
		}
	}
	if _, err := dismissTemporaryChatOnboarding(ctx, tab, true); err != nil {
		t.Fatalf("Temporary Chat onboarding: %v", err)
	}
	if err := dismissModelPopover(ctx, tab); err != nil {
		t.Fatalf("model picker recovery: %v", err)
	}
	if os.Getenv("CM_TRACE_PLAIN_ATTACH") == "1" {
		name, prompt := connector, "CodeMCP temporary composer diagnostic. No Send."
		if os.Getenv("CM_TRACE_PLAIN_MULTILINE") == "1" {
			prompt = "You are a managed child agent.\nAgent identifier: agent_example.\nWorkspace: ws_test.\n\n" + strings.Repeat("Before taking action, inspect the workspace and verify the selected task. This text contains no credentials.\n", 20) + "\n\nCodeMCP temporary multiline composer diagnostic. No Send."
		}
		if os.Getenv("CM_TRACE_PLAIN_SEND") == "1" {
			prompt = "This is a harmless CodeMCP integration test. Reply with exactly: CODEMCP PLAIN SEND PASS.\n\n" + strings.Repeat("This line checks native multiline editor input without requesting actions.\n", 20)
		}
		if os.Getenv("CM_TRACE_PLAIN_NATIVE") == "1" {
			keyboard, ok := tab.(browser.KeyboardInputTab)
			if !ok {
				t.Fatal("native text input unavailable for diagnostic")
			}
			var cleared composerResetResult
			if err := tab.Evaluate(ctx, resetComposerForConnectorExpression(), &cleared); err != nil || !cleared.Ready {
				t.Fatalf("plain native composer reset: %v ready=%t", err, cleared.Ready)
			}
			full := connectorRoutePrefix(name) + prompt
			if err := keyboard.InsertText(ctx, full); err != nil {
				t.Fatalf("native full prompt insertion: %v", err)
			}
			var probe struct {
				Normalized  bool `json:"normalized"`
				InnerLen    int  `json:"inner_len"`
				TextLen     int  `json:"text_len"`
				ExpectedLen int  `json:"expected_len"`
				Tokens      int  `json:"tokens"`
			}
			expr := fmt.Sprintf(`(()=>{const c=document.querySelector(%s),expected=%s;const norm=s=>(s||'').replace(/\s+/g,' ').trim();return {normalized:norm(c?.innerText||c?.textContent)===norm(expected),inner_len:(c?.innerText||'').length,text_len:(c?.textContent||'').length,expected_len:expected.length,tokens:c?.querySelectorAll('[data-id^="plugin:"][data-keyword],[app-mention-display-name]').length||0};})()`, jsString(ComposerSelector), jsString(full))
			if err := tab.Evaluate(ctx, expr, &probe); err != nil {
				t.Fatal(err)
			}
			t.Logf("real native multiline insertion metadata %+v", probe)
			if !probe.Normalized || probe.Tokens != 0 {
				t.Fatal("native long composer insertion failed integrity")
			}
			return
		}
		result, err := attachPlainPrompt(ctx, tab, prompt, name)
		if err != nil {
			var obstruction struct {
				ViewportW    float64 `json:"viewport_w"`
				ViewportH    float64 `json:"viewport_h"`
				Top          float64 `json:"top"`
				Bottom       float64 `json:"bottom"`
				Height       float64 `json:"height"`
				CenterInside bool    `json:"center_inside"`
				HitTag       string  `json:"hit_tag"`
				HitTestID    string  `json:"hit_testid"`
				HitWithin    bool    `json:"hit_within"`
				MentionMenus int     `json:"mention_menus"`
			}
			expr := fmt.Sprintf(`(()=>{const c=document.querySelector(%s);if(!c)return{};const r=c.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return {viewport_w:innerWidth,viewport_h:innerHeight,top:r.top,bottom:r.bottom,height:r.height,center_inside:x>=0&&x<innerWidth&&y>=0&&y<innerHeight,hit_tag:h?.tagName||'',hit_testid:h?.getAttribute('data-testid')||'',hit_within:h===c||c.contains(h),mention_menus:[...document.querySelectorAll('[data-mention-list-scroll-area]')].filter(e=>e.getBoundingClientRect().height>0).length}})()`, jsString(ComposerSelector))
			if evalErr := tab.Evaluate(ctx, expr, &obstruction); evalErr == nil {
				t.Logf("plain native obstruction metadata: %+v", obstruction)
			}
			var hits []struct {
				Y        float64 `json:"y"`
				Tag      string  `json:"tag"`
				Class    string  `json:"class"`
				Within   bool    `json:"within"`
				Ancestor bool    `json:"ancestor"`
				SameForm bool    `json:"same_form"`
			}
			hitsExpr := fmt.Sprintf(`(()=>{const c=document.querySelector(%s),r=c.getBoundingClientRect(),x=r.left+r.width/2,ys=[r.top+8,r.top+30,r.top+100,(r.top+Math.min(r.bottom,innerHeight))/2,Math.min(r.bottom-8,innerHeight-40)];return ys.map(y=>{const h=document.elementFromPoint(x,y);return {y,tag:h?.tagName||'',class:typeof h?.className==='string'?h.className.slice(0,110):'',within:h===c||c.contains(h),ancestor:h?.contains(c)||false,same_form:h?.closest('form')===c.closest('form')}})})()`, jsString(ComposerSelector))
			if evalErr := tab.Evaluate(ctx, hitsExpr, &hits); evalErr == nil {
				for _, h := range hits {
					t.Logf("composer hit-test sample %+v", h)
				}
			}
			if os.Getenv("CM_TRACE_PLAIN_MULTILINE") == "1" {
				var details struct {
					InnerBytes           int  `json:"inner_bytes"`
					TextBytes            int  `json:"text_bytes"`
					ExpectedBytes        int  `json:"expected_bytes"`
					InnerEquivalent      bool `json:"inner_equivalent"`
					TextEquivalent       bool `json:"text_equivalent"`
					InnerLooseEquivalent bool `json:"inner_loose_equivalent"`
					TextLooseEquivalent  bool `json:"text_loose_equivalent"`
					Blocks               int  `json:"blocks"`
					Breaks               int  `json:"breaks"`
				}
				expr := fmt.Sprintf(`(()=>{const c=document.querySelector(%s),expected=%s;
const inner=c?.innerText||'',text=c?.textContent||'',canon=s=>s.replace(/\r\n/g,'\n').trim(),loose=s=>s.replace(/\s+/g,' ').trim();
return {inner_bytes:inner.length,text_bytes:text.length,expected_bytes:expected.length,inner_equivalent:canon(inner)===canon(expected),text_equivalent:canon(text)===canon(expected),inner_loose_equivalent:loose(inner)===loose(expected),text_loose_equivalent:loose(text)===loose(expected),blocks:c?.querySelectorAll('p,div').length||0,breaks:c?.querySelectorAll('br').length||0};})()`, jsString(ComposerSelector), jsString(connectorRoutePrefix(name)+prompt))
				if diagErr := tab.Evaluate(ctx, expr, &details); diagErr == nil {
					t.Logf("real multiline editor metadata: %+v", details)
				}
			}
			t.Fatalf("real ChatGPT plain fallback attachment failed without Send: %v", err)
		}
		if normalizePromptForIntegrity(result.Text) != normalizePromptForIntegrity(connectorRoutePrefix(name)+prompt) || result.ConnectorCount != 0 {
			t.Fatalf("real ChatGPT plain fallback integrity failed: attached_bytes=%d expected_bytes=%d token_count=%d", len(result.Text), len(connectorRoutePrefix(name)+prompt), result.ConnectorCount)
		}
		t.Logf("real ChatGPT plain fallback attachment verified without Send: bytes=%d", len(result.Text))
		if os.Getenv("CM_TRACE_PLAIN_SEND") == "1" {
			activation, err := activatePlainSend(ctx, tab, name, prompt)
			if err != nil || !activation.Activated {
				t.Fatalf("real ChatGPT native plain-text Send failed: activated=%t err=%v", activation.Activated, err)
			}
			t.Log("real ChatGPT plain-text Send button activated")
			deadline := time.NewTimer(60 * time.Second)
			defer deadline.Stop()
			poll := time.NewTicker(300 * time.Millisecond)
			defer poll.Stop()
			for {
				snapshot, err := inspectDOM(ctx, tab)
				if err == nil && snapshot.UserTurns >= 1 && strings.Contains(snapshot.LatestAssistantText, "CODEMCP PLAIN SEND PASS") {
					t.Log("real ChatGPT plain-text Send and assistant response verified")
					break
				}
				select {
				case <-ctx.Done():
					t.Fatalf("plain-text real response timed out: %v", ctx.Err())
				case <-deadline.C:
					t.Fatal("plain-text real response was not observed before timeout")
				case <-poll.C:
				}
			}
		}
		return
	}
	keyboard, ok := tab.(browser.KeyboardInputTab)
	if !ok {
		t.Fatal("CDP browser does not implement native keyboard input")
	}
	var status composerFocusResult
	if err := tab.Evaluate(ctx, composerFocusStatusExpression(), &status); err != nil {
		t.Fatalf("focus probe: %v", err)
	}
	if !status.Focused {
		if err := keyboard.PressKey(ctx, "@"); err != nil {
			t.Fatalf("native unfocused @ key: %v", err)
		}
		if err := tab.Evaluate(ctx, composerFocusStatusExpression(), &status); err != nil {
			t.Fatalf("focus verification after key: %v", err)
		}
		t.Logf("native unfocused @ activated composer: %t", status.Focused)
	}
	if err := focusComposer(ctx, tab); err != nil {
		t.Fatalf("composer focus failed: %v", err)
	}
	if os.Getenv("CM_TRACE_AT_INSERT_TEXT") == "1" {
		var reset composerResetResult
		if err := tab.Evaluate(ctx, resetComposerForConnectorExpression(), &reset); err != nil || !reset.Ready {
			t.Fatalf("reset composer before @ insertion diagnostic: %v ready=%t", err, reset.Ready)
		}
		if err := keyboard.InsertText(ctx, "@"); err != nil {
			t.Fatalf("native InsertText @ diagnostic failed: %v", err)
		}
		time.Sleep(600 * time.Millisecond)
		var state struct {
			StartsAt   bool `json:"starts_at"`
			MenuOpen   bool `json:"menu_open"`
			PluginRows int  `json:"plugin_rows"`
		}
		expr := fmt.Sprintf(`(()=>{const c=document.querySelector(%s),text=c?.innerText||c?.textContent||'',menus=[...document.querySelectorAll('[data-mention-list-scroll-area]')].filter(e=>e.getBoundingClientRect().height>0),plugins=menus.flatMap(m=>[...m.querySelectorAll('[data-mention-section-id="plugins"] button[data-list-navigation-item]')]);return {starts_at:text.trimStart().startsWith('@'),menu_open:menus.length>0,plugin_rows:plugins.length}})()`, jsString(ComposerSelector))
		if err := tab.Evaluate(ctx, expr, &state); err != nil {
			t.Fatal(err)
		}
		t.Logf("native InsertText(@) on real ChatGPT: %+v", state)
		if !state.StartsAt || !state.MenuOpen {
			t.Fatal("native InsertText(@) failed to open the ChatGPT mention menu")
		}
		if os.Getenv("CM_TRACE_MENU_DISMISS") == "1" {
			var dismissal struct {
				Open   bool `json:"open"`
				Prefix bool `json:"prefix"`
			}
			escapeExpr := fmt.Sprintf(`(()=>{const c=document.querySelector(%s);if(!c||location.origin!=='https://chatgpt.com')throw new Error('unexpected composer');c.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true;})()`, jsString(ComposerSelector))
			var attempted bool
			if err := tab.Evaluate(ctx, escapeExpr, &attempted); err != nil {
				t.Fatal(err)
			}
			time.Sleep(200 * time.Millisecond)
			probeExpr := fmt.Sprintf(`(()=>{const c=document.querySelector(%s),text=(c?.innerText||c?.textContent||'').trim(),menus=[...document.querySelectorAll('[data-mention-list-scroll-area]')].filter(e=>e.getBoundingClientRect().height>0);return {open:menus.length>0,prefix:text.startsWith('@')}})()`, jsString(ComposerSelector))
			if err := tab.Evaluate(ctx, probeExpr, &dismissal); err != nil {
				t.Fatal(err)
			}
			t.Logf("synthetic Escape closes only mention picker? %+v", dismissal)
			if dismissal.Open {
				t.Fatal("synthetic Escape did not dismiss the mention menu")
			}
		}
		return
	}
	if os.Getenv("CM_TRACE_MENTION_PRODUCTION_FIRST") == "1" {
		// Exercise the production selection immediately after focus. Do not
		// pre-wait for the asynchronous plugin section or click a fixture row.
		target := connector
		var instrumented bool
		if err := tab.Evaluate(ctx, `(()=>{window.__cmRouteKeyProbe={downs:0,ats:0};window.addEventListener('keydown',e=>{window.__cmRouteKeyProbe.downs++;if(e.key==='@')window.__cmRouteKeyProbe.ats++;},true);return true})()`, &instrumented); err != nil {
			t.Fatalf("install read-only keyboard trace: %v", err)
		}
		start := time.Now()
		controlCtx, controlDone := context.WithTimeout(ctx, DefaultControlTimeout)
		var route ConnectorRoute
		var diagnostics ConnectorRouteDiagnostics
		var err error
		task := "CodeMCP harmless structured connector composer test. Do not send."
		if os.Getenv("CM_TRACE_MENTION_LONG_PROMPT") == "1" {
			task = "Read this benign multiline diagnostic text. Do not send.\n\n" + strings.Repeat("Check that all line labels, punctuation, slashes and Unicode characters remain intact: [sample] (test) \u00e2\u0302 > < &.\n", 15) + "\nThe final line must remain intact."
		}
		if os.Getenv("CM_TRACE_MENTION_ATOMIC_PREP") == "1" {
			driver := &Driver{tab: tab, controlTimeout: DefaultControlTimeout}
			route, diagnostics, err = driver.prepareConnectorPrompt(controlCtx, target, task)
		} else {
			route, diagnostics, err = activateConnectorWithDiagnostics(controlCtx, tab, target)
		}
		controlDone()
		if err != nil || route != ConnectorRouteMenu {
			if os.Getenv("CM_TRACE_MENTION_LONG_PROMPT") == "1" {
				var integrity struct {
					ActualBytes            int  `json:"actual_bytes"`
					ExpectedBytes          int  `json:"expected_bytes"`
					RangeBytes             int  `json:"range_bytes"`
					InnerBytes             int  `json:"inner_bytes"`
					TextBytes              int  `json:"text_bytes"`
					RangeMatches           bool `json:"range_matches"`
					InnerContains          bool `json:"inner_contains"`
					TextContains           bool `json:"text_contains"`
					RangePrefix            int  `json:"range_prefix"`
					TokenCount             int  `json:"token_count"`
					TokenDisplayBytes      int  `json:"token_display_bytes"`
					WholeMatches           bool `json:"whole_matches"`
					TokenPrefix            bool `json:"token_prefix"`
					BodyAfterPrefixMatches bool `json:"body_after_prefix_matches"`
				}
				diagExpr := fmt.Sprintf(`(()=>{const c=document.querySelector(%s),expected=%s,norm=s=>(s||'').replace(/\s+/g,' ').trim(),token=c?.querySelector('[data-id^="plugin:"],[app-mention-display-name]');if(!c)return{};const tail=document.createRange();if(token){tail.setStartAfter(token);tail.setEnd(c,c.childNodes.length);}const text=token?tail.toString():'',a=norm(text),b=norm(expected),inner=norm(c.innerText),raw=norm(c.textContent),display=norm(token?.innerText||token?.textContent),tokenPrefix=inner.startsWith(display);let prefix=0;while(prefix<a.length&&prefix<b.length&&a[prefix]===b[prefix])prefix++;return{actual_bytes:a.length,expected_bytes:b.length,range_bytes:text.length,inner_bytes:inner.length,text_bytes:raw.length,range_matches:a===b,inner_contains:inner.includes(b),text_contains:raw.includes(b),range_prefix:prefix,token_count:c.querySelectorAll('[data-id^="plugin:"],[app-mention-display-name]').length,token_display_bytes:display.length,whole_matches:inner===norm(display+' '+expected),token_prefix:tokenPrefix,body_after_prefix_matches:tokenPrefix&&norm(inner.slice(display.length))===b}})()`, jsString(ComposerSelector), jsString(task))
				if diagErr := tab.Evaluate(ctx, diagExpr, &integrity); diagErr == nil {
					t.Logf("safe long structured-composer diagnosis %+v", integrity)
				}
			}
			var state struct {
				Downs            int  `json:"downs"`
				Ats              int  `json:"ats"`
				ActiveEditor     bool `json:"active_editor"`
				DocumentFocus    bool `json:"document_focus"`
				ComposerLength   int  `json:"composer_length"`
				ComposerStartsAt bool `json:"composer_starts_at"`
				MenuCount        int  `json:"menu_count"`
				PluginSections   int  `json:"plugin_sections"`
				PluginRows       int  `json:"plugin_rows"`
			}
			diagnosticExpr := fmt.Sprintf(`(()=>{const c=document.querySelector(%s),p=window.__cmRouteKeyProbe||{},visible=e=>e&&e.getBoundingClientRect().height>0,menus=[...document.querySelectorAll('[data-mention-list-scroll-area]')].filter(visible),sections=menus.flatMap(m=>[...m.querySelectorAll('[data-mention-section-id="plugins"]')]);return {downs:p.downs||0,ats:p.ats||0,active_editor:document.activeElement===c,document_focus:document.hasFocus(),composer_length:(c?.innerText||'').length,composer_starts_at:(c?.innerText||'').startsWith('@'),menu_count:menus.length,plugin_sections:sections.length,plugin_rows:sections.flatMap(s=>[...s.querySelectorAll('button[data-list-navigation-item]')]).length}})()`, jsString(ComposerSelector))
			if diagErr := tab.Evaluate(ctx, diagnosticExpr, &state); diagErr == nil {
				t.Logf("immediate connector fallback evidence (no prompt content): %+v", state)
			}
			t.Fatalf("real immediate plugin selection failed: route=%s diagnostic=%+v elapsed=%s err=%v", route, diagnostics, time.Since(start), err)
		}
		var proof connectorProbeResult
		if err := tab.Evaluate(ctx, probeConnectorExpression(target), &proof); err != nil || !proof.Confirmed {
			t.Fatalf("real immediate plugin token not verified: %+v err=%v", proof, err)
		}
		if os.Getenv("CM_TRACE_MENTION_ATOMIC_PREP") == "1" {
			var appended promptAttachResult
			if err := tab.Evaluate(ctx, `(()=>{const c=document.querySelector('[data-testid="prompt-textarea"]')||document.querySelector('[contenteditable="true"]');if(!c)return {};const t=c.innerText||c.textContent||'';return {text:t,connector_count:c.querySelectorAll('[data-id^="plugin:"],[app-mention-display-name]').length}})()`, &appended); err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(normalizePromptForIntegrity(appended.Text), normalizePromptForIntegrity(task)) {
				t.Fatalf("atomic menu route did not append task text (bytes=%d)", len(appended.Text))
			}
		}
		t.Logf("immediate production floating plugin selection PASS: route=%s elapsed=%s tokens=%d menu_count=%d", route, time.Since(start), proof.TokenCount, proof.MenuCount)
		return
	}
	if os.Getenv("CM_TRACE_MENTION_PICKER") == "1" {
		var prepared bool
		if err := tab.Evaluate(ctx, `(()=>{window.__cmMentionKeys=[];window.addEventListener('keydown',e=>window.__cmMentionKeys.push({key:e.key,code:e.code}),true);return true})()`, &prepared); err != nil {
			t.Fatal(err)
		}
		if err := keyboard.PressKey(ctx, "@"); err != nil {
			t.Fatalf("open real @ picker: %v", err)
		}
		// App/plugin entries can arrive after the initial @ menu shell.
		// Trace the settled list, not only its first Web-search-only frame.
		time.Sleep(2300 * time.Millisecond)
		var menu struct {
			ItemCount int `json:"item_count"`
			Items     []struct {
				Name     string `json:"name"`
				Section  string `json:"section"`
				Content  string `json:"content"`
				HTML     string `json:"html"`
				Visible  bool   `json:"visible"`
				Selected bool   `json:"selected"`
			} `json:"items"`
			Keys []struct {
				Key  string `json:"key"`
				Code string `json:"code"`
			} `json:"keys"`
			HasFocus      bool   `json:"has_focus"`
			ActiveTag     string `json:"active_tag"`
			ActiveTest    string `json:"active_test"`
			ComposerHTML  string `json:"composer_html"`
			MatchingItems []struct {
				Text       string `json:"text"`
				Tag        string `json:"tag"`
				Role       string `json:"role"`
				DataState  string `json:"state"`
				ParentHTML string `json:"parent_html"`
			} `json:"matching_items"`
			Panels []struct {
				Role   string `json:"role"`
				TestID string `json:"testid"`
				Label  string `json:"label"`
				Rows   []struct {
					Tag       string `json:"tag"`
					Role      string `json:"role"`
					TestID    string `json:"testid"`
					DataValue string `json:"value"`
					Text      string `json:"text"`
					HTML      string `json:"html"`
				} `json:"rows"`
			} `json:"panels"`
			Composer string `json:"composer"`
		}
		expr := fmt.Sprintf(`(()=>{const connectorName=%s;const vis=e=>{const r=e.getBoundingClientRect();return(r.width>0||r.height>0)&&getComputedStyle(e).display!=='none'};
const panels=[...document.querySelectorAll('[cmdk-root],[cmdk-list],[role="menu"],[role="listbox"],[data-radix-popper-content-wrapper],[data-slot="command"],[data-slot="popover-content"]')].filter(vis);
const itemRoots=[...document.querySelectorAll('[data-composer-overlay-floating-ui="true"] [data-mention-list-scroll-area] [data-mention-section-items] > button[data-list-navigation-item="true"]')];
const items=itemRoots.map(b=>({name:(b.querySelector('[data-menu-row-content] span.min-w-0.truncate.shrink-0')?.textContent||'').trim(),section:b.closest('[data-mention-section-id]')?.getAttribute('data-mention-section-id')||'',content:(b.innerText||b.textContent||'').trim().slice(0,100),html:b.outerHTML.slice(0,450),visible:vis(b),selected:b.getAttribute('aria-current')==='true'}));
const rows=e=>[...e.querySelectorAll('[cmdk-item],[role="option"],[role="menuitem"],[role="menuitemradio"],[data-slot="command-item"],[data-testid]')].filter(vis).filter(n=>n.textContent&&n.textContent.trim().length>0).slice(0,35).map(n=>({tag:n.tagName,role:n.getAttribute('role')||'',testid:n.getAttribute('data-testid')||'',value:n.getAttribute('data-value')||'',text:(n.textContent||'').trim().slice(0,90),html:n.outerHTML.slice(0,600)}));
const c=document.querySelector('[data-testid="prompt-textarea"]'),a=document.activeElement;
const matching=[...document.querySelectorAll('body *')].filter(vis).filter(e=>e.children.length<3&&(e.textContent||'').includes(connectorName)).slice(0,12);
return {panels:panels.slice(0,12).map(n=>({role:n.getAttribute('role')||'',testid:n.getAttribute('data-testid')||'',label:n.getAttribute('aria-label')||'',rows:rows(n)})),item_count:itemRoots.length,items,composer:(c?.innerText||'').slice(0,25),composer_html:c?.outerHTML.slice(0,380)||'',keys:window.__cmMentionKeys||[],has_focus:document.hasFocus(),active_tag:a?.tagName||'',active_test:a?.getAttribute('data-testid')||'',matching_items:matching.map(e=>({text:(e.textContent||'').trim().slice(0,80),tag:e.tagName,role:e.getAttribute('role')||'',state:e.getAttribute('data-state')||'',parent_html:e.parentElement?.outerHTML.slice(0,800)||''}))};})()`, jsString(connector))
		if err := tab.Evaluate(ctx, expr, &menu); err != nil {
			t.Fatalf("read real mention picker: %v", err)
		}
		for i, p := range menu.Panels {
			t.Logf("picker-panel-%d role=%s testid=%s label=%s rows=%d", i, p.Role, p.TestID, p.Label, len(p.Rows))
			for j, row := range p.Rows {
				t.Logf("  row-%d tag=%s role=%s testid=%s value=%s text=%q html=%s", j, row.Tag, row.Role, row.TestID, row.DataValue, row.Text, row.HTML)
			}
		}
		t.Logf("picker composer=%q html=%s keys=%+v hasFocus=%v activeTag=%s activeTest=%s", menu.Composer, menu.ComposerHTML, menu.Keys, menu.HasFocus, menu.ActiveTag, menu.ActiveTest)
		t.Logf("picker item count=%d", menu.ItemCount)
		for i, row := range menu.Items {
			t.Logf("mention-item-%d %+v", i, row)
		}
		for i, row := range menu.MatchingItems {
			t.Logf("visible-match-%d %+v", i, row)
		}
		if target := connector; target != "" {
			var selected struct {
				Clicked bool   `json:"clicked"`
				Section string `json:"section"`
				Count   int    `json:"count"`
			}
			expr := fmt.Sprintf(`(()=>{const target=%s,norm=x=>(x||'').trim().replace(/\s+/g,' ').toLocaleLowerCase();
const menus=[...document.querySelectorAll('[data-composer-overlay-floating-ui="true"] [data-mention-list-scroll-area]')].filter(n=>n.getBoundingClientRect().height>0);
if(menus.length!==1)throw new Error('ambiguous mention menu');
const rows=[...menus[0].querySelectorAll('[data-mention-section-items] > button[data-list-navigation-item="true"]')];
const matches=rows.filter(b=>norm(b.querySelector('[data-menu-row-content] span.min-w-0.truncate.shrink-0')?.textContent)===norm(target));
if(matches.length!==1)throw new Error('target mention item not unique');
const button=matches[0];const section=button.closest('[data-mention-section-id]')?.getAttribute('data-mention-section-id')||'';
button.click();return {clicked:true,section,count:matches.length};})()`, jsString(target))
			if err := tab.Evaluate(ctx, expr, &selected); err != nil {
				t.Fatalf("click exact real connector row: %v", err)
			}
			t.Logf("clicked exact connector row %+v", selected)
			time.Sleep(250 * time.Millisecond)
			var proof connectorProbeResult
			if err := tab.Evaluate(ctx, probeConnectorExpression(target), &proof); err != nil {
				t.Fatalf("probe selected real connector: %v", err)
			}
			t.Logf("clicked connector mention proof=%+v", proof)
			if !proof.Confirmed {
				t.Fatal("exact menu row click did not create structured connector token")
			}
			if _, err := activateConnector(ctx, tab, target); err != nil {
				t.Fatalf("production menu-based connector activation: %v", err)
			}
			var productionProof connectorProbeResult
			if err := tab.Evaluate(ctx, probeConnectorExpression(target), &productionProof); err != nil || !productionProof.Confirmed {
				t.Fatalf("production menu selection lost token: %+v err=%v", productionProof, err)
			}
			t.Logf("production menu-based connector activation verified: %+v", productionProof)
		}
		return
	}
	// Legacy text-plus-Space probes are opt-in diagnostics, not the production
	// acceptance path: they cannot complete names containing spaces reliably.
	if os.Getenv("CM_TRACE_LEGACY_TYPING") == "1" {
		var monitor bool
		if err := tab.Evaluate(ctx, `(()=>{const probe={downs:0,presses:0,before:0,inputs:0,prevented:0};window.__cmKeyboardProbe=probe;window.addEventListener('keydown',e=>{probe.downs++;if(e.defaultPrevented)probe.prevented++;},true);window.addEventListener('keypress',()=>probe.presses++,true);window.addEventListener('beforeinput',()=>probe.before++,true);window.addEventListener('input',()=>probe.inputs++,true);return true;})()`, &monitor); err != nil {
			t.Fatalf("keyboard event observation setup failed: %v", err)
		}
		trace := func(label string) {
			var state struct {
				Focused     bool   `json:"focused"`
				HasFocus    bool   `json:"has_focus"`
				ActiveTag   string `json:"active_tag"`
				ActiveTest  string `json:"active_test"`
				TextPrefix  bool   `json:"text_prefix"`
				TextLength  int    `json:"text_length"`
				Mentions    int    `json:"mentions"`
				PopupCount  int    `json:"popup_count"`
				EditorCount int    `json:"editor_count"`
				KeyDown     int    `json:"key_down"`
				KeyPress    int    `json:"key_press"`
				BeforeInput int    `json:"before_input"`
				Input       int    `json:"input"`
			}
			if err := tab.Evaluate(ctx, fmt.Sprintf(`(()=>{const es=[...document.querySelectorAll(%s)];const c=es[0],a=document.activeElement,t=c?.innerText||c?.textContent||'',p=window.__cmKeyboardProbe||{};return {focused:!!c&&(a===c||c.contains(a)),has_focus:document.hasFocus(),active_tag:a?.tagName||'',active_test:a?.getAttribute('data-testid')||'',text_prefix:t.trimStart().toLocaleLowerCase().startsWith(%s),text_length:t.length,mentions:c?.querySelectorAll('[data-id^="plugin:"][data-keyword], [app-mention-display-name]').length||0,popup_count:document.querySelectorAll('[role="listbox"], [role="menu"], [data-state="open"]').length,editor_count:es.length,key_down:p.downs||0,key_press:p.presses||0,before_input:p.before||0,input:p.inputs||0}})()`, jsString(ComposerSelector), jsString(strings.ToLower("@"+connector))), &state); err != nil {
				t.Logf("%s inspect failed: %v", label, err)
			} else {
				t.Logf("%s: %+v", label, state)
			}
		}
		var readyReset composerResetResult
		if err := tab.Evaluate(ctx, resetComposerForConnectorExpression(), &readyReset); err != nil {
			t.Fatalf("reset before stepwise keyboard probe: %v", err)
		}
		trace("after reset")
		if os.Getenv("CM_LIVE_SKIP_X_PROBE") != "1" {
			if err := keyboard.PressKey(ctx, "x"); err != nil {
				t.Fatalf("native printable x: %v", err)
			}
			trace("after printable x")
			if err := tab.Evaluate(ctx, resetComposerForConnectorExpression(), &readyReset); err != nil {
				t.Fatalf("reset before @ probe: %v", err)
			}
		}
		if err := keyboard.PressKey(ctx, "@"); err != nil {
			t.Fatalf("native @: %v", err)
		}
		trace("after @")
		if err := keyboard.InsertText(ctx, connector); err != nil {
			t.Fatalf("native configured connector text: %v", err)
		}
		trace("after connector")
		time.Sleep(240 * time.Millisecond)
		if err := keyboard.PressKey(ctx, " "); err != nil {
			t.Fatalf("native space: %v", err)
		}
		trace("after Space")
		if err := tab.Evaluate(ctx, resetComposerForConnectorExpression(), &readyReset); err != nil {
			t.Fatalf("reset before native InsertText probe: %v", err)
		}
		if err := keyboard.InsertText(ctx, "@"); err != nil {
			t.Fatalf("native insert @: %v", err)
		}
		trace("after InsertText @")
		if err := keyboard.InsertText(ctx, connector); err != nil {
			t.Fatalf("native insert configured connector: %v", err)
		}
		trace("after InsertText connector")
		if err := keyboard.InsertText(ctx, " "); err != nil {
			t.Fatalf("native insert Space: %v", err)
		}
		trace("after InsertText Space")
	}
	defer func() {
		cleanupCtx, done := context.WithTimeout(context.Background(), 2*time.Second)
		defer done()
		var cleared bool
		_ = tab.Evaluate(cleanupCtx, `(()=>{if(location.origin!=='https://chatgpt.com')return false;const c=document.querySelector('[data-testid="prompt-textarea"]');if(!c)return false;c.focus();document.execCommand('selectAll',false);document.execCommand('delete',false);return true;})()`, &cleared)
	}()
	if _, err := activateConnector(ctx, tab, connector); err != nil {
		var diagnostic struct {
			TextPrefix    bool `json:"text_prefix"`
			MentionCount  int  `json:"mention_count"`
			MenuCount     int  `json:"menu_count"`
			ComposerFocus bool `json:"composer_focus"`
		}
		_ = tab.Evaluate(ctx, fmt.Sprintf(`(()=>{const c=document.querySelector(%s);return {text_prefix:((c?.innerText||c?.textContent||'').trimStart().toLocaleLowerCase().startsWith(%s)),mention_count:c?.querySelectorAll('[data-id^="plugin:"][data-keyword], [app-mention-display-name]').length||0,menu_count:document.querySelectorAll('[role="listbox"],[role="menu"]').length,composer_focus:document.activeElement===c}})()`, jsString(ComposerSelector), jsString(strings.ToLower("@"+connector))), &diagnostic)
		t.Fatalf("native configured connector mention did not resolve: %v; diagnostic=%+v", err, diagnostic)
	}
	var proof connectorProbeResult
	if err := tab.Evaluate(ctx, probeConnectorExpression(connector), &proof); err != nil || !proof.Confirmed {
		t.Fatalf("connector proof failed: confirmed=%t err=%v", proof.Confirmed, err)
	}
	t.Log("native @ picker selection resolved configured connector to structured ChatGPT mention; Send was not clicked")
	if os.Getenv("CM_NATIVE_CONNECTOR_LIVE_SEND") == "1" {
		driver, err := NewDriver(tab, DriverOptions{})
		if err != nil {
			t.Fatalf("production driver initialization: %v", err)
		}
		result, err := driver.Start(ctx, TurnRequest{
			Prompt:           "CodeMCP benign end-to-end connector test. Reply with only: CODEMCP E2E PASS. Do not call tools.",
			WorkspaceID:      "ws_live_smoke",
			ConnectorName:    connector,
			RequireConnector: true,
		})
		if err != nil {
			var picker struct {
				Triggers  []map[string]string `json:"triggers"`
				Popovers  []map[string]any    `json:"popovers"`
				OpenCount int                 `json:"open_count"`
			}
			pickerExpr := fmt.Sprintf(`(()=>{%s
%s
const attr=(e,n)=>e.getAttribute(n)||'';
return {triggers:controls().map(e=>({expanded:attr(e,'aria-expanded'),state:attr(e,'data-state'),testid:attr(e,'data-testid')})),
open_count:allModelPopovers().length,
popovers:allModelPopovers().map(e=>({role:attr(e,'role'),testid:attr(e,'data-testid'),state:attr(e,'data-state'),view:attr(e,'data-model-picker-view'),
 parentRole:attr(e.parentElement||e,'role'),parentState:attr(e.parentElement||e,'data-state'),
 childToggles:[...e.querySelectorAll('[data-model-picker-view-toggle],[role="menuitem"][aria-expanded]')].map(n=>({state:attr(n,'data-state'),expanded:attr(n,'aria-expanded'),role:attr(n,'role'),visible:visible(n)}))}))};})()`, visiblePrelude(), modelPopoverDetectionPrelude())
			if diagErr := tab.Evaluate(ctx, pickerExpr, &picker); diagErr == nil {
				t.Logf("live picker diagnostic: %+v", picker)
				if keyboard, ok := tab.(browser.KeyboardInputTab); ok && picker.OpenCount > 0 {
					for attempt := 0; attempt < 3; attempt++ {
						if keyErr := keyboard.PressKey(ctx, "\x1b"); keyErr != nil {
							t.Logf("native Escape %d failed: %v", attempt+1, keyErr)
							break
						}
						time.Sleep(120 * time.Millisecond)
						var after struct {
							OpenCount int                 `json:"open_count"`
							Triggers  []map[string]string `json:"triggers"`
						}
						if readErr := tab.Evaluate(ctx, pickerExpr, &picker); readErr == nil {
							t.Logf("native Escape %d remaining popovers: %d trigger=%+v", attempt+1, picker.OpenCount, picker.Triggers)
						}
						_ = after
						if picker.OpenCount == 0 {
							break
						}
					}
				}
			} else {
				t.Logf("live picker diagnostic unavailable: %v", diagErr)
			}
			t.Fatalf("production live Send/response failed: %v (cause: %v)", err, errors.Unwrap(err))
		}
		if result.Text == "" {
			t.Fatal("production live Send completed without assistant response")
		}
		t.Logf("production live Send and final assistant turn observed: reply-length=%d", len(result.Text))
	}
}
