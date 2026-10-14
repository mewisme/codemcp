# Retired assistant-turn Copy experiments — historical security evidence

**Status: retired (2026-10-14).** The operator superseded the temporary permission to activate the assistant Copy button. Production managed-agent result capture now **never clicks Copy**, installs no clipboard observer and accesses no system clipboard. Trusted `agent_complete(result_markdown)` is the only Markdown source; the sole fallback is DOM plaintext (`result_format=plaintext`). The final assistant action bar is still used as non-interactive completion evidence.

The original sandbox and clipboard tests below are retained solely as **historical, offline research fixtures**. They are not imported into the production driver, do not authorize Copy activation and are not acceptance criteria for the current result path. Previous Windows Sandbox constraints apply only to the retired experiment.

## Historical Copy experiments (no longer used by production)

The former Copy interception/capture was tested in synthetic Linux Chromium and DOM fixtures. It is not part of the running backend. Neither success of those fixture tests nor old Windows guest constraints affect the present tool-authoritative Markdown implementation.

## Current test assets

- `assistant-turn-dom-probe.js`: sanitized, **read-only** DOM metadata for visible assistant-turn wrappers and bottom Copy actions; no content, IDs, URLs or clicks. Its `generationProven: false` is intentional: the Go driver must independently prove accepted submission and response completion.
- `assistant-turn-capture-or-fallback.js`: **offline only**: requires `__codemcpOfflineTurnCopyFixture`, an exact expected final assistant-turn key, separate final-turn completion proof, exactly one scoped enabled action, a document-start writeText/write interceptor handshake, legacy execCommand guard and denied clipboard-write permission. Otherwise returns bounded fixture plaintext without clicking; the fixture flag is **not a security boundary**.
- `assistant-turn-copy.test.mjs`: mock turn ownership, previous response/user turn, nested Copy and no WritingBlock; Markdown writeText/write(ClipboardItem), absent/duplicate/wrong turn, unavailable guard, denied permission, stale element, oversized result and no-click fallback.
- `assistant-turn-cdp-offline.test.mjs`: real **sandboxed Chromium CDP** with a synthetic network-fulfilled ChatGPT origin, two assistant responses, a user turn and a code Copy. Demonstrates Page.addScriptToEvaluateOnNewDocument interception of an early-bound deferred clipboard writer while the native Clipboard API permission is denied, and verifies the exact final action-bar Copy Markdown. No network calls to ChatGPT.
- `assistant-turn-clipboard-invariance.test.mjs`: browser-native **Chromium/Linux sandbox clipboard sentinel** test; a legacy `execCommand('copy')` can still overwrite the clipboard despite `clipboard-write=denied`. Document-start execCommand override **and** capturing copy-event guard preserve the sentinel, including same-origin iframe and direct `Document.prototype.execCommand` call.
- `assistant-turn-interceptor-boundary.test.mjs`: synthetic negative controls proving that a late interceptor cannot contain cached/bound methods, and temporary hooks cannot contain deferred native writes after restoration. Document-start retained hooks capture such calls in the fixture.
- `isolated-window-station-windows.go`: test-only Windows **verify** helper, which refuses clipboard access and checks window-station/desktop identity. Previous attempt to create a fresh isolated Window Station returned **Access denied**. The helper has no clipboard access and is not a Windows OS clipboard invariance test.
- `assistant-turn-clipboard-isolation.wsb`: validated Windows Sandbox configuration with **ClipboardRedirection=Disable**, networking disabled, and no mapped host folders. This is a **manual launch configuration only** and provides no evidence until Windows Sandbox is installed, running and its clipboard redirection is verified inside the guest. No configuration was applied to the user's Windows host.

## Live read-only Temporary Chat diagnostics (2026-10-13)

The code-owned WSL-to-Windows Chrome manager acquired its normal profile lease (no profile-lock bypass), navigated to real Temporary Chat and passed the driver's surface/auth/composer discovery. A deliberately ordinary Markdown sample was **not submitted**: optional automatic model/effort selection left one model picker **expanded** and two visible menu containers. The driver's bounded `recoverComposer` rejected continuing because the model popover could not be safely closed and composer focus was not verified.

Sanitized structural evidence after rejection: `originOK=true`, `temporary=true`, one visible contenteditable composer with form and usable bounds, hit testing inside the editor, zero dialogs, one model control expanded, two visible menus, one Send control disabled, zero assistant/user turns and zero Copy controls. The driver halted before Send and **before any Copy operation**; neither clipboard nor profile permissions were accessed.

A separate diagnostic harness suppressed **only optional model capability probing**, leaving the canonical driver's Send/accepted-turn/completion guards intact. Its CodeMCP-owned Chrome profile lease was acquired without overriding an existing lock, and **both** `Driver.Start` and `Driver.FollowUp` returned state `final`. The first answer was 22 bytes of DOM-extracted text and the follow-up was 59 bytes; the probe recorded only structural metadata, not the text.

**Verified real provider DOM:** With one final assistant turn, one visible Copy appeared beneath the response. After a follow-up containing a fenced code block, there were **two assistant turns and three visible Copy buttons**: one bottom-action Copy in each assistant turn and one extra Copy inside the code block. The newest assistant turn had **exactly one visible enabled bottom Copy**; the prior turn had one, and the nested code Copy was excluded. Both bottom Copy controls had `aria-label="Copy"` but **no** `data-testid="copy-turn-action-button"`; the valid action lived inside `.turn-action-controls` under a `[data-turn-key]` ancestor containing `[data-conversation-role="assistant"]`. No stop button, model picker or modal dialog was active after completion. Only the Go driver's final-turn proof identified completion; the metadata-only DOM probe deliberately reported `generationProven=false` to avoid independent unsupported claims.

**No real Copy click occurred.** The real response's clipboard payload and Windows OS clipboard invariance remain **unverified**. These live facts validate the selector/turn ownership only. In a separate OS-enforced Chromium/Linux sandbox, **30/30** offline CDP/Node tests passed after removing the synthetic `data-testid` and adding a deferred post-timeout write test.

Windows inventory found Windows 11 Pro with Hyper-V services available, but Windows Sandbox is **disabled/not installed**, the current process is **not Administrator** and `Get-VM` access is denied. We cannot establish an independent native Windows clipboard for verification in the current session. Enabling Windows Sandbox requires a separate administrator action (and potentially a reboot); no optional Windows feature, VM, browser profile permission or clipboard setting was modified.

After the feature is enabled, launch the supplied offline `.wsb` file with `ClipboardRedirection=Disable`, verify the configuration was honored, and run Windows guest-only synthetic fixtures with a guest-local sentinel. A real ChatGPT Copy experiment would additionally require a separately provisioned test account and carefully scoped guest network policy; do not enable networking merely to run the synthetic tests. **Never validate by reading or restoring the host clipboard.**

## Phase 7 cross-layer acceptance recheck (2026-10-13)

**Outcome: partial, Windows activation gate BLOCKED; canonical plan remains 6/7.** Nothing clicked the signed-in Windows ChatGPT Copy button, read/wrote/restored the Windows host clipboard, or changed Chrome clipboard permissions.

- A disposable Chromium fixture in real `bubblewrap` **user/network/IPC/PID isolation**, with a read-only repository and browser cache and isolated writable scratch, passed **30/30** Node/CDP tests, including native Chromium/Linux clipboard sentinel and negative execCommand bypass. Network access was disabled; real ChatGPT was never opened. These are not Windows OS clipboard results.
- Go tests passed for `internal/agent`, `internal/integrations/browser`, `internal/integrations/chatgptweb`, `internal/application`, `internal/cli` and `internal/interface/tui/page`, using an isolated temporary `CM_CONFIG_DIR`. Selected capture/lifecycle Go race tests passed. A new concurrent terminal-publication test verifies twelve readers, stable Markdown bytes/format, idempotent completion, rejection of stale generations, and exactly one backend close for completed/partial states; the race case passed **30 repeats**.
- Desktop passed **522/522 Vitest**, lint (0 errors; one pre-existing appearance-hook warning), typecheck and production build. Native Tauri Rust library passed **102 tests** after strengthening projection privacy: only scalar allowlisted metadata may enter broad streams; nested JSON/result bodies are dropped; numeric `attempt_generation` is retained for execution identity checks.
- The test-only Windows Window Station probe cross-compiled for `windows/amd64` but was **not launched**. Neither a signed-in Windows guest test nor a real Markdown clipboard payload test ran. The previous Windows inventory reported Sandbox not installed/enabled, no administrator token, and Hyper-V guest access denied. A fresh **read-only** Windows inventory script was blocked by existing unsigned-script execution policy; no policy bypass or host configuration changes were performed.

**Remaining mandatory guest acceptance, in order:**

1. Provision a disposable Windows Sandbox/Hyper-V guest under explicit administrator control; verify Windows guest identity and **disabled host clipboard redirection** before any clipboard operation. The supplied networking-disabled `.wsb` is a candidate configuration only, not proof of a running guest.
2. Inside that guest alone, run synthetic Chromium/CDP scenarios with a guest-local sentinel and confirm guest **OS clipboard** invariance on writeText, ClipboardItem.write, legacy execCommand, prebound native methods, iframe/isolated-world, delayed callbacks, navigation, cancellation and failed interception. Never access or restore host clipboard.
3. If a real-provider experiment is authorized, separately provision a disposable ChatGPT test account and guest-only network policy. Prove the exact original Markdown bytes from the final assistant-turn **bottom action Copy**, including prior-turn/nested code Copy exclusion, and that the guest OS clipboard stays unchanged. A Linux fixture or DOM-only evidence is insufficient.
4. **Only after** the two distinct guest-native proofs above, enable production Copy under the verified per-target isolation guard, then repeat Go-to-Desktop typed-result, native WebView release, retained-tab, dual Inspect and recovery smoke tests. Any unverified platform or failure must stay **no-click plaintext**.
5. Keep the canonical Phase 7 and Acceptance checkboxes open until guest-native safety and actual provider payload evidence exist.

## Running the tests

Node-only (no OS clipboard/network):

```sh
node --test internal/integrations/chatgptweb/testdata/assistant-turn-copy.test.mjs internal/integrations/chatgptweb/testdata/assistant-turn-interceptor-boundary.test.mjs
```

Real Chromium CDP/native clipboard fixture tests **must** be executed in an OS-enforced sandbox: private user/network/IPC/PID namespaces; `--clearenv` and explicit safe env allowlist; read-only source/browser/toolchain mounts; disposable scratch HOME/TMP; bounded wall clock and resources. Set `CODEMCP_OFFLINE_BROWSER_SANDBOX=1` **only inside that actual sandbox**. The flag alone is not isolation. Do not attach these tests to the user's real Chrome profile. Example from within such a sandbox, with Playwright installed:

```sh
node --test internal/integrations/chatgptweb/testdata/assistant-turn-*.test.mjs
```

On 2026-10-13: **30/30 Node/CDP tests passed** within a network/IPC/PID/user-isolated Chromium Linux fixture. The final assistant action has no `data-testid` in the real provider DOM. These offline tests cannot prove Windows host clipboard safety or exact real Copy bytes.

## Known safety limits and unresolved blockers

1. **Assistant-turn identity is now verified on real completed responses**, including the older turn and nested code Copy. The exact bottom-action selector is `.turn-action-controls button[aria-label="Copy"]` under the verified `[data-turn-key]` assistant root; the real action lacks `data-testid="copy-turn-action-button"`. Its **real Markdown clipboard payload remains unverified**. Never click any global `button[aria-label="Copy"]`.
2. **Windows OS clipboard neutrality has NOT been established.** Managed Chrome profiles share the user's Windows clipboard; Chromium/Linux sandbox sentinel is not a substitute. A previous Windows private Window Station creation was denied. Require an independently isolated Windows session/VM or verified private clipboard owner before any real Copy clicking. Do not read/save/restore or write the host clipboard.
3. CDP `Browser.setPermission(clipboard-write:denied)` applies across **all tabs of the same origin in a browser context**. Do not set permissions on a shared signed-in profile without confirmed exclusive context ownership. Denial alone does not block native legacy Copy.
4. A copied Markdown response may be generated through browser-native event, prebound methods, deferred callbacks, isolated worlds or out-of-process frames. Browser-level permission plus page-main-world interception is not sufficient to assert no bypass without the full isolated Windows test.
5. Missing/ambiguous action, unproven final turn, absent interceptor or unsafe browser context must follow the existing Go driver's bounded DOM plaintext path **without clicking**. Store a truthful `result_format=plaintext` when Phase 2 introduces typed results. Never treat fixture success as permission to enable production Copy.

**Production Copy activation remains disabled until the original Markdown and isolated Windows clipboard safety are verified.**
