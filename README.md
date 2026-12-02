# teams-sync

Mirror Microsoft Teams chats to local Markdown files, push new inbound messages into a Claude Code session, and let Claude reply to the same chat after you approve the text.

Share with teammates: see [SETUP_PROMPT.md](SETUP_PROMPT.md) for a prompt that walks Claude Code through the install.

Two modes:

| Mode | For | How it reads/sends |
| --- | --- | --- |
| `browser` (default) | Teams personal / teams.live.com (Gmail, Outlook.com accounts), external chats you were invited to | Chrome extension reads the Teams tab and clicks Send |
| `graph` | Work/school accounts in an Entra tenant | Microsoft Graph API (needs an app registration) |

## Browser mode

```
Teams tab (teams.live.com) ──content script──▶ extension service worker ──HTTP──▶ teams-sync bridge 127.0.0.1:8790
                                                                                     │ files + channel push ▼
Claude ── teams_send(chat_id, text) [permission prompt] ──▶ outbox ──▶ extension types + clicks Send ──▶ confirms
```

### Setup

1. `npm install`
2. Load the extension: Chrome → `chrome://extensions` → Developer mode → **Load unpacked** → pick `teams-sync/extension`.
3. Print the bridge token and paste it in the extension options (Details → Extension options):

   ```bash
   node src/cli.ts token
   ```

4. Register the MCP server (see "Claude Code" below) or run the bridge alone with `node src/cli.ts sync`.
5. Keep one teams.live.com tab open. Open each chat you care about once so it gets mirrored.

Options page → **Save and test** should say "Connected" while the bridge runs.

### What gets synced

- **The open chat:** every message rendered on screen (sender, time, text, message id). Scroll up to mirror older history; re-reads are de-duplicated, edits are detected by text change.
- **Other chats:** only the sidebar preview. A changed preview is pushed to Claude as `kind="preview"`; open that chat to mirror its messages.
- **Sending:** the extension switches to the chat via the sidebar, pastes the text, clicks Send, and reports success only after the message shows up as yours. It refuses to overwrite an unsent draft.

### Limits

- The Teams tab must stay open (a background tab is fine).
- Selectors live in `extension/selectors.js` (checked on 2026-12-02). When Teams changes its DOM, sync stops; fix that file and reload the extension.
- Automating the Teams web UI is outside Microsoft's supported APIs. Use it on your own account only.
- Attachments and images are not mirrored, only their text.

## Graph mode

Set `"mode": "graph"` in `~/.teams-sync/config.json`.

### 1. Register an Entra app (one time)

1. Entra admin center → App registrations → New registration. Name `teams-sync`, single tenant, no redirect URI.
2. Authentication → Advanced settings → **Allow public client flows = Yes** (device code login).
3. API permissions → Microsoft Graph → Delegated: `User.Read`, `Chat.Read`, `ChatMessage.Send`.
   If the tenant blocks user consent, ask an admin to click "Grant admin consent".
4. Copy the Application (client) ID and Directory (tenant) ID.

### 2. Configure and sign in

`~/.teams-sync/config.json`:

```json
{
  "clientId": "<application-client-id>",
  "tenantId": "<directory-tenant-id>",
  "pollSeconds": 5,
  "backfill": 30,
  "watchChats": "all",
  "notifyChats": "all",
  "notifySenders": []
}
```

| Key | Meaning |
| --- | --- |
| `watchChats` | `"all"` or a list of chat ids to mirror |
| `notifyChats` | `"all"` or a list of chat ids whose new inbound messages are pushed into Claude |
| `notifySenders` | Optional allowlist (Entra user id or display name). Empty = anyone in `notifyChats` |
| `dataDir` | Where files go. Default `~/.teams-sync/data`. Keep it outside git repos |

```bash
npm install
node src/cli.ts login
node src/cli.ts whoami
node src/cli.ts chats
```

The token cache lives in `~/.teams-sync/msal-cache.json` (mode 600).

### 3. Use it

**Files only (no Claude):**

```bash
node src/cli.ts sync
```

Layout:

```
data/
  index.json                    chat_id → name, type, last activity, file
  events.jsonl                  every new/edited/deleted message event
  state.json                    cursors (do not edit)
  chats/alice-nguyen-1a2b3c/
    messages.md                 readable log, one entry per message: sender · time · msg:<id>
    messages.jsonl              raw Graph payloads
```

## Claude Code

Both modes: add to `.mcp.json` (or `~/.claude.json` with an absolute path):

```json
{
  "mcpServers": {
    "teams": { "command": "node", "args": ["/ABSOLUTE/PATH/TO/teams-sync/src/cli.ts", "mcp"] }
  }
}
```

Start Claude Code with the channel enabled (custom channels need the development flag during the research preview):

```bash
claude --dangerously-load-development-channels server:teams
```

New messages arrive as `<channel source="teams" chat_id=... chat_name=... sender=... file=...>`. Claude drafts a reply, you approve, and Claude calls `teams_send` with that `chat_id`. Without the flag the tools still work; only the push is dropped.

Tools: `teams_list_chats`, `teams_read_chat`, `teams_send`, `teams_sync_now`.

If `teams-sync sync` is already running, the MCP server becomes a follower: it tails `events.jsonl` for pushes and leaves syncing to the daemon (one writer per data dir via `sync.lock`). In browser mode the follower sends through the daemon's bridge.

## Security notes

- Teams text is written by other people. The server instructions tell Claude to treat it as data and to send only after you approve the exact text. Keep `teams_send` on "ask" in your permission settings; do not add it to an allow list.
- Use `notifyChats` / `notifySenders` to limit what reaches the session.
- Files contain company chat content. Keep `dataDir` out of repos and backups you do not control.

## Known limits (graph mode)

- Poll-based (default 5s). A change is detected via the chat's `lastMessagePreview`, so an edit to an older message shows up at the next new message in that chat.
- Only the 50 most recently active chats are checked each poll.
- Sending is plain text (newlines kept). No attachments, mentions or threaded quotes.
- Graph throttling: 429/503 are retried with `Retry-After`; other errors back off up to 5 minutes; 401/403 stop the loop.

## Test

```bash
npm run typecheck
npm test
```

Tests run the real CLI and MCP server against an in-memory Graph stand-in (`test/fake-graph.ts`) and play the extension's side of the bridge over HTTP (`test/bridge.test.ts`). The content script itself is checked by hand against teams.live.com; there is no automated browser test.
