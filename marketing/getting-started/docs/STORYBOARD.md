# Storyboard and screenplay

The words live in `script/screenplay.json`; this page adds the picture. One frame of every beat is in the [contact sheet](contact-sheet.jpg), in this order.

**Idea.** A clay signal wants to get from a chat into a project. First it is turned back, and a person carries everything by hand. Then it
arrives, stops wherever a person decides, and returns in green. Setup and decisions happen in warm light, long editor and terminal work in
warm dark, so that the bright board with the working filter is the release. At the end the signal draws the mark it came from.

## 0:00 Getting Started

| Time | On-screen instruction | Picture |
|---|---|---|
| 0:00 | CodeMCP • Getting Started *From chat to a working feature* | Two clay pieces, C and M, meet on bone and become the flat mark. Title. The mark shrinks to a dot. |

## 0:06 Why another subscription?

| Time | On-screen instruction | Picture |
|---|---|---|
| 0:06 | Want to vibe code without paying for another coding agent? | The dot tries to cross from a chat to a project and is turned back. |
| 0:10 | The chat writes the code. You do the rest. *Ask. Copy. Paste. Test. Copy the error. Ask again.* | One hand carries code and errors past worn Ctrl, C and V keys, faster each round. |
| 0:20 | What if the chat could work in your project? | The same line now arrives; a change and a passing test come back in green. |
| 0:25 | One request. Still there after a refresh. *Interfaces are recreated and simplified for clarity.* | The board goes from nine tasks to three, reloads, and keeps the filter. |
| 0:30 | Let's build it together. | Words only. |

## 0:33 One request, there and back

| Time | On-screen instruction | Picture |
|---|---|---|
| 0:33 | You ask. The request takes one path. *Chat → connection → CodeMCP → your active workspace* | One pan along the path: chat, connection, sign-in, permissions, a person, the workspace. |
| 0:39 | Reading just runs. | A read passes and returns. |
| 0:44 | A change waits for you. *Ask for Approval is the mode you start in.* | A change stops at the person; the real approval page; Allow once. |
| 0:51 | The result goes back to the chat. | The whole path, with the result on its way back. |
| 0:54 | CodeMCP brings no AI model. *Your chat's plan, limits and prices apply.* | The AI model stands on the provider's side. |

## 0:59 Activate your workspace

| Time | On-screen instruction | Picture |
|---|---|---|
| 0:59 | Install CodeMCP. *VS Code → Extensions → search CodeMCP → Install* | Marketplace search, Install, installed. |
| 1:05 | Open a project you trust. *Workspace Trust is VS Code's own setting.* | VS Code's trust question, then the open project. |
| 1:10 | Open CodeMCP and choose Activate here. | The CodeMCP icon, Activate here, active. |
| 1:17 | Open Control Center. Check the name and Ready. | Control Center: name and Ready outlined. |
| 1:23 | One workspace per machine is active at a time. *Only Activate here moves it.* | A second window asks to take over; Cancel keeps the light on `task-board`. |
| 1:29 | Local, WSL, SSH or Dev Container. *Keep VS Code open.* | Computer, WSL, server and container, each with its own mark. |

## 1:33 Pick one route

| Time | On-screen instruction | Picture |
|---|---|---|
| 1:33 | Which chat do you use? You need one route. | Four rows, client first. Each opens for plan and needs, then keeps its chapter time. |

## 1:53 Connect Claude

| Time | On-screen instruction | Picture |
|---|---|---|
| 1:53 | Turn on OAuth. *Control Center → Access → Authentication → OAuth → Save changes → Apply* | Access, Authentication, the switch, Save, Apply with the sentence about the public address. |
| 2:02 | Copy the MCP URL. | The address becomes a clay slip that travels along. |
| 2:07 | Add it to Claude as a custom connector. *claude.ai/customize/connectors → Add → Add custom connector* | Claude's connector page: Add, paste, Continue, OAuth detected, Connect. |
| 2:15 | Two codes. They must match. *If they don't, or you didn't start this, choose Deny.* | Browser and VS Code; the codes compared character by character. |
| 2:22 | Check where it leads. Keep only Read. | Redirect host, five permissions, the extra ticks cleared, Approve. |
| 2:31 | Turn CodeMCP on in the chat. Ask something harmless. *Claude may ask too. That is separate from VS Code.* | Connector switched on, the question typed, two reads. |
| 2:38 | The right answer is your proof. | Name and test command ringed in the answer and in the project. |
| 2:44 | Closed VS Code? The address changes. *Remove the connector, add the new MCP URL, approve again.* | The old address struck out, the new one, three steps. |

## 2:50 Decide what AI can do

| Time | On-screen instruction | Picture |
|---|---|---|
| 2:50 | Three checks before anything changes. *The grant, the permission mode, and you.* | A write passes grant, mode and person; a download is refused at the grant. |
| 2:59 | Five permission modes. Stay on Ask for Approval. | Five modes against five permissions: runs, asks, refused. |
| 3:08 | Watch all five permissions in a practice window. *Nothing to do here.* | A second window, `task-board-practice`, becomes active. |
| 3:13 | Read: look, change nothing. | A file is read, nothing changes. |
| 3:19 | Write: read the edit before you decide. | The edit hard-codes `"Maya"`; what that means for Theo; Deny; the file is unchanged. |
| 3:29 | Ask for a better version. Allow it once. | The correction in the chat, `currentUser`, Allow once, the changed line. |
| 3:38 | Execute: check the command and the directory. *It runs with your permissions.* | Command, directory, the terminal. |
| 3:46 | Network: see what is fetched. | A grammar goes from GitHub into CodeMCP's storage, not into the project. |
| 3:53 | Control: only when you need it. | A breakpoint; then the sign-in page, where Control ticks everything. |
| 4:01 | What did you just allow? | Three answers, three lanes; then the missing permission no answer can add. |

## 4:11 Build the feature

| Time | On-screen instruction | Picture |
|---|---|---|
| 4:11 | Back in task-board: Activate here. *The practice never touched it.* | Back to the `task-board` window, Activate here. |
| 4:15 | Your client needs Write and Execute now. *Access → Authentication → Authorized clients → Revoke. Then connect again.* | Revoke, connect again, compare the codes, tick Write and Execute, Approve. |
| 4:27 | The request from the beginning. | The request of the opening, word for word; two reads. |
| 4:34 | First the rule: only the current user's tasks. | The rule with `currentUser`; Allow once. |
| 4:43 | Then the button, and a choice that is saved. | The exact edit; a before and after picture beside it; back to the page; Allow once. |
| 4:56 | Claude writes tests too. | A new test file; Allow once. |
| 5:03 | Check the command. Run the tests. | `npm test` in the project folder; four tests pass. |
| 5:11 | Now try it yourself. *In a terminal: npm start. Then open localhost:4173.* | The board; My tasks; nine tasks become three. |
| 5:18 | Refresh. Still selected. | The page goes blank, returns, and the filter is still on. |
| 5:25 | Asked, reviewed, tested, working. | The board and Claude's answer. |
| 5:29 | You're connected. Explore other ways. *Cloudflare routes start with OAuth.* | The other routes with their chapter times. |

## 5:34 Connect ChatGPT

| Time | On-screen instruction | Picture |
|---|---|---|
| 5:34 | Add it from Plugins. *Plugins → + → Add custom MCP server* | Where the entry is in ChatGPT, and the Cloudflare fork. |
| 5:43 | In the OpenAI Platform: a tunnel and a restricted key. *platform.openai.com → Tunnels, then API keys* | A tunnel for the ChatGPT workspace, then a restricted key. |
| 5:52 | In CodeMCP: the tunnel ID, then the key. *Access → Connections → OpenAI → Set up tunnel* | Set up tunnel: ID, key, Connected. |
| 6:00 | In ChatGPT: a custom MCP server through the tunnel. *Plugins → + → Add custom MCP server* | Plugins, Add custom MCP server, Tunnel, Create as a plugin, Install. |
| 6:09 | Mention @CodeMCP and ask the same question. | The same question, the same answer; no consent page; the way on. |

## 6:19 Cloudflare: permanent or temporary

| Time | On-screen instruction | Picture |
|---|---|---|
| 6:19 | First, get a tunnel token from Cloudflare. *Networking → Tunnels → Create Tunnel. Copy the part after “service install”.* | Cloudflare's Tunnels page: create a tunnel, copy only the token after `service install`. |
| 6:30 | Named Tunnel: one address that stays. *Needs a Cloudflare account and your own domain.* | Token, hostname, OAuth, Review, Apply. |
| 6:41 | In Cloudflare: route the hostname to CodeMCP. | Hostname and service URL travel into Cloudflare's route form. |
| 6:48 | Turn it on. Add it to your chat. Ask. *Remove an old connector first.* | Switch on, copy the URL, add it to the chat, a harmless question. |
| 6:57 | Quick Tunnel: no domain needed. *The token's permissions decide what AI can do. A new address every start.* | Start; read works with Read, editing needs Write and the permission mode applies. |
| 7:05 | OAuth has its own Quick address. *Your grant sets what it can do.* | The two temporary addresses side by side. |

## 7:11 Other MCP clients

| Time | On-screen instruction | Picture |
|---|---|---|
| 7:11 | Most clients ask for the same three things. *Turn on OAuth and copy the MCP URL, as for Claude.* | A neutral client: add server, name, URL, OAuth; codes compared; Approve. |
| 7:20 | Approve it in VS Code. Ask the same question. | Connected; the same question and answer. |

## 7:26 Local LLM

| Time | On-screen instruction | Picture |
|---|---|---|
| 7:26 | For an app that runs a local model. *Access → Connections → Local MCP → Turn on → Copy URL* | Local MCP on, the URL copied into the app. |
| 7:31 | One token per app. *Access → Authentication → Bearer tokens → Create token* | Name, expiry, connection, Read, review, Create token. |
| 7:41 | Shown once. Paste it into the client's key field. | The secret appears once and goes into the client's key field. |
| 7:48 | Check that it works. *To edit files: Edit the token, add Write and Execute.* | A read works; where to add Write and Execute. |

## 7:54 Disconnect and recover

| Time | On-screen instruction | Picture |
|---|---|---|
| 7:54 | Disconnect, or fix a failure. *No answer? Look for an active workspace.* | `NotActive`, Activate here, the same question works. |
| 8:02 | Stuck on “Reconnecting…”? Reconnect by hand. *Access → Connections → Cloudflare Named → Technical details → Reconnect* | The Named Tunnel keeps reconnecting; Technical details, Reconnect, Ready. Then the other routes. |
| 8:13 | Done? Revoke the client. | Authorized clients, Revoke, the client is out. |
| 8:19 | Then close the address. *This stops everyone on it.* | OAuth off closes the address for everyone; where the other routes are switched off. |

## 8:29 Let AI in. Keep the keys.

| Time | On-screen instruction | Picture |
|---|---|---|
| 8:29 | Your chat. Your project. Your decision. | The request and the working board. |
| 8:32 | Let AI in. Keep the keys. *Install CodeMCP from the VS Code Marketplace* | The signal draws the mark. Line, install hint, plan note. |
