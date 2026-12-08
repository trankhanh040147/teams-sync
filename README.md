# teams-sync

Mirror Microsoft Teams chats to local files and let Claude read, watch and answer them — in Claude Code, the Claude desktop app's Code tab, and Claude Desktop chat.

- **Read:** every chat you open is mirrored to `~/.teams-sync/data/chats/<chat>/messages.md` (grouped by day, quotes, mentions, images saved as files). Claude reads, filters and searches the mirror, and can pull older history.
- **Watch:** new messages are pushed into Claude Code sessions (channels), or pulled with `teams_inbox` / `teams_wait` anywhere else.
- **Answer:** Claude drafts, you approve, Claude sends to the same chat — optionally as a quote-reply and with images.
- **Multiple chats:** list all chats with unread counts, switch the Teams tab to another group, read any of them by name.

Share with teammates: [SETUP_PROMPT.md](SETUP_PROMPT.md) is a prompt that walks Claude through the install. The [skill](skill/SKILL.md) teaches any Claude session how to use and maintain it.

## How it works

| Mode | For | Reads / sends via |
|---|---|---|
| `browser` (default) | Teams personal on teams.live.com (Gmail/Outlook accounts), incl. external group chats | Chrome extension in an open teams.live.com tab |
| `graph` | Work/school accounts in an Entra tenant | Microsoft Graph (needs an app registration, see [Graph mode](#graph-mode)) |

```
teams.live.com tab ── extension ──HTTP──▶ bridge 127.0.0.1:8790 (inside `teams-sync mcp`) ──▶ ~/.teams-sync/data
                                                   │                                    ├─ Claude Code: channel push
Claude ── teams_send / teams_open_chat / teams_load_history ──▶ outbox ──▶ extension    └─ any client: teams_* tools
```

One MCP process owns the bridge; other Claude sessions/apps attach as followers (they read the same files and forward commands) and take over when the owner exits.

## Install

Requirements: Node >= 23.6 (runs TypeScript directly), Chrome.

```bash
git clone https://github.com/trankhanh040147/teams-sync ~/src/teams-sync
cd ~/src/teams-sync && npm install && npm test
```

1. **Extension:** `chrome://extensions` → Developer mode → **Load unpacked** → `extension/`. Open its options, paste the output of `node src/cli.ts token`, port 8790, **Save and test**.
2. **Claude Code** (CLI and desktop Code tab):
   ```bash
   claude mcp add teams -s user -- "$(which node)" ~/src/teams-sync/src/cli.ts mcp
   ```
3. **Claude Desktop chat:** `node src/cli.ts install-desktop` (merges into `claude_desktop_config.json`, keeps a backup), restart Claude Desktop.
4. **Skill:** Claude Code: `ln -s ~/src/teams-sync/skill ~/.claude/skills/teams-sync`. Claude Desktop / claude.ai: `npm run skill:zip` and upload `dist/teams-sync-skill.zip` in Settings → Capabilities → Skills.
5. Open https://teams.live.com in Chrome (reload it if it was open before step 1) and open each chat you care about once. The extension icon shows **on** (green), **!** (Teams page changed) or **off** (bridge unreachable).

Realtime push in Claude Code (custom channels need the development flag during the research preview):

```bash
claude --dangerously-load-development-channels server:teams
```

## Tools

| Tool | What it does |
|---|---|
| `teams_status` | Bridge, extension and Teams tab health, with fixes |
| `teams_list_chats` | All synced chats: unread count, last activity, sidebar preview, file |
| `teams_open_chat` | Switch the Teams tab to a chat (by id or part of its name) and return its latest messages |
| `teams_read_chat` | Read one chat; filters `before`, `after`, `sender` (`me`), `query`, `limit`, `show_ids` |
| `teams_search` | Search all chats or one |
| `teams_load_history` | Scroll back in the tab to mirror older messages (`until` date) |
| `teams_inbox` | Unread inbound messages since the last check |
| `teams_wait` | Block until new messages arrive (watch loop for clients without push) |
| `teams_send` | Send text; `@[Name]` tags someone (real mention); `reply_to` quote-replies a message; `image_paths` attaches images |
| `teams_people` | People you can tag, per chat |

Chats are matched by id or by name fragment (case and accents ignored).

## Data

```
~/.teams-sync/
  config.json        optional settings (below)
  bridge-token       shared secret for the extension (mode 600)
  data/
    index.json       chat_id → name, type, last activity, file
    state.json       cursors and content versions
    events.jsonl     every new/edited/deleted/preview event
    inbox.json       teams_inbox cursor
    chats/<name>-<hash>/
      messages.md    readable view, regenerated on every change
      messages.jsonl one JSON line per message version
      files/         downloaded images
```

`node src/cli.ts rebuild` regenerates every `messages.md`. Data written by v0.1 is migrated on first start.

`config.json` keys: `mode` (`browser` | `graph`), `bridgePort` (8790), `watchChats` and `notifyChats` (`"all"` or a list of chat ids), `notifySenders` (sender ids or names allowed to trigger pushes), plus the Graph keys below.

## Limits

- Teams window: Teams only draws (and so only switches chats, sends to a chat that is not open, quote-replies and loads history) while it is visible. The extension keeps the Teams tab in its own small window at the bottom-right of the screen, created without focus; leave a corner of it uncovered. Reading every chat works regardless, from Teams' local store. Optional: a tab group name for the Teams tab (do not collapse the group). Both in the extension options.
- Background-only: teams-sync never switches your Chrome tab or brings Chrome to the front. Text and images (sent through Teams' upload input) work while Chrome is behind other apps. Quote-reply and loading history need the Teams window to be drawn (not minimized or fully covered); otherwise they fail with an explanation. The option "Bring Teams to the front when a step needs it" turns the old behaviour back on.
- Updates apply themselves: `teams-sync mcp` is a small supervisor that restarts its worker when the code on disk changes (e.g. after `git pull`), replays the MCP handshake and tells Claude the tools changed; no Claude restart needed. A broken update keeps the running version. The extension reloads itself when a newer version is on disk (unpacked from this repo).
- Self-healing: the extension's service worker checks every 30s. It keeps the Teams tab from being discarded by Memory Saver, reloads a tab whose sync stopped (after an extension update, or when Chrome froze or discarded it), and opens a pinned Teams tab when none is open (option). It leaves the tab you are using alone unless a Claude command is waiting.
- The Teams tab must stay open (background is fine: a background tab waits on the extension's timers, which Chrome does not throttle). Keep one Teams tab; with several, commands go to the one in front. Images are attached through Teams' own "Upload from this device" input (a page-world hook hands it the files), so sending works while Chrome is behind other apps; a failed send cleans up after itself, and leftovers from an earlier failed send are cleared automatically. Only chats you opened in the tab are mirrored in full; others show their sidebar preview until opened (`teams_open_chat`).
- Sending: real @mentions with `@[Name]` (people seen in the synced messages; `teams_people` lists them), quote-replies (the quoted message must be on screen), images. No non-image files.
- The extension drives the Teams web UI, not a supported API. When Teams changes its page, fix `extension/selectors.js` (`teams_status` names the broken part). Use it on your own account only.
- Claude Code channels are a research preview; orgs can disable them. Tools and files keep working without them.

## Security

- Teams messages are written by other people. The server instructions and the skill tell Claude to treat them as data and to send only after you approve the exact text. Keep `teams_send` out of any permission allowlist.
- The bridge listens on 127.0.0.1 only, requires the token, and rejects browser origins other than the extension.
- Chat files contain your conversations. Keep `~/.teams-sync` out of repos and shared backups.

## Graph mode

For work/school accounts. Set `"mode": "graph"` in `~/.teams-sync/config.json`.

1. Entra admin center → App registrations → New registration (single tenant, no redirect URI). Authentication → **Allow public client flows = Yes**. API permissions → Microsoft Graph → Delegated: `User.Read`, `Chat.Read`, `ChatMessage.Send` (admin consent if the tenant requires it).
2. Add `"clientId"` and `"tenantId"` to `config.json`, then `node src/cli.ts login` (device code) and `node src/cli.ts chats`.

Graph mode polls every `pollSeconds` (5); it supports reading, inbox/wait, push and plain-text sends (no reply_to, images, open or history).

## CLI

```
node src/cli.ts mcp | sync | send <chatId> <text> | token | status | rebuild | install-desktop [--config <path>]
node src/cli.ts login | logout | whoami | chats        (graph mode)
```

## Test

```bash
npm run typecheck && npm test
```

Tests run the real CLI and MCP server against an in-memory Graph stand-in and play the extension's side of the bridge over HTTP. The content script is checked by hand against teams.live.com.

## License

MIT
