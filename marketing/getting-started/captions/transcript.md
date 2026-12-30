# CodeMCP Getting Started: From chat to a working feature

The film has no voice. This is every instruction it shows, with the time it appears.

## 0:00 Getting Started

- **0:00** CodeMCP • Getting Started. From chat to a working feature.

## 0:06 Why another subscription?

- **0:06** Want to vibe code without paying for another coding agent?
- **0:10** The chat writes the code. You do the rest. Ask. Copy. Paste. Test. Copy the error. Ask again.
- **0:20** What if the chat could work in your project?
- **0:25** One request. Still there after a refresh. Interfaces are recreated and simplified for clarity.
- **0:30** Let's build it together.

## 0:33 One request, there and back

- **0:33** You ask. The request takes one path. Chat → connection → CodeMCP → your active workspace.
- **0:39** Reading just runs.
- **0:44** A change waits for you. Ask for Approval is the mode you start in.
- **0:51** The result goes back to the chat.
- **0:54** CodeMCP brings no AI model. Your chat's plan, limits and prices apply.

## 0:59 Activate your workspace

- **0:59** Install CodeMCP. VS Code → Extensions → search CodeMCP → Install.
- **1:05** Open a project you trust. Workspace Trust is VS Code's own setting.
- **1:10** Open CodeMCP and choose Activate here.
- **1:17** Open Control Center. Check the name and Ready.
- **1:23** One workspace per machine is active at a time. Only Activate here moves it.
- **1:29** Local, WSL, SSH or Dev Container. Keep VS Code open.

## 1:33 Pick one route

- **1:33** Which chat do you use? You need one route. Claude: Cloudflare, Quick or Named, with OAuth. Check your plan. ChatGPT: the same, or OpenAI's Secure MCP Tunnel. Other MCP clients: Cloudflare, Quick or Named, with OAuth. A local LLM: Local MCP with a Bearer token, or Cloudflare. We start with Claude.

## 1:53 Connect Claude

- **1:53** Turn on OAuth. Control Center → Access → Authentication → OAuth → Save changes → Apply. This opens a temporary public address. Clients still need your approval.
- **2:02** Copy the MCP URL.
- **2:07** Add it to Claude as a custom connector. claude.ai/customize/connectors → Add → Add custom connector.
- **2:15** Two codes. They must match. If they don't, or you didn't start this, choose Deny.
- **2:22** Check where it leads: the redirect host must be claude.ai. More boxes ticked? Clear them. Keep only Read, then Approve.
- **2:31** Turn CodeMCP on in the chat. Ask something harmless. Claude may ask too. That is separate from VS Code.
- **2:38** The right answer is your proof.
- **2:44** Closed VS Code? The address changes. Remove the connector, add the new MCP URL, approve again.

## 2:50 Decide what AI can do

- **2:50** Three checks before anything changes. The grant, the permission mode, and you.
- **2:59** Five permission modes. Stay on Ask for Approval.
- **3:08** Watch all five permissions in a practice window. Nothing to do here.
- **3:13** Read: look, change nothing.
- **3:19** Write: read the edit before you decide.
- **3:29** Ask for a better version. Allow it once.
- **3:38** Execute: check the command and the directory. It runs with your permissions.
- **3:46** Network: see what is fetched.
- **3:53** Control: only when you need it.
- **4:01** Deny: nothing changes. Allow once: this request. Allow for this session: matching requests, one hour at most. Missing permission? Reconnect to add it.

## 4:11 Build the feature

- **4:11** Back in task-board: Activate here. The practice never touched it.
- **4:15** Your client needs Write and Execute now. OAuth: Authorized clients → Revoke. Connect again. Keep Read, Write, Execute; clear Network. Local token: edit.
- **4:27** The request from the beginning.
- **4:34** First the rule: only the current user's tasks.
- **4:43** Then the button, and a choice that is saved.
- **4:56** Claude writes tests too.
- **5:03** Check the command. Run the tests.
- **5:11** Now try it yourself. In a terminal: npm start. Then open localhost:4173.
- **5:18** Refresh. Still selected.
- **5:25** Asked, reviewed, tested, working.
- **5:29** You're connected. Explore other ways. Cloudflare routes start with OAuth.

## 5:34 Connect ChatGPT

- **5:34** In ChatGPT: Plugins → + → Add custom MCP server. Using Cloudflare? Skip the OpenAI tunnel.
- **5:43** In the OpenAI Platform: a tunnel and a restricted key. platform.openai.com → Tunnels: link your ChatGPT workspace. API keys: Restricted, only Tunnels Read and Use.
- **5:52** In CodeMCP: the tunnel ID, then the key. Access → Connections → OpenAI → Set up tunnel.
- **6:00** In ChatGPT: a custom MCP server through the tunnel. Plugins → + → Add custom MCP server. Cloudflare works too: Server URL with OAuth.
- **6:09** Mention @CodeMCP and ask the same question. OpenAI tunnel: no consent page. Stay on Ask for Approval. Next: “Decide what AI can do”. OpenAI tunnel: skip the reconnect.

## 6:19 Cloudflare: permanent or temporary

- **6:19** First, get a tunnel token from Cloudflare. Networking → Tunnels → Create Tunnel. Give it a name. Copy only the token: the part after “service install”. Don't run the command.
- **6:30** Named Tunnel: one address that stays. Needs a Cloudflare account and your own domain. First turn on OAuth. Paste the token. Set the hostname, and Who may call to OAuth.
- **6:41** In Cloudflare: route the hostname to CodeMCP.
- **6:48** Turn it on. Add it to your chat. Ask. Remove an old connector first. Works for Claude, ChatGPT and others. Next: “Decide what AI can do”.
- **6:57** Quick Tunnel: no domain needed. The token's permissions decide what AI can do. A new address every start.
- **7:05** OAuth has its own Quick address. Your grant sets what it can do.

## 7:11 Other MCP clients

- **7:11** Most clients ask for the same three things: a name, the MCP URL, a sign-in. No URL yet? Turn on OAuth and copy it, as for Claude.
- **7:20** Approve it in VS Code. Ask the same question.

## 7:26 Local LLM

- **7:26** For an app that runs a local model. Access → Connections → Local MCP → Turn on → Copy URL.
- **7:31** One token per app. Access → Authentication → Bearer tokens → Create token.
- **7:41** Shown once. Paste it into the client's key field. A JSON config wants the header: Authorization: Bearer <token>.
- **7:48** Check that it works. To edit files: Edit the token, add Write and Execute.

## 7:54 Disconnect and recover

- **7:54** Disconnect, or fix a failure. No answer? Look for an active workspace.
- **8:02** Stuck on “Reconnecting…”? Reconnect by hand. Named Tunnel: Technical details → Reconnect. OpenAI: Reconnect on its page. Temporary address: stop and start again. Cloudflare: allow UDP 7844.
- **8:13** Done? Revoke the client.
- **8:19** Then close the address: OAuth off. It stops everyone on it. OpenAI tunnel: off. Named Tunnel: off. Quick Tunnel: Stop tunnel. Local: revoke the token, Local MCP off.

## 8:29 Let AI in. Keep the keys.

- **8:29** Your chat. Your project. Your decision.
- **8:32** Let AI in. Keep the keys. Install CodeMCP from the VS Code Marketplace.
