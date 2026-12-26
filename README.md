# Agents Live

One local page that shows, live, every coding agent running on your machine: **Claude Code**, **ChatGPT (Codex)**
and **Google Antigravity**, with the quota left on each.

No account, no dependency, no build step: Node.js reads the logs these tools already write.

> *En français : une page locale qui montre en direct tes sessions Claude Code, ChatGPT (Codex) et Antigravity, avec
> le quota restant de chacun. L'interface est en français.*

![The page with one ChatGPT, one Claude and one Antigravity session (demo data)](docs/screenshot.jpg)

## What you see

| | Claude Code | ChatGPT (Codex) | Antigravity |
|---|---|---|---|
| Live sessions, state, last action | yes | yes | yes |
| Request, plan, tools, activity feed | yes | yes | with [Agent Lens](https://github.com/MMRStorm/agent-lens) |
| Subagents | yes | yes | with Agent Lens |
| Quota left (5 h, week) | yes, see below | yes | yes |

The **Graphe** tab draws who runs what: one tree per conversation, grouped by project, with the conversation linked to the
subagents and Antigravity delegations it started. Running links are animated.

A delegation is a folder `<temp>/agy-delegate/<id>/` with a `job.json`. Set `"launchedBy": "claude:<session id>"` in it
to link it for sure (Claude Code gives its commands `CLAUDE_CODE_SESSION_ID`). Without it, the page picks the first
conversation that named the id.

"ChatGPT" means Codex on this machine (CLI, IDE extension, desktop app). Conversations on chatgpt.com, claude.ai or
in the cloud leave no local log, so they cannot appear. The interface is in French.

## Install

Requires [Node.js](https://nodejs.org) 20 or later.

```bash
git clone https://github.com/MMRStorm/agents-live.git
node agents-live/scripts/server.mjs
```

The page opens on `http://127.0.0.1:4350` (`--port 5000` to change it, `--no-open` to keep the browser closed, `--background` to free the terminal). On
Windows you can double-click `agents-live.cmd`.

**As a Claude Code skill**, clone it into your skills folder, then ask Claude to "show me the agents":

```bash
git clone https://github.com/MMRStorm/agents-live.git ~/.claude/skills/agents-live
```

## Where the quotas come from

- **ChatGPT**: Codex stores its limits with each answer; the newest one is shown.
- **Antigravity**: `agy usage --json`, so the `agy` CLI must be installed and signed in.
- **Claude**: Claude Code only gives its limits to a
  [status line](https://code.claude.com/docs/en/statusline). Add this to `~/.claude/settings.json`
  (Pro, Max or Ultra plan, Claude Code in a terminal), with the full path of your clone:

  ```json
  { "statusLine": { "type": "command", "command": "node /full/path/agents-live/scripts/claude-quota.mjs" } }
  ```

  In the desktop app, which gives Claude a tool for reading the limits, the skill records them each time you ask
  Claude to show the agents.

A reading older than 10 minutes shows its age, and an expired window is marked as reset instead of showing an old number.

## Privacy

- Everything stays on your machine. The server listens on `127.0.0.1` only, refuses other hosts and origins, and never
  modifies the logs. No telemetry.
- It never opens the credential files of Claude, Codex or Antigravity.
- The page shows your prompts, file names and commands: think before sharing a screenshot.

## Limits

- The log formats are not public APIs: an update of one of these tools can break its column. Please open an issue.
- Codex does not log whether it is still running or waiting for an approval. A turn without any write for 15 minutes is
  no longer shown as running.
- Sessions of the last 7 days are listed.

## Tests

```bash
node --test
```

## License

[MIT](LICENSE). Independent project, not affiliated with Anthropic, OpenAI or Google.
