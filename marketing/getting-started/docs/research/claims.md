# Claims in the screenplay

Every sentence of `script/screenplay.json`, checked on **2026-12-29** against CodeMCP 0.6.0 (commit cf0866b7) and official provider pages.
"True" means supported by source or documentation. No provider account was used, so nothing here is a live test. Chapter titles are
headings; those that state something repeat the sentences below them.

## Corrected in the screenplay today

| Beat | First version | Current text |
| --- | --- | --- |
| act.one | One workspace is active at a time. | One workspace per machine is active at a time.<br>Only Activate here moves it. |
| cl.oauth | … → OAuth → Save changes | Turn on OAuth.<br>Control Center → Access → Authentication → OAuth → Save changes → Apply<br>Turn on OAuth. Control Center → Access → Authentication → OAuth → Save changes → Apply<br>This opens a temporary public address. Clients still need your approval. |
| cl.add | claude.ai → Customize → Connectors → Add | Add it to Claude as a custom connector.<br>claude.ai/customize/connectors → Add → Add custom connector |
| dec.practice | A separate client and folder. Your project stays as it is. | Watch all five permissions in a practice window.<br>Nothing to do here. |
| bld.back | (missing: the switch back to task-board) | Back in task-board: Activate here.<br>The practice never touched it. |
| gpt.ask | This route has no permission page. … | Mention @CodeMCP and ask the same question.<br>No consent page here: stay on Ask for Approval.<br>Next: “Decide what AI can do”. Skip the Claude reconnect. |
| cf.oauth | Your grant sets what it can do. | OAuth has its own Quick address.<br>Your grant sets what it can do. |
| cf.check | (missing: what happens to the old connector) | Turn it on. Add it to your chat. Ask.<br>Remove an old connector first.<br>Remove an old connector first. Works for Claude, ChatGPT and others.<br>Next: “Decide what AI can do”. |
| rec.stop | Revoking stops a client. Closing the address stops everyone. | Then close the address.<br>This stops everyone on it.<br>Then close the address: OAuth off. It stops everyone on it.<br>ChatGPT: OpenAI connection off. Permanent: Named Tunnel off.<br>Bearer: revoke the token, Local MCP off. |

## Every sentence

Open "needs change": 3.

| Beat | On screen | Verdict | Evidence | Checked |
| --- | --- | --- | --- | --- |
| **intro** | **Getting Started** | heading | the rows below | 2026-12-29 |
| intro.mark | CodeMCP • Getting Started<br>From chat to a working feature | true | Title. `README.md:19-20` | 2026-12-29 |
| **why** | **Why another subscription?** | heading | the rows below | 2026-12-29 |
| why.ask | Want to vibe code without paying for another coding agent? | true | A question, not a promise; the limits follow in trip.costs. https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp | 2026-12-29 |
| why.loop | The chat writes the code. You do the rest.<br>Ask. Copy. Paste. Test. Copy the error. Ask again. | true | Describes a chat without tools; an illustration. `README.md:19-20` for the contrast | 2026-12-29 |
| why.connect | What if the chat could work in your project? | true | `README.md:19-20` | 2026-12-29 |
| why.tease | One request. Still there after a refresh.<br>Interfaces are recreated and simplified for clarity. | true | `marketing/getting-started/demo/feature.mjs:22-61`; the four tests pass. Disclosure: `marketing/getting-started/docs/CONTRACT.md:37` | 2026-12-29 |
| why.lets | Let's build it together. | true | Invitation, claims nothing; the request follows in `marketing/getting-started/docs/CONTRACT.md:14` | 2026-12-29 |
| **trip** | **One request, there and back** | heading | the rows below | 2026-12-29 |
| trip.out | You ask. The request takes one path.<br>Chat → connection → CodeMCP → your active workspace | true | `README.md:77-94` | 2026-12-29 |
| trip.read | Reading just runs. | true | `crates/gateway/src/policy.rs:121`. Holds for CodeMCP; the chat may still ask by itself (cl.ask) | 2026-12-29 |
| trip.write | A change waits for you.<br>Ask for Approval is the mode you start in. | true | `crates/gateway/src/policy.rs:72,123`. True of the modes that ask; Auto Execute, Trusted Workspace and Full Control skip some or all questions | 2026-12-29 |
| trip.back | The result goes back to the chat. | true | `README.md:77-94` | 2026-12-29 |
| trip.costs | CodeMCP brings no AI model.<br>Your chat's plan, limits and prices apply. | true | `README.md:19-20,46`; https://claude.com/pricing | 2026-12-29 |
| **activate** | **Activate your workspace** | heading | the rows below | 2026-12-29 |
| act.install | Install CodeMCP.<br>VS Code → Extensions → search CodeMCP → Install | true | https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp; `README.md:59` | 2026-12-29 |
| act.trust | Open a project you trust.<br>Workspace Trust is VS Code's own setting. | true | https://code.visualstudio.com/docs/editing/workspaces/workspace-trust; `extensions/codemcp/src/workspace/host.ts:547` | 2026-12-29 |
| act.click | Open CodeMCP and choose Activate here. | true | `extensions/codemcp/l10n/en.json:2551`; `extensions/codemcp/src/ui/presentation/sidebar.ts:65` | 2026-12-29 |
| act.check | Open Control Center. Check the name and Ready. | true | `extensions/codemcp/l10n/en.json:474`; `extensions/codemcp/src/webview/control-center/header.tsx:69-98` | 2026-12-29 |
| act.one | One workspace per machine is active at a time.<br>Only Activate here moves it. | true | `README.md:36,114`; `docs/concepts/coordination.md:5-6`; `extensions/codemcp/l10n/en.json:3941` | 2026-12-29 |
| act.where | Local, WSL, SSH or Dev Container.<br>Keep VS Code open. | true | `README.md:24,54`; `docs/concepts/architecture.md:5-6,93-98`. WSL is tested, SSH and Dev Containers are not (`docs/development/compatibility.md:20-22`): never add "tested" | 2026-12-29 |
| **pick** | **Pick one route** | heading | the rows below | 2026-12-29 |
| pick.routes | Which chat do you use? You need one route.<br>Claude: Cloudflare, Quick or Named, with OAuth. Check your plan.<br>ChatGPT: the same, or OpenAI's Secure MCP Tunnel. Check your plan.<br>Other MCP clients: Cloudflare, Quick or Named.<br>A local LLM: Local MCP on this computer, with a Bearer token.<br>We start with Claude. | needs change: "Other MCP clients: Cloudflare, Quick or Named." → "Other MCP clients: Cloudflare, Quick or Named, with OAuth." | https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp; https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt; https://developers.cloudflare.com/tunnel/get-started/; `docs/connections/overview.md:11`; `crates/gateway/src/tokens.rs:69-74`; [providers](providers.md) section 9.1; `docs/connections/local-http.md:5,21-24` | 2026-12-29 |
| **claude** | **Connect Claude** | heading | the rows below | 2026-12-29 |
| cl.oauth | Turn on OAuth.<br>Control Center → Access → Authentication → OAuth → Save changes → Apply<br>Turn on OAuth. Control Center → Access → Authentication → OAuth → Save changes → Apply<br>This opens a temporary public address. Clients still need your approval. | true | `extensions/codemcp/l10n/en.json:4219,2725-2726`; `docs/connections/oauth.md:141-144` | 2026-12-29 |
| cl.url | Copy the MCP URL. | true | `extensions/codemcp/l10n/en.json:1507` | 2026-12-29 |
| cl.add | Add it to Claude as a custom connector.<br>claude.ai/customize/connectors → Add → Add custom connector | true | https://claude.com/docs/connectors/custom/add-unlisted | 2026-12-29 |
| cl.code | Two codes. They must match.<br>If they don't, or you didn't start this, choose Deny. | true | `extensions/codemcp/l10n/en.json:3300-3301` | 2026-12-29 |
| cl.scope | Check where it leads. Keep only Read.<br>Check where it leads: the redirect host must be claude.ai.<br>More boxes ticked? Clear them. Keep only Read, then Approve. | true | `extensions/codemcp/l10n/en.json:3306-3307`; `extensions/codemcp/src/ui/oauth-consent.ts:63`. Callback `https://claude.ai/api/mcp/auth_callback`: https://claude.com/docs/connectors/custom/add-unlisted | 2026-12-29 |
| cl.ask | Turn CodeMCP on in the chat. Ask something harmless.<br>Claude may ask too. That is separate from VS Code. | true | https://claude.com/docs/connectors/getting-started | 2026-12-29 |
| cl.proof | The right answer is your proof. | true | `marketing/getting-started/demo/task-board/README.md:6`. Written for the film, not a live Claude answer | 2026-12-29 |
| cl.temp | Closed VS Code? The address changes.<br>Remove the connector, add the new MCP URL, approve again. | true | `docs/connections/oauth.md:141-146`; https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp. "Restart" means that the gateway ends, for example when its window closes or reloads | 2026-12-29 |
| **decide** | **Decide what AI can do** | heading | the rows below | 2026-12-29 |
| dec.gates | Three checks before anything changes.<br>The grant, the permission mode, and you. | true | `crates/mcp/src/server.rs:1142-1240`; `crates/gateway/src/backend.rs:803-1106` | 2026-12-29 |
| dec.modes | Five permission modes. Stay on Ask for Approval. | true | `crates/gateway/src/policy.rs:72,90-130` | 2026-12-29 |
| dec.practice | Watch all five permissions in a practice window.<br>Nothing to do here. | true | `docs/connections/oauth.md:69-74`; `docs/concepts/coordination.md:49-51,58-59`. Must be a second window | 2026-12-29 |
| dec.read | Read: look, change nothing. | true | `crates/gateway/src/tools.rs:107-124` | 2026-12-29 |
| dec.deny | Write: read the edit before you decide. | true | `crates/gateway/src/tools.rs:309-313`; `marketing/getting-started/demo/feature.mjs:11` | 2026-12-29 |
| dec.revise | Ask for a better version. Allow it once. | true | `marketing/getting-started/demo/feature.mjs:12`; `extensions/codemcp/l10n/en.json:2619` | 2026-12-29 |
| dec.execute | Execute: check the command and the directory.<br>It runs with your permissions. | true | `crates/gateway/src/tools.rs:365-369,512-516`; `README.md:27` | 2026-12-29 |
| dec.network | Network: see what is fetched. | true | `crates/gateway/src/tools.rs:190-194`; `crates/ast/src/language/wasm_grammars.rs` | 2026-12-29 |
| dec.control | Control: only when you need it. | true | `crates/gateway/src/tools.rs:456-460`; `docs/connections/oauth.md:47-50` | 2026-12-29 |
| dec.once | What did you just allow?<br>Deny: nothing changes. Allow once: this request.<br>Allow for this session: matching requests, one hour at most.<br>Missing permission? Reconnect to add it. | true | `crates/gateway/src/governance.rs:12-13,654-708,1104-1143`; `docs/connections/oauth.md:50-53`. "Reconnect" is for OAuth; a Bearer token is edited instead | 2026-12-29 |
| **build** | **Build the feature** | heading | the rows below | 2026-12-29 |
| bld.back | Back in task-board: Activate here.<br>The practice never touched it. | true | `crates/gateway/tests/ingress/oauth_http.rs:1588-1627`; `docs/connections/oauth.md:72-74` | 2026-12-29 |
| bld.grant | Claude needs Write and Execute now.<br>Access → Authentication → Authorized clients → Revoke. Then connect again.<br>Claude needs Write and Execute now. Access → Authentication → Authorized clients → Revoke<br>Then connect again. Same codes? Tick Write and Execute. | true | `extensions/codemcp/l10n/en.json:1481,3391`; https://claude.com/docs/connectors/getting-started (Connect or Reconnect). A grant has no edit button; keep Read ticked; code: `extensions/codemcp/l10n/en.json:3300-3301` | 2026-12-29 |
| bld.ask | The request from the beginning. | true | `marketing/getting-started/docs/CONTRACT.md:14` | 2026-12-29 |
| bld.filter | First the rule: only the current user's tasks. | true | `marketing/getting-started/demo/feature.mjs:22` | 2026-12-29 |
| bld.board | Then the button, and a choice that is saved. | true | `marketing/getting-started/demo/feature.mjs:23-31` | 2026-12-29 |
| bld.tests | Claude writes tests too. | true | `marketing/getting-started/demo/feature.mjs:32-60` | 2026-12-29 |
| bld.run | Check the command. Run the tests. | true | `marketing/getting-started/demo/feature.mjs:61`; run on a copy with these edits: 4 passed, 0 failed | 2026-12-29 |
| bld.use | Now try it yourself.<br>In a terminal: npm start. Then open localhost:4173.<br>Now try it yourself. In a terminal: npm start. Then open localhost:4173. | true | `marketing/getting-started/demo/feature.mjs:26,39`; `marketing/getting-started/demo/task-board/README.md:5` | 2026-12-29 |
| bld.refresh | Refresh. Still selected. | true | `marketing/getting-started/demo/feature.mjs:27-28,43-58` | 2026-12-29 |
| bld.result | Asked, reviewed, tested, working. | true | `marketing/getting-started/demo/feature.mjs:19-62` | 2026-12-29 |
| bld.explore | You're connected. Explore other ways.<br>Cloudflare routes start with OAuth. | true | `docs/connections/overview.md:8-13` | 2026-12-29 |
| **chatgpt** | **Connect ChatGPT** | heading | the rows below | 2026-12-29 |
| gpt.plan | Check your plan first.<br>Plugins → +. No “Add custom MCP server”? Stop here.<br>Check your plan first. Documented for Business, Enterprise, Edu.<br>ChatGPT: Plugins → +. No “Add custom MCP server”? Stop here. | true | https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt; the pricing page also lists Plus and Pro, see [providers](providers.md) section 3.1 | 2026-12-29 |
| gpt.platform | In the OpenAI Platform: a tunnel and a restricted key.<br>platform.openai.com → Tunnels, then API keys<br>platform.openai.com → Tunnels: link your ChatGPT workspace.<br>API keys: Restricted, only Tunnels Read and Use. | true | https://developers.openai.com/api/docs/guides/secure-mcp-tunnels; https://github.com/openai/tunnel-client/blob/master/docs/permissions.md | 2026-12-29 |
| gpt.codemcp | In CodeMCP: the tunnel ID, then the key.<br>Access → Connections → OpenAI → Set up tunnel | true | `extensions/codemcp/l10n/en.json:1223`; `extensions/codemcp/src/ui/tunnel.ts:53-68` | 2026-12-29 |
| gpt.add | In ChatGPT: a custom MCP server through the tunnel.<br>Plugins → + → Add custom MCP server<br>In ChatGPT: a custom MCP server through the tunnel. Plugins → + → Add custom MCP server<br>Server URL works too: your Cloudflare address, with OAuth. | true | https://developers.openai.com/api/docs/guides/custom-mcp-server; https://developers.openai.com/api/docs/guides/secure-mcp-tunnels. "No authentication" as the choice is an inference, see [providers](providers.md) section 9. Server URL with OAuth: [providers](providers.md) section 9.1 | 2026-12-29 |
| gpt.ask | Mention @CodeMCP and ask the same question.<br>No consent page here: stay on Ask for Approval.<br>Next: “Decide what AI can do”. Skip the Claude reconnect. | needs change: "No consent page here: stay on Ask for Approval." → "The tunnel has no consent page: stay on Ask for Approval." | https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt; `crates/gateway/src/tunnel.rs:33-44` | 2026-12-29 |
| **cloudflare** | **Cloudflare: permanent or temporary** | heading | the rows below | 2026-12-29 |
| cf.named | Named Tunnel: one address that stays.<br>Needs a Cloudflare account and your own domain. First turn on OAuth.<br>Named Tunnel: one address that stays. Needs a Cloudflare account and your own domain.<br>First turn on OAuth. Then: Access → Connections → Cloudflare Named.<br>Paste the tunnel token. Set the hostname, and Who may call to OAuth. | true | `docs/connections/oauth.md:139-140`; https://developers.cloudflare.com/tunnel/get-started/; `extensions/codemcp/src/webview/editor/kinds/named.tsx:67-121` | 2026-12-29 |
| cf.dash | In Cloudflare: route the hostname to CodeMCP. | true | https://developers.cloudflare.com/tunnel/get-started/ | 2026-12-29 |
| cf.check | Turn it on. Add it to your chat. Ask.<br>Remove an old connector first.<br>Remove an old connector first. Works for Claude, ChatGPT and others.<br>Next: “Decide what AI can do”. | true | `crates/gateway/src/hub.rs:833-840`; `crates/gateway/src/oauth_manager.rs:760-769,1063-1083`; https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp. "Works" rests on documentation, not on a live run | 2026-12-29 |
| cf.quick | Quick Tunnel: no domain needed.<br>The token's permissions decide what AI can do. A new address every start. | true | commit 418d3ea8; `extensions/codemcp/src/ui/presentation/connections-page.ts`; `extensions/codemcp/l10n/en.json`; https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/ | 2026-12-30 |
| cf.oauth | OAuth has its own Quick address.<br>Your grant sets what it can do. | true | commit 418d3ea8; `docs/connections/oauth.md`; `extensions/codemcp/l10n/en.json` | 2026-12-30 |
| **other** | **Other MCP clients** | heading | the rows below | 2026-12-29 |
| oth.add | Most clients ask for the same three things.<br>A name, the MCP URL, and how to sign in. | true | [providers](providers.md) section 9.1: Mistral, Perplexity, Open WebUI, Claude and ChatGPT ask for all three; Grok's page names the URL and the sign-in | 2026-12-29 |
| oth.ask | Approve it in VS Code. Ask the same question. | true | `docs/connections/oauth.md:38-41`. True for OAuth | 2026-12-29 |
| **bearer** | **Local LLM** | heading | the rows below | 2026-12-29 |
| br.local | For an app that runs a local model.<br>Access → Connections → Local MCP → Turn on → Copy URL | true | `docs/connections/local-http.md:5-12`; [providers](providers.md) section 9.1. The model must support tools; the port changes on every restart | 2026-12-29 |
| br.create | One token per app.<br>Access → Authentication → Bearer tokens → Create token | true | `extensions/codemcp/l10n/en.json:2486` | 2026-12-29 |
| br.once | Shown once. Paste it into the client's key field. | true | `extensions/codemcp/l10n/en.json:532`; https://claude.com/docs/connectors/custom/add-unlisted; [providers](providers.md) section 9.1 (key field or JSON header) | 2026-12-29 |
| br.check | Check that it works. Revoke it when you are done.<br>To edit: a new token with Write and Execute. | needs change: "To edit: a new token with Write and Execute." → "To edit files: Edit the token, add Write and Execute." | `docs/connections/local-http.md:40-42`; `crates/gateway/src/tokens.rs:630`; editing: `docs/connections/local-http.md:38-39` | 2026-12-29 |
| **recover** | **If something fails** | heading | the rows below | 2026-12-29 |
| rec.fail | No answer? Look for an active workspace. | true | `docs/connections/oauth.md:75`; `crates/gateway/src/backend.rs:182-187` | 2026-12-29 |
| rec.revoke | Done? Revoke the client. | true | `docs/connections/oauth.md:42-43` | 2026-12-29 |
| rec.stop | Then close the address.<br>This stops everyone on it.<br>Then close the address: OAuth off. It stops everyone on it.<br>ChatGPT: OpenAI connection off. Permanent: Named Tunnel off.<br>Bearer: revoke the token, Local MCP off. | true | `crates/gateway/src/auth.rs:430-451`; `crates/gateway/src/oauth_manager.rs:1175-1181`. OpenAI, Local and Bearer routes are other addresses and stay up; `docs/connections/local-http.md:11-12` | 2026-12-29 |
| **close** | **Let AI in. Keep the keys.** | heading | the rows below | 2026-12-29 |
| end.board | Your chat. Your project. Your decision. | true | `crates/gateway/src/policy.rs:72,123` | 2026-12-29 |
| end.line | Let AI in. Keep the keys.<br>Install CodeMCP from the VS Code Marketplace | true | https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp: public, not a preview, 0.6.0, five platforms | 2026-12-29 |

## Easy to get wrong in the picture

- Four hosts (Local, WSL, SSH, Dev Container) do not share one active workspace. Show a takeover only between two windows of one machine.
- "Stop tunnel" on the Cloudflare Quick page does not close Claude's address. Turning OAuth off does.
- Claude reconnects at the same address after a revoke. Remove and add again only when the address is new.
- Assistant sentences, provider windows and "Connected" states are reconstructions, not recordings of a live account.

## Added after the audit (2026-12-29, lead)

- `cf.token`: Networking → Tunnels → Create Tunnel; CodeMCP needs only the token after `service install` (`docs/connections/chatgpt-setup.md:72-73`; owner's screenshots).
- `rec.reconnect`: Reconnect exists for the OpenAI and Named tunnels (`src/ui/presentation/connections-page.ts:226,310`); outbound UDP 7844 (`routes-auth.md` section 6).
- ChatGPT entry: owner observation, see `providers.md`.
