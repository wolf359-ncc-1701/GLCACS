// Antigravity owns both stores. Never edit them or decode private trajectory files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const bounded = (n, fallback, max) => Math.min(max, Math.max(1, Math.trunc(Number(n) || fallback)));
export const isAgy = (name) => name === 'agy' || name === 'agy-app';
export const validId = (id) =>
  typeof id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);

function folder(json) {
  try {
    const uri = JSON.parse(json)[0];
    if (uri?.startsWith('file:///')) return fileURLToPath(uri);
  } catch {}
  return '';
}

function metadata(row) {
  if (!row) return null;
  const status = String(row.status || '');
  return {
    sessionId: row.conversation_id,
    title: String(row.title || row.preview || row.conversation_id)
      .replace(/\s+/g, ' ')
      .slice(0, 180),
    cwd: folder(row.workspace_uris),
    updatedAt: row.last_modified_time,
    stepCount: row.step_count,
    running: !row.killed && (!!row.not_fully_idle || /RUNNING|IN_PROGRESS|PENDING|WAITING/.test(status)),
    waiting: /WAITING|PENDING/.test(status),
    failed: !!row.killed || /ERROR|FAILED|CANCELLED/.test(status),
    idle: /_IDLE$/.test(status),
  };
}

// FTS stores offsets in UTF-8 bytes, separately for each role, including empty steps.
export function decodeAgyRows(rows) {
  const items = [];
  for (const row of rows) {
    for (const [name, role] of [
      ['user', 'user'],
      ['agent', 'assistant'],
    ]) {
      const body = Buffer.from(row[name + '_body'] || '');
      if (!body.length) continue;
      let pairs;
      try {
        pairs = JSON.parse(Buffer.from(row[name + '_step_byte_offsets'] || '').toString());
      } catch {
        continue;
      }
      if (
        !Array.isArray(pairs) ||
        !pairs.every(
          (pair, i) =>
            Array.isArray(pair) &&
            Number.isSafeInteger(pair[0]) &&
            pair[0] >= 0 &&
            Number.isSafeInteger(pair[1]) &&
            pair[1] >= (i ? pairs[i - 1][1] : 0) &&
            pair[1] <= body.length
        )
      )
        continue;
      pairs.forEach(([step, start], i) => {
        const text = body
          .subarray(start, pairs[i + 1]?.[1] ?? body.length)
          .toString()
          .trim();
        if (text) items.push({ seq: step + 1, role, text: text.slice(0, 50000) });
      });
    }
  }
  return items.sort((a, b) => a.seq - b.seq);
}

export class AgyStore {
  constructor(name, profile = {}) {
    this.app = name === 'agy-app';
    this.home =
      profile.dataDir || path.join(os.homedir(), '.gemini', this.app ? 'antigravity' : 'antigravity-cli');
    this.file = path.join(this.home, 'conversation_summaries.db');
  }
  read(fn, empty) {
    if (!fs.existsSync(this.file)) return empty;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(this.file, { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=600; BEGIN');
      const cols = new Set(
        db
          .prepare("SELECT name FROM pragma_table_info('conversation_summaries')")
          .all()
          .map((r) => r.name)
      );
      const own = this.app
        ? [
            cols.has('source') && "coalesce(source,'') <> 'CORTEX_TRAJECTORY_SOURCE_CLI'",
            cols.has('app_data_dir') && "coalesce(app_data_dir,'') NOT LIKE '%antigravity-cli%'",
          ]
            .filter(Boolean)
            .join(' AND ')
        : '';
      const fields = [
        'conversation_id',
        'title',
        'preview',
        'workspace_uris',
        'last_modified_time',
        'step_count',
        'status',
        'not_fully_idle',
        'killed',
      ]
        .filter((k) => cols.has(k))
        .join(',');
      return fn(db, own || '1', fields);
    } finally {
      db.close();
    }
  }
  list({ query = '', limit, offset, includeArchived } = {}) {
    limit = bounded(limit, 50, 200);
    offset = Math.max(0, Math.trunc(Number(offset) || 0));
    return this.read(
      (db, own, fields) => {
        const where = [own];
        const params = [];
        const indexed = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='conversations_fts'").get();
        if (indexed && !includeArchived)
          where.push(
            'conversation_id NOT IN (SELECT conversation_id FROM conversations_fts WHERE archived=1)'
          );
        const q = String(query || '')
          .trim()
          .slice(0, 200)
          .toLowerCase();
        if (q) {
          const search = ['title', 'preview', 'conversation_id', 'workspace_uris']
            .filter((k) => fields.split(',').includes(k))
            .map((k) => 'instr(lower(' + k + '),?)>0');
          params.push(...search.map(() => q));
          if (indexed) {
            search.push(
              'conversation_id IN (SELECT conversation_id FROM conversations_fts WHERE instr(lower(user_body),?)>0 OR instr(lower(agent_body),?)>0)'
            );
            params.push(q, q);
          }
          where.push('(' + search.join(' OR ') + ')');
        }
        const from = ' FROM conversation_summaries WHERE ' + where.join(' AND ');
        const total = db.prepare('SELECT count(*) n' + from).get(...params).n;
        const items = db
          .prepare(
            'SELECT ' + fields + from + ' ORDER BY last_modified_time DESC,conversation_id LIMIT ? OFFSET ?'
          )
          .all(...params, limit, offset)
          .map(metadata);
        return { items, total, limit, offset, hasMore: offset + items.length < total };
      },
      { items: [], total: 0, limit, offset, hasMore: false }
    );
  }
  find(id, title) {
    if (id && !validId(id)) throw new Error('AGY 会话 ID 无效');
    const rows = this.read(
      (db, own, fields) =>
        db
          .prepare(
            'SELECT ' +
              fields +
              ' FROM conversation_summaries WHERE ' +
              own +
              ' AND ' +
              (id ? 'conversation_id=?' : 'title=? COLLATE NOCASE') +
              ' LIMIT 2'
          )
          .all(id || String(title).trim()),
      []
    );
    if (rows.length > 1) throw new Error('存在多个同名 AGY 对话，请选择具体会话。');
    if (id && !rows.length) throw new Error('在当前 AGY 入口下找不到指定会话，请核对 App / CLI。');
    return metadata(rows[0]);
  }
  indexed(id, after = 0) {
    return this.read(
      (db) => {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='conversations_fts'").get())
          return { items: [], steps: 0 };
        const rows = db
          .prepare(
            'SELECT chunk_index,step_count,chunk_last_step,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets FROM conversations_fts WHERE conversation_id=? AND (chunk_index=-1 OR chunk_last_step>=?) ORDER BY chunk_index'
          )
          .all(id, after);
        return {
          items: decodeAgyRows(rows.filter((row) => row.chunk_index >= 0)),
          steps: Number(rows.find((row) => row.chunk_index === -1)?.step_count || 0),
        };
      },
      { items: [], steps: 0 }
    );
  }
  async history(payload, loadCli) {
    const session = this.find(payload.sessionId, payload.sessionTitle);
    if (!session) throw new Error('请选择一个 AGY 对话');
    const snapshot = this.indexed(session.sessionId);
    let items = snapshot.items;
    let notice = '';
    if (!this.app && !session.running && (!items.length || snapshot.steps < session.stepCount) && loadCli) {
      try {
        items = await loadCli(session);
      } catch {
        notice = 'AGY CLI 暂时无法回放这条会话。';
      }
    }
    if (!items.length && !notice) notice = '暂未索引到可见的会话消息。';
    const before = Number(payload.beforeSeq) || Infinity;
    const prior = items.filter((i) => i.seq < before);
    const page = [];
    const limit = bounded(payload.limit, 120, 300);
    let chars = 0;
    for (let i = prior.length - 1; i >= 0 && page.length < limit; i--) {
      chars += prior[i].text.length;
      if (chars > 220000) break;
      page.unshift(prior[i]);
    }
    return {
      sessionId: session.sessionId,
      session,
      items: page,
      nextBeforeSeq: page[0]?.seq || null,
      hasMore: page.length < prior.length,
      state: { running: session.running },
      notice,
      transcript: page.map((i) => (i.role === 'user' ? '你' : 'AGY') + '\n' + i.text).join('\n\n') || notice,
    };
  }
}
