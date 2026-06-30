/**
 * Task Groups plugin — backend server subprocess.
 *
 * Persists colored session groups (per project) as JSON and exposes a small
 * RPC API reached through the host proxy (api.rpc). Enumerates a project's
 * sessions from ~/.claude/projects/<encoded>/<sessionUUID>.jsonl, deriving a
 * readable title per session. Uses only Node.js built-in modules.
 *
 * Persistence is crash-safe: every write goes to a temp file then atomically
 * renames over the target, and all read-modify-write cycles are serialized
 * through a single in-process lock so concurrent RPCs cannot corrupt data.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { URL } from 'node:url';

// ── Types ──────────────────────────────────────────────────────────────

interface Group {
  id: string;
  name: string;
  color: string;
  createdAt: number;
  sessionIds: string[];
}

interface ProjectData {
  groups: Group[];
}

interface Store {
  projects: Record<string, ProjectData>;
}

/** A session the frontend already knows about (from api.context). */
interface KnownSession {
  id: string;
  title?: string;
}

interface SessionInfo {
  id: string;
  title: string;
  /** File mtime in ms, or 0 when only known from the frontend. */
  lastModified: number;
}

// ── Persistence ────────────────────────────────────────────────────────

const HOME = process.env.HOME || os.homedir() || '';
const DATA_DIR = path.join(HOME, '.cloudcli', 'plugins', 'task-groups');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const PROJECTS_DIR = path.join(HOME, '.claude', 'projects');

function emptyStore(): Store {
  return { projects: {} };
}

function ensureDir(): void {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readStore(): Store {
  ensureDir();
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<Store>;
    if (parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object') {
      return { projects: parsed.projects as Record<string, ProjectData> };
    }
    return emptyStore();
  } catch {
    // Missing or unreadable → start fresh. We never overwrite a *parseable*
    // file with empty data: a parse failure here only yields a blank in-memory
    // store, and writes go through writeStore which is gated by the lock.
    return emptyStore();
  }
}

/** Atomically persist the store: temp file in the same dir, then rename. */
function writeStore(store: Store): void {
  ensureDir();
  const tmp = path.join(DATA_DIR, `.data.${process.pid}.${Date.now().toString(36)}.tmp`);
  const json = JSON.stringify(store, null, 2);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, json);
    fs.fsyncSync(fd); // flush to disk before rename for durability
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, DATA_FILE); // atomic on the same filesystem
}

// ── Write lock ───────────────────────────────────────────────────────────
// Serialize every read-modify-write so concurrent RPCs cannot interleave and
// clobber each other. Each mutation waits for the previous one to finish.

let writeChain: Promise<unknown> = Promise.resolve();

function withStore<T>(fn: (store: Store) => T): Promise<T> {
  const run = writeChain.then(() => {
    const store = readStore();
    const result = fn(store);
    writeStore(store);
    return result;
  });
  // Keep the chain alive even if this mutation throws.
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function getProject(store: Store, projectId: string): ProjectData {
  let p = store.projects[projectId];
  if (!p) {
    p = { groups: [] };
    store.projects[projectId] = p;
  }
  return p;
}

function makeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// ── Session enumeration (read-only) ───────────────────────────────────────

/** Claude Code encodes a project cwd into a folder name by replacing every
 *  non-alphanumeric character with "-". This is lossy (dashes collide), so we
 *  use it only as a fast-path hint and verify via the cwd recorded inside the
 *  jsonl files. */
function encodePath(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Read the first meaningful user-prompt text from a session jsonl, to use as
 *  a human-readable title. Streams line-by-line and stops as soon as it finds
 *  one, so large transcripts are cheap. */
async function deriveTitle(file: string): Promise<string> {
  let summary = '';
  let enqueued = '';
  try {
    const stream = fs.createReadStream(file, { encoding: 'utf-8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        const text = line.trim();
        if (!text) continue;
        let obj: any;
        try {
          obj = JSON.parse(text);
        } catch {
          continue;
        }

        // A "summary" line (Claude Code's own session summary) is the best title.
        if (obj.type === 'summary' && typeof obj.summary === 'string' && obj.summary.trim()) {
          summary = obj.summary.trim();
          break;
        }

        // The first queued user prompt is a strong fallback.
        if (!enqueued && obj.type === 'queue-operation' && obj.operation === 'enqueue' && typeof obj.content === 'string') {
          enqueued = obj.content.trim();
        }

        // An actual user message with plain text content.
        if (obj.type === 'user' && obj.message && obj.message.role === 'user') {
          const extracted = extractUserText(obj.message.content);
          if (extracted) {
            enqueued = enqueued || extracted;
          }
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  } catch {
    // fall through to fallback
  }

  const chosen = summary || enqueued;
  if (!chosen) return 'Untitled session';
  return truncate(firstLine(chosen), 80);
}

function extractUserText(content: unknown): string {
  if (typeof content === 'string') return cleanPrompt(content);
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === 'object' && (part as any).type === 'text' && typeof (part as any).text === 'string') {
        const t = cleanPrompt((part as any).text);
        if (t) return t;
      }
    }
  }
  return '';
}

/** Skip tool results, hook/system-reminder injections, and command wrappers so
 *  the title reflects what the human actually typed. */
function cleanPrompt(raw: string): string {
  const t = raw.trim();
  if (!t) return '';
  if (t.startsWith('<')) return ''; // <system-reminder>, <command-...>, etc.
  if (t.startsWith('[Request interrupted')) return '';
  return t;
}

function firstLine(s: string): string {
  const nl = s.indexOf('\n');
  return (nl === -1 ? s : s.slice(0, nl)).trim();
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

/** Read the cwd recorded inside a session folder by sampling one jsonl line.
 *  Used to robustly map a folder to a project path despite the lossy encoding. */
async function folderCwd(dir: string): Promise<string | null> {
  let files: string[];
  try {
    files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return null;
  }
  for (const f of files) {
    const full = path.join(dir, f);
    try {
      const stream = fs.createReadStream(full, { encoding: 'utf-8' });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      let found: string | null = null;
      try {
        for await (const line of rl) {
          const text = line.trim();
          if (!text) continue;
          try {
            const obj = JSON.parse(text);
            if (typeof obj.cwd === 'string' && obj.cwd) {
              found = obj.cwd;
              break;
            }
          } catch {
            /* skip */
          }
        }
      } finally {
        rl.close();
        stream.destroy();
      }
      if (found) return found;
    } catch {
      /* try next file */
    }
  }
  return null;
}

/** Resolve the ~/.claude/projects folder for a given project path.
 *  Fast path: the encoded folder name. Robust path: scan folders and match the
 *  recorded cwd exactly. Returns null if no folder maps to this project. */
async function resolveProjectFolder(projectPath: string): Promise<string | null> {
  if (!projectPath) return null;

  // Fast path: encoded name, verified by its recorded cwd.
  const guess = path.join(PROJECTS_DIR, encodePath(projectPath));
  if (fs.existsSync(guess) && fs.statSync(guess).isDirectory()) {
    const cwd = await folderCwd(guess);
    if (cwd === null || cwd === projectPath) return guess;
  }

  // Robust path: scan every folder and match its recorded cwd.
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(PROJECTS_DIR, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(PROJECTS_DIR, ent.name);
    const cwd = await folderCwd(dir);
    if (cwd === projectPath) return dir;
  }
  return null;
}

/** Enumerate a project's sessions from disk, merging in any sessions the
 *  frontend supplied (so the current session is never missing). */
async function listProjectSessions(projectId: string, known: KnownSession[]): Promise<SessionInfo[]> {
  const byId = new Map<string, SessionInfo>();

  const dir = await resolveProjectFolder(projectId);
  if (dir) {
    let files: string[] = [];
    try {
      files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl'));
    } catch {
      files = [];
    }
    for (const f of files) {
      const id = f.replace(/\.jsonl$/, '');
      const full = path.join(dir, f);
      let mtime = 0;
      try {
        mtime = fs.statSync(full).mtimeMs;
      } catch {
        /* ignore */
      }
      const title = await deriveTitle(full);
      byId.set(id, { id, title, lastModified: mtime });
    }
  }

  // Merge frontend-supplied sessions (fallback when disk mapping is unreliable).
  for (const k of known) {
    if (!k || typeof k.id !== 'string' || !k.id) continue;
    const existing = byId.get(k.id);
    if (existing) {
      if ((!existing.title || existing.title === 'Untitled session') && k.title) {
        existing.title = truncate(firstLine(k.title), 80);
      }
    } else {
      byId.set(k.id, {
        id: k.id,
        title: k.title ? truncate(firstLine(k.title), 80) : 'Untitled session',
        lastModified: 0,
      });
    }
  }

  return [...byId.values()].sort((a, b) => b.lastModified - a.lastModified);
}

function assignedSessionIds(project: ProjectData): Set<string> {
  const s = new Set<string>();
  for (const g of project.groups) for (const id of g.sessionIds) s.add(id);
  return s;
}

// ── Request helpers ────────────────────────────────────────────────────

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 5_000_000) req.destroy();
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function knownSessionsOf(body: Record<string, unknown>): KnownSession[] {
  const raw = body.knownSessions;
  if (!Array.isArray(raw)) return [];
  const out: KnownSession[] = [];
  for (const item of raw) {
    if (item && typeof item === 'object' && typeof (item as any).id === 'string') {
      out.push({ id: (item as any).id, title: str((item as any).title) || undefined });
    }
  }
  return out;
}

const VALID_HEX = /^#[0-9a-fA-F]{3,8}$/;

// ── RPC routing ──────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  try {
    const method = req.method || 'GET';
    const { pathname } = new URL(req.url || '/', 'http://localhost');
    const route = pathname.replace(/\/+$/, '') || '/';

    if (method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const body = await readBody(req);
    const projectId = str(body.projectId);

    switch (route) {
      case '/listGroups': {
        if (!projectId) return sendJson(res, 400, { error: 'projectId is required' });
        const groups = await withStore((s) => getProject(s, projectId).groups);
        return sendJson(res, 200, { groups });
      }

      case '/createGroup': {
        if (!projectId) return sendJson(res, 400, { error: 'projectId is required' });
        const name = str(body.name).trim();
        const color = str(body.color).trim();
        if (!name) return sendJson(res, 400, { error: 'name is required' });
        if (!VALID_HEX.test(color)) return sendJson(res, 400, { error: 'color must be a hex string' });
        const group = await withStore((s) => {
          const p = getProject(s, projectId);
          const g: Group = { id: makeId(), name, color, createdAt: Date.now(), sessionIds: [] };
          p.groups.push(g);
          return g;
        });
        return sendJson(res, 201, { group });
      }

      case '/updateGroup': {
        if (!projectId) return sendJson(res, 400, { error: 'projectId is required' });
        const groupId = str(body.groupId);
        const changes = (body.changes && typeof body.changes === 'object' ? body.changes : {}) as Record<string, unknown>;
        if (!groupId) return sendJson(res, 400, { error: 'groupId is required' });
        const result = await withStore((s) => {
          const p = getProject(s, projectId);
          const g = p.groups.find((x) => x.id === groupId);
          if (!g) return { notFound: true as const };
          const nextName = str(changes.name).trim();
          if (typeof changes.name === 'string' && nextName) g.name = nextName;
          if (typeof changes.color === 'string' && VALID_HEX.test(changes.color)) g.color = changes.color;
          return { group: g };
        });
        if ('notFound' in result) return sendJson(res, 404, { error: 'Group not found' });
        return sendJson(res, 200, result);
      }

      case '/deleteGroup': {
        if (!projectId) return sendJson(res, 400, { error: 'projectId is required' });
        const groupId = str(body.groupId);
        if (!groupId) return sendJson(res, 400, { error: 'groupId is required' });
        const ok = await withStore((s) => {
          const p = getProject(s, projectId);
          const before = p.groups.length;
          // Deleting a group simply removes it; its sessions become ungrouped
          // (they are no longer referenced by any group).
          p.groups = p.groups.filter((g) => g.id !== groupId);
          return p.groups.length !== before;
        });
        if (!ok) return sendJson(res, 404, { error: 'Group not found' });
        return sendJson(res, 200, { ok: true });
      }

      case '/assignSession': {
        if (!projectId) return sendJson(res, 400, { error: 'projectId is required' });
        const groupId = str(body.groupId);
        const sessionId = str(body.sessionId);
        if (!groupId) return sendJson(res, 400, { error: 'groupId is required' });
        if (!sessionId) return sendJson(res, 400, { error: 'sessionId is required' });
        const result = await withStore((s) => {
          const p = getProject(s, projectId);
          const target = p.groups.find((g) => g.id === groupId);
          if (!target) return { notFound: true as const };
          // A session belongs to at most one group: remove from all, then add.
          for (const g of p.groups) g.sessionIds = g.sessionIds.filter((id) => id !== sessionId);
          target.sessionIds.push(sessionId);
          return { group: target };
        });
        if ('notFound' in result) return sendJson(res, 404, { error: 'Group not found' });
        return sendJson(res, 200, result);
      }

      case '/unassignSession': {
        if (!projectId) return sendJson(res, 400, { error: 'projectId is required' });
        const sessionId = str(body.sessionId);
        if (!sessionId) return sendJson(res, 400, { error: 'sessionId is required' });
        await withStore((s) => {
          const p = getProject(s, projectId);
          for (const g of p.groups) g.sessionIds = g.sessionIds.filter((id) => id !== sessionId);
        });
        return sendJson(res, 200, { ok: true });
      }

      case '/listProjectSessions': {
        if (!projectId) return sendJson(res, 400, { error: 'projectId is required' });
        const sessions = await listProjectSessions(projectId, knownSessionsOf(body));
        return sendJson(res, 200, { sessions });
      }

      case '/getUngroupedSessions': {
        if (!projectId) return sendJson(res, 400, { error: 'projectId is required' });
        const sessions = await listProjectSessions(projectId, knownSessionsOf(body));
        const assigned = await withStore((s) => assignedSessionIds(getProject(s, projectId)));
        return sendJson(res, 200, { sessions: sessions.filter((s) => !assigned.has(s.id)) });
      }

      default:
        return sendJson(res, 404, { error: `Unknown endpoint: ${route}` });
    }
  } catch (err) {
    sendJson(res, 400, { error: (err as Error).message });
  }
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr !== 'string') {
    // Signal readiness to the host — this JSON line is required.
    console.log(JSON.stringify({ ready: true, port: addr.port }));
  }
});
