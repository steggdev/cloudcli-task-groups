/**
 * Task Groups plugin — module entry point.
 *
 * Cowork-style colored grouping of sessions within the ACTIVE project. The host
 * calls mount(container, api) when the tab opens and unmount(container) on
 * teardown. All persistence goes through api.rpc; the UI is scoped to the
 * current project (api.context.project) and re-renders on context change.
 *
 * Host limitation: plugins cannot navigate the host. Selecting a session here
 * labels/locates it — it does NOT switch the active chat. The UI says so.
 */

import type { PluginAPI, PluginContext } from './types.js';

// ── Types ──────────────────────────────────────────────────────────────

interface Group {
  id: string;
  name: string;
  color: string;
  createdAt: number;
  sessionIds: string[];
}

interface SessionInfo {
  id: string;
  title: string;
  lastModified: number;
}

interface ThemeColors {
  bg: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  danger: string;
}

// Brand group palette.
const PALETTE: { name: string; value: string }[] = [
  { name: 'Teal', value: '#0F766E' },
  { name: 'Coral', value: '#F97066' },
  { name: 'Ink', value: '#0F172A' },
  { name: 'Amber', value: '#F59E0B' },
  { name: 'Slate', value: '#64748B' },
];

const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

function themeColors(dark: boolean): ThemeColors {
  return dark
    ? {
        bg: '#0e0e1a',
        surface: '#16162a',
        surfaceAlt: '#1d1d36',
        border: '#262640',
        text: '#e2e0f0',
        muted: '#8b88ad',
        accent: '#0F766E',
        danger: '#F97066',
      }
    : {
        // Card bg off-white per brand spec.
        bg: '#FDFBF7',
        surface: '#ffffff',
        surfaceAlt: '#f6f3ec',
        border: '#e7e2d6',
        text: '#0F172A',
        muted: '#6b7280',
        accent: '#0F766E',
        danger: '#F97066',
      };
}

// ── Mount ────────────────────────────────────────────────────────────────

export function mount(container: HTMLElement, api: PluginAPI): void {
  // Persistent UI state (kept across re-renders).
  const expanded = new Set<string>();
  let menuOpenFor: string | null = null;
  let renamingFor: string | null = null;
  let newGroupOpen = false;
  let newGroupColor = PALETTE[0].value;

  // Data state.
  let groups: Group[] = [];
  let sessions: SessionInfo[] = []; // full project session list (with titles)
  let loaded = false;
  let errorMsg = '';

  const root = document.createElement('div');
  Object.assign(root.style, {
    height: '100%',
    overflowY: 'auto',
    boxSizing: 'border-box',
    padding: '16px',
    fontFamily: FONT,
  });
  container.appendChild(root);

  function project(): { name: string; path: string } | null {
    return api.context.project;
  }
  function projectId(): string {
    return project()?.path ?? '';
  }
  function knownSessions(): { id: string; title: string }[] {
    const s = api.context.session;
    return s ? [{ id: s.id, title: s.title }] : [];
  }

  function titleFor(id: string): string {
    const s = sessions.find((x) => x.id === id);
    if (s) return s.title;
    // Unknown session (e.g. assigned elsewhere, not on disk): show short id.
    return `Session ${id.slice(0, 8)}`;
  }

  function ungroupedSessions(): SessionInfo[] {
    const assigned = new Set<string>();
    for (const g of groups) for (const id of g.sessionIds) assigned.add(id);
    return sessions.filter((s) => !assigned.has(s.id));
  }

  function groupOfSession(id: string): Group | null {
    return groups.find((g) => g.sessionIds.includes(id)) ?? null;
  }

  // ── Data ops ─────────────────────────────────────────────────────────

  async function loadAll(): Promise<void> {
    const pid = projectId();
    if (!pid) {
      groups = [];
      sessions = [];
      loaded = true;
      render();
      return;
    }
    try {
      const [gRes, sRes] = await Promise.all([
        api.rpc('POST', '/listGroups', { projectId: pid }) as Promise<{ groups: Group[] }>,
        api.rpc('POST', '/listProjectSessions', {
          projectId: pid,
          knownSessions: knownSessions(),
        }) as Promise<{ sessions: SessionInfo[] }>,
      ]);
      groups = Array.isArray(gRes?.groups) ? gRes.groups : [];
      sessions = Array.isArray(sRes?.sessions) ? sRes.sessions : [];
      errorMsg = '';
    } catch (err) {
      errorMsg = (err as Error).message;
    }
    loaded = true;
    render();
  }

  async function createGroup(name: string, color: string): Promise<void> {
    const value = name.trim();
    if (!value) return;
    try {
      const res = (await api.rpc('POST', '/createGroup', {
        projectId: projectId(),
        name: value,
        color,
      })) as { group: Group };
      if (res?.group) {
        groups.push(res.group);
        expanded.add(res.group.id);
      }
      newGroupOpen = false;
      errorMsg = '';
    } catch (err) {
      errorMsg = (err as Error).message;
    }
    render();
  }

  async function updateGroup(groupId: string, changes: Partial<Pick<Group, 'name' | 'color'>>): Promise<void> {
    try {
      const res = (await api.rpc('POST', '/updateGroup', {
        projectId: projectId(),
        groupId,
        changes,
      })) as { group: Group };
      const i = groups.findIndex((g) => g.id === groupId);
      if (i >= 0 && res?.group) groups[i] = res.group;
      errorMsg = '';
    } catch (err) {
      errorMsg = (err as Error).message;
    }
    render();
  }

  async function deleteGroup(groupId: string): Promise<void> {
    try {
      await api.rpc('POST', '/deleteGroup', { projectId: projectId(), groupId });
      groups = groups.filter((g) => g.id !== groupId);
      errorMsg = '';
    } catch (err) {
      errorMsg = (err as Error).message;
    }
    menuOpenFor = null;
    render();
  }

  async function assignSession(groupId: string, sessionId: string): Promise<void> {
    try {
      await api.rpc('POST', '/assignSession', { projectId: projectId(), groupId, sessionId });
      // Mirror server logic locally: one group per session.
      for (const g of groups) g.sessionIds = g.sessionIds.filter((id) => id !== sessionId);
      const target = groups.find((g) => g.id === groupId);
      if (target) target.sessionIds.push(sessionId);
      expanded.add(groupId);
      errorMsg = '';
    } catch (err) {
      errorMsg = (err as Error).message;
    }
    render();
  }

  async function unassignSession(sessionId: string): Promise<void> {
    try {
      await api.rpc('POST', '/unassignSession', { projectId: projectId(), sessionId });
      for (const g of groups) g.sessionIds = g.sessionIds.filter((id) => id !== sessionId);
      errorMsg = '';
    } catch (err) {
      errorMsg = (err as Error).message;
    }
    render();
  }

  // ── Render ─────────────────────────────────────────────────────────────

  function render(): void {
    const ctx: PluginContext = api.context;
    const c = themeColors(ctx.theme === 'dark');
    root.style.background = c.bg;
    root.style.color = c.text;
    root.innerHTML = '';

    const wrap = document.createElement('div');
    Object.assign(wrap.style, { maxWidth: '680px', margin: '0 auto' });

    wrap.appendChild(renderHeader(c, ctx));

    if (!project()) {
      wrap.appendChild(
        notice(c, 'No project selected. Open a project to organize its sessions into groups.'),
      );
      root.appendChild(wrap);
      return;
    }

    if (errorMsg) wrap.appendChild(errorBox(c, errorMsg));

    if (!loaded) {
      wrap.appendChild(notice(c, 'Loading…'));
      root.appendChild(wrap);
      return;
    }

    if (newGroupOpen) wrap.appendChild(renderNewGroupForm(c));

    // Groups (sorted by creation order).
    const ordered = [...groups].sort((a, b) => a.createdAt - b.createdAt);
    if (ordered.length === 0 && !newGroupOpen) {
      wrap.appendChild(notice(c, 'No groups yet. Create one to start organizing sessions.'));
    }
    for (const g of ordered) wrap.appendChild(renderGroup(g, c));

    // Ungrouped section.
    wrap.appendChild(renderUngrouped(c));

    // Host-limitation note.
    const note = document.createElement('div');
    Object.assign(note.style, {
      marginTop: '18px',
      padding: '10px 12px',
      fontSize: '0.72rem',
      lineHeight: '1.4',
      color: c.muted,
      background: c.surfaceAlt,
      border: `1px dashed ${c.border}`,
      borderRadius: '8px',
    });
    note.textContent =
      'Note: grouping labels and locates a session — it does not switch the active chat (host limitation).';
    wrap.appendChild(note);

    root.appendChild(wrap);
  }

  function renderHeader(c: ThemeColors, ctx: PluginContext): HTMLElement {
    const header = document.createElement('div');
    Object.assign(header.style, {
      display: 'flex',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: '8px',
      marginBottom: '14px',
    });

    const left = document.createElement('div');
    const title = document.createElement('div');
    Object.assign(title.style, { fontSize: '1.15rem', fontWeight: '700', letterSpacing: '-0.01em' });
    title.textContent = 'Task Groups';
    left.appendChild(title);

    const sub = document.createElement('div');
    Object.assign(sub.style, { fontSize: '0.78rem', color: c.muted, marginTop: '2px' });
    sub.textContent = ctx.project ? ctx.project.name : 'No project';
    left.appendChild(sub);
    header.appendChild(left);

    if (ctx.project) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.textContent = '+ New Group';
      styleButton(addBtn, c, 'accent');
      addBtn.addEventListener('click', () => {
        newGroupOpen = !newGroupOpen;
        newGroupColor = nextColor();
        render();
      });
      header.appendChild(addBtn);
    }

    return header;
  }

  function renderNewGroupForm(c: ThemeColors): HTMLElement {
    const card = cardEl(c);
    Object.assign(card.style, { marginBottom: '10px' });

    const form = document.createElement('form');
    Object.assign(form.style, { display: 'flex', flexDirection: 'column', gap: '10px' });

    const row = document.createElement('div');
    Object.assign(row.style, { display: 'flex', gap: '8px' });

    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'Group name…';
    styleInput(input, c);
    row.appendChild(input);

    const create = document.createElement('button');
    create.type = 'submit';
    create.textContent = 'Create';
    styleButton(create, c, 'accent');
    row.appendChild(create);
    form.appendChild(row);

    form.appendChild(swatchRow(c, newGroupColor, (val) => {
      newGroupColor = val;
      render();
    }));

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void createGroup(input.value, newGroupColor);
    });

    card.appendChild(form);
    // Autofocus after mount.
    setTimeout(() => input.focus(), 0);
    return card;
  }

  function renderGroup(g: Group, c: ThemeColors): HTMLElement {
    const card = cardEl(c);
    Object.assign(card.style, { marginBottom: '10px', padding: '0', overflow: 'hidden' });

    const isOpen = expanded.has(g.id);

    // Header row.
    const head = document.createElement('div');
    Object.assign(head.style, {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      padding: '11px 12px',
      cursor: 'pointer',
      userSelect: 'none',
    });
    head.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).dataset.stop) return;
      if (isOpen) expanded.delete(g.id);
      else expanded.add(g.id);
      render();
    });

    const caret = document.createElement('span');
    caret.textContent = isOpen ? '▾' : '▸';
    Object.assign(caret.style, { fontSize: '0.7rem', color: c.muted, width: '10px' });
    head.appendChild(caret);

    head.appendChild(colorDot(g.color));

    const name = document.createElement('span');
    name.textContent = g.name;
    Object.assign(name.style, { flex: '1', minWidth: '0', fontWeight: '600', fontSize: '0.92rem', wordBreak: 'break-word' });
    head.appendChild(name);

    head.appendChild(countBadge(g.sessionIds.length, g.color, c));

    const menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.textContent = '⋯';
    menuBtn.dataset.stop = '1';
    styleIconButton(menuBtn, c);
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      menuOpenFor = menuOpenFor === g.id ? null : g.id;
      renamingFor = null;
      render();
    });
    head.appendChild(menuBtn);
    card.appendChild(head);

    // Menu panel.
    if (menuOpenFor === g.id) card.appendChild(renderGroupMenu(g, c));

    // Body: sessions + assignment controls.
    if (isOpen) {
      const body = document.createElement('div');
      Object.assign(body.style, {
        padding: '4px 12px 12px',
        borderTop: `1px solid ${c.border}`,
        background: c.surfaceAlt,
      });

      if (g.sessionIds.length === 0) {
        const empty = document.createElement('div');
        Object.assign(empty.style, { padding: '8px 2px', fontSize: '0.78rem', color: c.muted });
        empty.textContent = 'No sessions in this group.';
        body.appendChild(empty);
      } else {
        for (const sid of g.sessionIds) body.appendChild(renderSessionRow(sid, c, true));
      }

      body.appendChild(renderAssignControls(g, c));
      card.appendChild(body);
    }

    return card;
  }

  function renderGroupMenu(g: Group, c: ThemeColors): HTMLElement {
    const panel = document.createElement('div');
    Object.assign(panel.style, {
      padding: '10px 12px',
      borderTop: `1px solid ${c.border}`,
      background: c.surfaceAlt,
      display: 'flex',
      flexDirection: 'column',
      gap: '10px',
    });

    // Rename.
    if (renamingFor === g.id) {
      const form = document.createElement('form');
      Object.assign(form.style, { display: 'flex', gap: '8px' });
      const input = document.createElement('input');
      input.type = 'text';
      input.value = g.name;
      styleInput(input, c);
      const save = document.createElement('button');
      save.type = 'submit';
      save.textContent = 'Save';
      styleButton(save, c, 'accent');
      form.appendChild(input);
      form.appendChild(save);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        renamingFor = null;
        menuOpenFor = null;
        void updateGroup(g.id, { name: input.value });
      });
      panel.appendChild(form);
      setTimeout(() => input.select(), 0);
    } else {
      const actions = document.createElement('div');
      Object.assign(actions.style, { display: 'flex', gap: '8px' });

      const rename = document.createElement('button');
      rename.type = 'button';
      rename.textContent = 'Rename';
      styleButton(rename, c, 'ghost');
      rename.addEventListener('click', () => {
        renamingFor = g.id;
        render();
      });
      actions.appendChild(rename);

      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = 'Delete';
      styleButton(del, c, 'danger');
      del.addEventListener('click', () => {
        // Two-step confirm without a modal.
        if (del.dataset.confirm === '1') {
          void deleteGroup(g.id);
        } else {
          del.dataset.confirm = '1';
          del.textContent = 'Confirm delete';
        }
      });
      actions.appendChild(del);
      panel.appendChild(actions);
    }

    // Recolor.
    const recolorLabel = document.createElement('div');
    Object.assign(recolorLabel.style, { fontSize: '0.72rem', color: c.muted });
    recolorLabel.textContent = 'Color';
    panel.appendChild(recolorLabel);
    panel.appendChild(
      swatchRow(c, g.color, (val) => {
        void updateGroup(g.id, { color: val });
      }),
    );

    return panel;
  }

  function renderAssignControls(g: Group, c: ThemeColors): HTMLElement {
    const wrap = document.createElement('div');
    Object.assign(wrap.style, { display: 'flex', gap: '8px', marginTop: '8px', flexWrap: 'wrap' });

    // "Add current session" — always known from api.context.session.
    const cur = api.context.session;
    if (cur && !g.sessionIds.includes(cur.id)) {
      const addCur = document.createElement('button');
      addCur.type = 'button';
      addCur.textContent = '+ Add current session';
      styleButton(addCur, c, 'ghost');
      addCur.addEventListener('click', () => void assignSession(g.id, cur.id));
      wrap.appendChild(addCur);
    }

    // Dropdown of assignable (ungrouped) sessions.
    const assignable = ungroupedSessions();
    const select = document.createElement('select');
    styleInput(select, c);
    Object.assign(select.style, { flex: '1', minWidth: '140px', cursor: 'pointer' });

    const def = document.createElement('option');
    def.value = '';
    def.textContent = assignable.length ? 'Assign a session…' : 'No ungrouped sessions';
    def.disabled = true;
    def.selected = true;
    select.appendChild(def);

    for (const s of assignable) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.title;
      select.appendChild(opt);
    }
    select.disabled = assignable.length === 0;
    select.addEventListener('change', () => {
      if (select.value) void assignSession(g.id, select.value);
    });
    wrap.appendChild(select);

    return wrap;
  }

  function renderUngrouped(c: ThemeColors): HTMLElement {
    const card = cardEl(c);
    Object.assign(card.style, { marginTop: '14px' });

    const head = document.createElement('div');
    Object.assign(head.style, { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' });

    const dot = colorDot(c.muted);
    head.appendChild(dot);

    const label = document.createElement('span');
    label.textContent = 'Ungrouped';
    Object.assign(label.style, { fontWeight: '600', fontSize: '0.92rem', flex: '1' });
    head.appendChild(label);

    const list = ungroupedSessions();
    head.appendChild(countBadge(list.length, c.muted, c));
    card.appendChild(head);

    if (list.length === 0) {
      const empty = document.createElement('div');
      Object.assign(empty.style, { padding: '6px 2px', fontSize: '0.78rem', color: c.muted });
      empty.textContent = loaded ? 'Every session is in a group.' : '…';
      card.appendChild(empty);
    } else {
      for (const s of list) card.appendChild(renderSessionRow(s.id, c, false));
    }

    return card;
  }

  function renderSessionRow(sessionId: string, c: ThemeColors, grouped: boolean): HTMLElement {
    const row = document.createElement('div');
    Object.assign(row.style, {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      padding: '7px 8px',
      borderRadius: '6px',
    });

    const isCurrent = api.context.session?.id === sessionId;
    if (isCurrent) row.style.background = c.surface;

    const dotWrap = document.createElement('span');
    Object.assign(dotWrap.style, { width: '8px', flexShrink: '0' });
    if (isCurrent) {
      const star = document.createElement('span');
      star.textContent = '●';
      Object.assign(star.style, { fontSize: '0.6rem', color: c.accent });
      dotWrap.appendChild(star);
    }
    row.appendChild(dotWrap);

    const text = document.createElement('span');
    text.textContent = titleFor(sessionId) + (isCurrent ? '  (current)' : '');
    Object.assign(text.style, {
      flex: '1',
      minWidth: '0',
      fontSize: '0.83rem',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      color: c.text,
    });
    text.title = titleFor(sessionId);
    row.appendChild(text);

    if (grouped) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '✕';
      remove.title = 'Remove from group (back to ungrouped)';
      styleIconButton(remove, c);
      remove.addEventListener('click', () => void unassignSession(sessionId));
      row.appendChild(remove);
    }

    return row;
  }

  // ── Small UI helpers ────────────────────────────────────────────────────

  function cardEl(c: ThemeColors): HTMLElement {
    const el = document.createElement('div');
    Object.assign(el.style, {
      background: c.surface,
      border: `1px solid ${c.border}`,
      borderRadius: '10px',
      padding: '12px',
    });
    return el;
  }

  function colorDot(color: string): HTMLElement {
    const dot = document.createElement('span');
    Object.assign(dot.style, {
      width: '12px',
      height: '12px',
      borderRadius: '50%',
      background: color,
      flexShrink: '0',
      display: 'inline-block',
    });
    return dot;
  }

  function countBadge(n: number, color: string, c: ThemeColors): HTMLElement {
    const badge = document.createElement('span');
    badge.textContent = String(n);
    Object.assign(badge.style, {
      fontSize: '0.72rem',
      fontWeight: '600',
      minWidth: '20px',
      textAlign: 'center',
      padding: '1px 7px',
      borderRadius: '10px',
      color: '#fff',
      background: color,
      flexShrink: '0',
    });
    return badge;
  }

  function swatchRow(c: ThemeColors, selected: string, onPick: (val: string) => void): HTMLElement {
    const row = document.createElement('div');
    Object.assign(row.style, { display: 'flex', gap: '8px', flexWrap: 'wrap' });
    for (const p of PALETTE) {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.title = p.name;
      Object.assign(sw.style, {
        width: '26px',
        height: '26px',
        borderRadius: '50%',
        background: p.value,
        cursor: 'pointer',
        border: selected.toLowerCase() === p.value.toLowerCase() ? `2px solid ${c.text}` : `2px solid ${c.border}`,
        boxShadow: selected.toLowerCase() === p.value.toLowerCase() ? `0 0 0 2px ${c.bg}` : 'none',
      });
      sw.addEventListener('click', () => onPick(p.value));
      row.appendChild(sw);
    }
    return row;
  }

  function nextColor(): string {
    const used = new Set(groups.map((g) => g.color.toLowerCase()));
    const free = PALETTE.find((p) => !used.has(p.value.toLowerCase()));
    return (free ?? PALETTE[0]).value;
  }

  function notice(c: ThemeColors, msg: string): HTMLElement {
    const el = document.createElement('div');
    Object.assign(el.style, {
      padding: '28px 16px',
      textAlign: 'center',
      fontSize: '0.85rem',
      color: c.muted,
    });
    el.textContent = msg;
    return el;
  }

  function errorBox(c: ThemeColors, msg: string): HTMLElement {
    const el = document.createElement('div');
    Object.assign(el.style, {
      padding: '10px 12px',
      marginBottom: '12px',
      fontSize: '0.8rem',
      color: c.danger,
      background: c.surface,
      border: `1px solid ${c.danger}`,
      borderRadius: '8px',
    });
    el.textContent = `✗ ${msg}`;
    return el;
  }

  function styleButton(btn: HTMLButtonElement, c: ThemeColors, kind: 'accent' | 'ghost' | 'danger'): void {
    Object.assign(btn.style, {
      flexShrink: '0',
      padding: '7px 14px',
      fontSize: '0.82rem',
      fontWeight: '600',
      fontFamily: FONT,
      borderRadius: '8px',
      cursor: 'pointer',
      border: `1px solid ${c.border}`,
    });
    if (kind === 'accent') {
      btn.style.color = '#fff';
      btn.style.background = c.accent;
      btn.style.borderColor = c.accent;
    } else if (kind === 'danger') {
      btn.style.color = c.danger;
      btn.style.background = 'transparent';
      btn.style.borderColor = c.danger;
    } else {
      btn.style.color = c.text;
      btn.style.background = 'transparent';
    }
  }

  function styleIconButton(btn: HTMLButtonElement, c: ThemeColors): void {
    Object.assign(btn.style, {
      flexShrink: '0',
      width: '28px',
      height: '28px',
      lineHeight: '1',
      fontSize: '0.85rem',
      color: c.muted,
      background: 'transparent',
      border: `1px solid ${c.border}`,
      borderRadius: '6px',
      cursor: 'pointer',
    });
  }

  function styleInput(el: HTMLInputElement | HTMLSelectElement, c: ThemeColors): void {
    Object.assign(el.style, {
      flex: '1',
      minWidth: '0',
      padding: '8px 10px',
      fontSize: '0.85rem',
      fontFamily: FONT,
      color: c.text,
      background: c.bg,
      border: `1px solid ${c.border}`,
      borderRadius: '8px',
      outline: 'none',
      boxSizing: 'border-box',
    });
  }

  // ── Boot + context reactivity ────────────────────────────────────────────

  let lastProjectPath = projectId();
  void loadAll();

  const unsubscribe = api.onContextChange(() => {
    // Reload data when the project changes; otherwise just re-render (theme,
    // session pointer) using the data we already have.
    const pid = projectId();
    if (pid !== lastProjectPath) {
      lastProjectPath = pid;
      loaded = false;
      menuOpenFor = null;
      renamingFor = null;
      newGroupOpen = false;
      render();
      void loadAll();
    } else {
      render();
    }
  });

  (container as any)._taskGroupsUnsubscribe = unsubscribe;
}

export function unmount(container: HTMLElement): void {
  if (typeof (container as any)._taskGroupsUnsubscribe === 'function') {
    (container as any)._taskGroupsUnsubscribe();
    delete (container as any)._taskGroupsUnsubscribe;
  }
  container.innerHTML = '';
}
