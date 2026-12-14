import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getDeliveryReport, extractReportUrls } from '../src/delivery-report.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(__dirname, '..');
const MIGRATIONS_DIR = join(PKG_ROOT, 'migrations');
const BENIGN = /duplicate column name|already exists/i;

function execSafe(db: Database.Database, sql: string): void {
  for (const stmt of sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.trim()).filter(Boolean)) {
    try {
      db.exec(stmt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!BENIGN.test(msg)) throw err;
    }
  }
}

function setupDb(): Database.Database {
  const db = new Database(':memory:');
  execSafe(db, readFileSync(join(PKG_ROOT, 'schema.sql'), 'utf8'));
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    execSafe(db, readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return db;
}

function asD1(sqlite: Database.Database): D1Database {
  return {
    prepare(query: string) {
      const make = (params: unknown[]) => ({
        async run() { sqlite.prepare(query).run(...params); return { results: [], success: true, meta: {} }; },
        async first<T>() { return (sqlite.prepare(query).get(...params) as T) ?? null; },
        async all<T>() { return { results: sqlite.prepare(query).all(...params) as T[], success: true, meta: {} }; },
      });
      return { bind: (...params: unknown[]) => make(params), ...make([]) };
    },
  } as unknown as D1Database;
}

let sqlite: Database.Database;
let db: D1Database;

const ACC = 'acc-1';
const NOW = new Date('2026-12-20T00:00:00+09:00');

function friend(id: string) {
  sqlite.prepare(`INSERT INTO friends (id, line_user_id, display_name) VALUES (?, ?, ?)`).run(id, `U${id}`, id);
}
function broadcast(id: string, opts: { content: string; target?: string; sentAt?: string; account?: string | null; status?: string; success?: number }) {
  sqlite
    .prepare(
      `INSERT INTO broadcasts (id, title, message_type, message_content, target_type, status, sent_at, total_count, success_count, line_account_id)
       VALUES (?, ?, 'text', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, `title ${id}`, opts.content, opts.target ?? 'tag', opts.status ?? 'sent', opts.sentAt ?? null, opts.success ?? 0, opts.success ?? 0, opts.account === undefined ? ACC : opts.account);
}
function link(id: string, url: string, shortCode: string, account: string | null = ACC) {
  sqlite
    .prepare(`INSERT INTO tracked_links (id, name, original_url, line_account_id, short_code, dedup_key) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, `auto: ${url}`, url, account, shortCode, `${account ?? ''}|${url}`);
}
let clickSeq = 0;
function click(linkId: string, friendId: string | null, at: string) {
  sqlite.prepare(`INSERT INTO link_clicks (id, tracked_link_id, friend_id, clicked_at) VALUES (?, ?, ?, ?)`).run(`c${++clickSeq}`, linkId, friendId, at);
}
let logSeq = 0;
function sentTo(broadcastId: string, friendId: string, at: string) {
  sqlite
    .prepare(
      `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, source, line_account_id, created_at)
       VALUES (?, ?, 'outgoing', 'text', 'x', ?, 'broadcast', ?, ?)`,
    )
    .run(`m${++logSeq}`, friendId, broadcastId, ACC, at);
}

beforeEach(() => {
  sqlite = setupDb();
  db = asD1(sqlite);
  for (const f of ['f1', 'f2', 'f3', 'f4']) friend(f);
  for (const a of [ACC, 'acc-2']) {
    sqlite
      .prepare(`INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret) VALUES (?, ?, ?, 'tok', 'sec')`)
      .run(a, `ch-${a}`, a);
  }
});

describe('extractReportUrls', () => {
  test('text and flex JSON, trailing punctuation trimmed', () => {
    expect(extractReportUrls('見てね https://example.com/a。\nhttps://example.com/b).')).toEqual(['https://example.com/a。', 'https://example.com/b']);
    expect(extractReportUrls('{"action":{"type":"uri","uri":"https://h.example/t/Ab3xY9k?openExternalBrowser=1"}}')).toEqual([
      'https://h.example/t/Ab3xY9k?openExternalBrowser=1',
    ]);
  });
});

describe('getDeliveryReport', () => {
  test('tag broadcast: counts only recipients, splits anonymous clicks, respects the window', async () => {
    broadcast('b1', { content: '詳しくは https://example.com/soudan', sentAt: '2026-12-13T19:00:00.000+09:00', success: 2 });
    link('L1', 'https://example.com/soudan', 'Ab3xY9k');
    sentTo('b1', 'f1', '2026-12-13T19:00:00.000+09:00');
    sentTo('b1', 'f2', '2026-12-13T19:00:00.000+09:00');
    click('L1', 'f1', '2026-12-13T19:05:00.000+09:00');
    click('L1', 'f1', '2026-12-13T20:00:00.000+09:00');
    click('L1', 'f2', '2026-12-14T08:00:00.000+09:00');
    click('L1', 'f3', '2026-12-13T21:00:00.000+09:00'); // not a recipient
    click('L1', null, '2026-12-13T21:00:00.000+09:00'); // anonymous
    click('L1', 'f1', '2026-12-13T18:59:59.000+09:00'); // before the send
    click('L1', 'f2', '2026-12-21T19:00:00.000+09:00'); // after the window
    sqlite
      .prepare(`INSERT INTO broadcast_insights (id, broadcast_id, delivered, unique_impression, unique_click, status, fetched_at) VALUES ('i1', 'b1', 2, NULL, NULL, 'ready', '2026-12-16T03:00:00.000+09:00')`)
      .run();

    const r = await getDeliveryReport(db, { from: '2026-12-13T00:00:00', to: '2026-12-14T00:00:00', now: NOW });
    expect(r.broadcasts).toHaveLength(1);
    const b = r.broadcasts[0];
    expect(b.successCount).toBe(2);
    expect(b.insight).toEqual({ delivered: 2, uniqueImpression: null, uniqueClick: null, status: 'ready', fetchedAt: '2026-12-16T03:00:00.000+09:00' });
    expect(b.trackedClicks.recipientsKnown).toBe(true);
    expect(b.trackedClicks.clicks).toBe(3);
    expect(b.trackedClicks.uniqueFriends).toBe(2);
    expect(b.trackedClicks.anonymousClicks).toBe(1);
    expect(b.trackedClicks.windowEnd).toBe('2026-12-20T00:00:00.000+09:00'); // now is earlier than sent+7d
    expect(b.trackedClicks.links).toEqual([{ trackedLinkId: 'L1', originalUrl: 'https://example.com/soudan', uniqueFriends: 2, clicks: 3, anonymousClicks: 1 }]);
    expect(b.trackedClicks.overlapsScenario).toBe(false);
  });

  test('content already rewritten to /t/<code> (queued send) still resolves the link', async () => {
    broadcast('b2', { content: '{"type":"bubble","footer":{"contents":[{"action":{"type":"uri","uri":"https://h.example/t/Zz9Yy8x?openExternalBrowser=1"}}]}}', target: 'all', sentAt: '2026-12-13T12:00:00.000+09:00' });
    link('L2', 'https://example.com/lp', 'Zz9Yy8x');
    click('L2', 'f3', '2026-12-13T12:30:00.000+09:00');
    click('L2', 'f4', '2026-12-13T13:30:00.000+09:00');
    const r = await getDeliveryReport(db, { broadcastId: 'b2', clickWindowDays: 3, now: NOW });
    const t = r.broadcasts[0].trackedClicks;
    expect(t.recipientsKnown).toBe(false); // 'all' broadcasts leave no recipient rows
    expect(t.uniqueFriends).toBe(2);
    expect(t.windowEnd).toBe('2026-12-16T12:00:00.000+09:00');
    expect(r.scenarioSends).toEqual([]);
  });

  test('flags shared links (scenario / other broadcast) and ignores other accounts and drafts', async () => {
    broadcast('b3', { content: 'https://example.com/shared', sentAt: '2026-12-13T09:00:00.000+09:00' });
    broadcast('b4', { content: 'again https://example.com/shared', sentAt: '2026-12-14T09:00:00.000+09:00' });
    broadcast('b5', { content: 'https://example.com/shared', sentAt: '2026-12-13T10:00:00.000+09:00', account: 'acc-2' });
    broadcast('b6', { content: 'https://example.com/shared', status: 'draft' });
    link('L3', 'https://example.com/shared', 'Sh4r3dX');
    sqlite.prepare(`INSERT INTO scenarios (id, name, trigger_type, is_active, line_account_id) VALUES ('s1', 'ステップ', 'friend_add', 1, ?)`).run(ACC);
    sqlite.prepare(`INSERT INTO scenario_steps (id, scenario_id, step_order, message_type, message_content) VALUES ('st1', 's1', 1, 'text', '3日目 https://example.com/shared')`).run();

    const r = await getDeliveryReport(db, { from: '2026-12-13T00:00:00', to: '2026-12-14T00:00:00', lineAccountId: ACC, now: NOW });
    expect(r.broadcasts.map((b) => b.id)).toEqual(['b3']);
    expect(r.broadcasts[0].trackedClicks.overlapsScenario).toBe(true);
    expect(r.broadcasts[0].trackedClicks.overlapsOtherBroadcast).toBe(true);
  });

  test('scenario sends are counted per scenario within [from, to), excluding test sends', async () => {
    sqlite.prepare(`INSERT INTO scenarios (id, name, trigger_type, is_active, line_account_id) VALUES ('s1', '登録後ステップ', 'friend_add', 1, ?)`).run(ACC);
    sqlite.prepare(`INSERT INTO scenario_steps (id, scenario_id, step_order, message_type, message_content) VALUES ('st1', 's1', 1, 'text', 'a'), ('st2', 's1', 2, 'text', 'b')`).run();
    const log = sqlite.prepare(
      `INSERT INTO messages_log (id, friend_id, direction, message_type, content, scenario_step_id, delivery_type, source, line_account_id, created_at)
       VALUES (?, ?, 'outgoing', 'text', 'x', ?, ?, 'scenario', ?, ?)`,
    );
    log.run('x1', 'f1', 'st1', 'push', ACC, '2026-12-13T08:00:00.000+09:00');
    log.run('x2', 'f1', 'st2', 'push', null, '2026-12-13T09:00:00.000+09:00');
    log.run('x3', 'f2', 'st1', 'push', ACC, '2026-12-13T23:59:59.999+09:00');
    log.run('x4', 'f3', 'st1', 'test', ACC, '2026-12-13T10:00:00.000+09:00');
    log.run('x5', 'f3', 'st1', 'push', ACC, '2026-12-14T00:00:00.000+09:00');
    const r = await getDeliveryReport(db, { from: '2026-12-13T00:00:00', to: '2026-12-14T00:00:00', now: NOW });
    expect(r.scenarioSends).toEqual([{ scenarioId: 's1', scenarioName: '登録後ステップ', lineAccountId: ACC, sent: 3, friends: 2 }]);
  });
});
