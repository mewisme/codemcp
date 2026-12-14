# Telegram

<p align="center"><strong>Language:</strong> English · <a href="../vi/integrations/telegram.md">Tiếng Việt</a></p>

Telegram is a **private, one-to-one chat** with your own bot. It tells you what CodeMCP is doing and lets you read a few safe facts while you are away from the editor. It is managed entirely from **VS Code → CodeMCP Control Center → Integrations → Telegram**. It is off by default.

Telegram is not an MCP transport. It does not run tools, it cannot change any setting, and it has no public endpoint: the gateway only makes outbound HTTPS calls to the Telegram Bot API (long polling).

## What it is and is not

| It is | It is not |
| --- | --- |
| A private chat between one Telegram account and your bot | A group, channel, supergroup, business chat or inline bot (these are ignored without a reply) |
| Notifications built from real gateway events | A CI or release hook (CodeMCP has no such event source) |
| Read-only monitoring: `/status`, `/workspace`, `/agents`, `/operations` | A remote shell, a way to approve tool calls, or a place to change settings |
| Paired by you, in VS Code, with one code | Paired by scanning a QR code alone |

Telegram bot chats are **not end-to-end encrypted**: Telegram's servers can read what the bot sends. CodeMCP sends short metadata summaries only (a tool name, a state, a count). It never sends file contents, command output, logs, paths, approval details, trace payloads or the pairing code.

## Set up the bot

1. In Telegram open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the prompts. Copy the token it gives you.
2. In VS Code open **CodeMCP → Integrations → Telegram → Overview** and choose **Configure token**. Paste the token. It is stored in VS Code's SecretStorage and held in memory by the gateway. It is never written to a setting, database, log or the trace.
3. Switch **Enable** on. The status goes `Starting` and then `Connected as @yourbot` once Telegram confirmed the token. A saved token alone never shows as connected.

If the bot already has a webhook (set by another tool) the page shows a conflict. Use **Remove webhook** only if you want CodeMCP to take the bot over; CodeMCP never removes a webhook by itself.

## Pair an account

Pairing uses **one code**. There is no second PIN.

1. Open **Pairing** and choose **Generate code**. The page shows a QR code, the code, **Copy Code**, **Copy Link** and **Open Telegram**. The code is valid for five minutes and works once.
2. On the phone or desktop Telegram, open the link (or scan the QR code) and press **Start**. Or send `/start <code>` or `/code <code>` to the bot. Scanning alone sends nothing: Telegram requires you to press Start.
3. The request appears in VS Code as a **pending** request with the Telegram name, `@username`, numeric user id and private chat id, and a review page opens. Nothing is paired yet.
4. Press **Approve** or **Deny** in VS Code.
   * **Approve** pairs that account, consumes the code for everyone and invalidates every other waiting request. The first account gets the `viewer` role.
   * **Deny** rejects only that Telegram user for that code. It is not a ban: other people may still use the code, and after you generate a new code the same person may ask again.
5. Closing the review page, letting the code expire, or having no VS Code window never approves anything. The request stays pending until it expires, and you can reopen it from the Pairing page.

What Telegram does not tell CodeMCP: the device model, operating system, IP address or which of the person's devices sent the message. The review page says **Not available from Telegram** rather than guessing. The same Telegram account on a phone and a desktop is one identity.

## Accounts, roles and permissions

**Accounts** lists paired accounts. You can change the role, switch an account off and on, or **Revoke** it. Disabling or revoking applies to the very next message and to anything already queued.

| Role | Highest it can reach |
| --- | --- |
| `viewer` | help, status, workspace, agents, operations |
| `operator` | plus the opt-in approvals list and stop |
| `owner` | plus anything added later |

A command runs only if **all** of these hold: Telegram is enabled and the bot is verified, the chat is private and the sender is the chat's user, the account is paired and enabled for this bot, the feature is switched on globally, the role allows it, and the account's own permission allows it. Nothing outside the list can be enabled: **Features** shows unsupported items (`/logs`, `/execute`, starting agents, approving from Telegram) as unavailable with the reason.

| Command | What it shows | Default |
| --- | --- | --- |
| `/help` | The commands you may use | on |
| `/status` | Gateway version, whether a workspace is active, window count, waiting approvals | on |
| `/workspace` | Short, path-free workspace name and activation number | on |
| `/agents`, `/tasks` | Managed agent ids and states | on |
| `/operations` | Counts and one-line rows of running work | on |
| `/approvals` | Which tool is waiting for approval in VS Code (it cannot be decided from Telegram) | off, operator |
| `/stop` | Lists stoppable operations behind single-use buttons; tapping stops that one | off, operator, needs confirmation |

Telegram commands never edit settings, roles, permissions, notifications or the token. `/settings` only explains that these live in VS Code.

## Notifications

**Notifications** chooses, per account, which events are sent, how much detail (minimal, standard, detailed), whether they are immediate, batched or muted, and optional quiet hours. Quiet hours are shown in your local time; the gateway stores them in UTC. Security notices can be set to ignore quiet hours.

Events come from the gateway's own state: an approval is waiting, a tool call failed, the active workspace changed, an editor window connected or the last one left, a managed agent changed state, and security notices (a new pairing request, a token the bot rejected). Other sources are listed as unavailable.

Delivery status is honest: **queued**, **accepted by Telegram** (the API accepted it), **failed** (for example the user blocked the bot), or **unknown** (the request timed out; it is never re-sent automatically). CodeMCP cannot know that a person read a message.

## Activity

**Activity** lists pairing requests, approvals and denials, revocations, command outcomes and delivery failures. Entries hold no chat text, tokens or codes.

## Rotating or removing the token

* **Replace the token** with a different bot: CodeMCP isolates accounts by bot id. Earlier pairings are not copied to the new bot, and open pairing codes are invalidated.
* **Remove token** stops polling at once and forgets the token. Paired accounts are kept, and need a token again to work.
* **Disable** stops polling and cancels the open code. Nothing is deleted.
* If Telegram rejects the token (revoked in BotFather) the status shows **Auth failed**, polling stops, and you can paste a new token.

## Troubleshooting

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Status stays `Needs token` after a restart | The token lives in SecretStorage and is sent again when VS Code links to the gateway | Reload the window; if it persists, set the token again |
| `Conflict: webhook active` | Another tool set a webhook on this bot | Use **Remove webhook**, or use a different bot |
| `Conflict` without a webhook | Another program is polling the same bot | Stop it; only one poller per bot is possible |
| QR scanned but nothing arrives | Telegram needs you to press **Start** | Press Start, or send `/start <code>` |
| "Pairing code is not valid" | Expired, already used or regenerated | Generate a new code |
| No notifications | Muted, quiet hours, event not subscribed, or the user blocked the bot | Check **Notifications** and **Activity** |

## Privacy and security summary

* Private chats only; group, channel, business and inline traffic never reaches a command.
* The bot token stays in SecretStorage and gateway memory. The database holds a hash of the code, never the code.
* Pairing needs your local approval in VS Code every time.
* Telegram administration is a window-only gateway method. It is not an MCP tool, resource or prompt, and `eval` cannot call it.
* Telegram is an external service: do not enable more than you are comfortable sending there.

See also [Security](../concepts/security.md) and [Storage](../reference/storage.md).
