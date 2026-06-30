# Task Groups

A CloudCLI UI plugin that brings **Cowork-style colored grouping of sessions**
to a project. Organize the sessions inside the active project into named,
color-coded groups — a lightweight way to label and locate your work.

> Slot: `tab` · Built on the [CloudCLI plugin starter](https://github.com/cloudcli-ai/cloudcli-plugin-starter).

## What it does

- **Per-project groups.** Everything is scoped to the active project
  (`api.context.project`). Each project keeps its own set of groups.
- **Tree view.** Collapsible groups with their sessions nested underneath, a
  colored dot per group, and a session-count badge.
- **Group management.** `+ New Group`, plus a per-group menu to **rename**,
  **recolor**, and **delete** (deleting a group returns its sessions to
  *Ungrouped*).
- **Assignment.**
  - **Add current session** — one click, always available because the active
    session is known from `api.context.session`.
  - **Dropdown assign** — pick any ungrouped session enumerated from
    `~/.claude/projects`.
  - A session belongs to at most one group; assigning moves it.
- **Ungrouped section** at the bottom lists everything not yet in a group.
- **Theme-aware.** Respects the host dark/light theme. Light mode uses an
  off-white card surface.

### Brand palette

Teal `#0F766E` · Coral `#F97066` · Ink `#0F172A` · Amber `#F59E0B` · Slate `#64748B`.

## Navigation limitation (important)

Plugins **cannot navigate the host**. The plugin API exposes only `context`,
`onContextChange`, and `rpc` — there is no way to switch the active chat. So
**grouping a session here labels and locates it; it does not open or switch the
chat.** The UI states this inline. Stable session UUIDs (from the
`~/.claude/projects/*.jsonl` filenames) are used everywhere, never display
titles, so groupings stay correct even if a session is renamed.

## How it works

**Frontend** (`src/index.ts`) — vanilla TypeScript + DOM (no bundler), matching
the starter convention. Renders the tree, reacts to `api.onContextChange`, and
talks to the backend through `api.rpc`.

**Backend** (`src/server.ts`) — a Node.js `http` subprocess using only built-in
modules. It:

- Persists to `${HOME}/.cloudcli/plugins/task-groups/data.json` with the shape
  `{ projects: { <projectPath>: { groups: [{ id, name, color, createdAt, sessionIds[] }] } } }`.
- **Writes atomically** (temp file → `fsync` → `rename`) and **serializes** all
  read-modify-write cycles through an in-process lock, so concurrent RPCs never
  corrupt the file.
- **Enumerates sessions** from `~/.claude/projects`. The folder name is the
  project path with non-alphanumerics replaced by `-` (lossy), so the mapping is
  verified — and fallen back to — by reading the `cwd` recorded inside each
  `*.jsonl`. The frontend also supplies the current session, so it is never
  missing. A readable title is derived from each session's summary or first user
  prompt.

### RPC endpoints (all `POST`)

| Endpoint | Body | Returns |
| --- | --- | --- |
| `/listGroups` | `{ projectId }` | `{ groups }` |
| `/createGroup` | `{ projectId, name, color }` | `{ group }` |
| `/updateGroup` | `{ projectId, groupId, changes }` | `{ group }` |
| `/deleteGroup` | `{ projectId, groupId }` | `{ ok }` |
| `/assignSession` | `{ projectId, groupId, sessionId }` | `{ group }` |
| `/unassignSession` | `{ projectId, sessionId }` | `{ ok }` |
| `/listProjectSessions` | `{ projectId, knownSessions? }` | `{ sessions }` |
| `/getUngroupedSessions` | `{ projectId, knownSessions? }` | `{ sessions }` |

`projectId` is the project's filesystem path (`api.context.project.path`).

## Develop

```bash
npm install
npm run build      # tsc → dist/index.js + dist/server.js
npm run dev        # tsc --watch
```

## License

MIT — see [LICENSE](./LICENSE).
