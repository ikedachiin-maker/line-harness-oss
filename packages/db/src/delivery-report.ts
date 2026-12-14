import { toJstString } from './utils';

/**
 * Delivery report — 一斉配信ごとの「送った数・LINE の数字・自前の計測リンクのクリック」と、
 * 期間内のステップ配信の数を、読み取りだけで返す (GET /api/delivery-report)。
 *
 * LINE の Insight (開封・クリック) は 20 人未満だと null になり、数日遅れで出る。
 * 小さなアカウントでも数字を持てるように、自前の計測リンク (tracked_links / link_clicks)
 * のクリックを配信に結びつける。
 *
 * 結びつけ方:
 *  - 配信本文の URL から計測リンクを引く。送信時に本文が /t/<code> に書き換わって保存される
 *    経路 (キュー送信) もあるので、/t/<code> なら short_code / id で、元の URL なら
 *    auto-track と同じ dedup_key (`<lineAccountId>|<url>`) で引く。
 *  - クリックは送信時刻から clickWindowDays 日 (と現在時刻の早い方) までのものを数える。
 *  - タグ配信は messages_log に宛先が残るので、宛先の友だちのクリックだけを数える
 *    (recipientsKnown=true)。全員配信は宛先が残らないので、期間内のクリックをすべて数える。
 *  - 計測リンクはアカウント×URL で1本を共有するので、同じリンクがステップ配信や
 *    期間内の別の配信にも入っていれば overlapsScenario / overlapsOtherBroadcast で知らせる。
 *  - friend_id の無いクリック (LIFF を経由できなかった開封) は anonymousClicks に分けて数える。
 *
 * 時刻はすべて JST の 'YYYY-MM-DDTHH:mm:ss.sss+09:00' で保存されているので、
 * 'YYYY-MM-DDTHH:MM:SS' (オフセットなし) と文字列のまま比べられる (インデックスも効く)。
 */

export interface DeliveryReportQuery {
  /** JST の 'YYYY-MM-DDTHH:MM:SS'。from 以上 to 未満に送った配信 */
  from?: string;
  to?: string;
  /** 1件だけ見るとき */
  broadcastId?: string;
  lineAccountId?: string;
  clickWindowDays?: number;
  now?: Date;
}

export interface TrackedClicksLink {
  trackedLinkId: string;
  originalUrl: string;
  uniqueFriends: number;
  clicks: number;
  anonymousClicks: number;
}

export interface TrackedClicks {
  uniqueFriends: number;
  clicks: number;
  anonymousClicks: number;
  windowStart: string;
  windowEnd: string;
  recipientsKnown: boolean;
  overlapsScenario: boolean;
  overlapsOtherBroadcast: boolean;
  links: TrackedClicksLink[];
}

export interface DeliveryReportBroadcast {
  id: string;
  title: string;
  lineAccountId: string | null;
  targetType: string;
  sentAt: string | null;
  totalCount: number;
  successCount: number;
  insight: {
    delivered: number | null;
    uniqueImpression: number | null;
    uniqueClick: number | null;
    status: string;
    fetchedAt: string | null;
  } | null;
  trackedClicks: TrackedClicks;
}

export interface ScenarioSendCount {
  scenarioId: string;
  scenarioName: string;
  lineAccountId: string | null;
  sent: number;
  friends: number;
}

export interface DeliveryReport {
  from: string | null;
  to: string | null;
  clickWindowDays: number;
  broadcasts: DeliveryReportBroadcast[];
  scenarioSends: ScenarioSendCount[];
}

const URL_RE = /https?:\/\/[^\s"'<>\])}\\]+/g;
const MAX_BROADCASTS = 100;
export const DELIVERY_REPORT_DEFAULT_WINDOW_DAYS = 7;

/** 本文 (テキスト or Flex JSON) に出てくる http(s) URL。auto-track の抽出と同じ末尾処理。 */
export function extractReportUrls(content: string): string[] {
  const urls = new Set<string>();
  for (const match of String(content ?? '').matchAll(URL_RE)) {
    urls.add(match[0].replace(/[.,;:!?)]+$/, ''));
  }
  return [...urls];
}

/** 自分の計測リンク (/t/<code>) なら code を返す。 */
function trackingCode(url: string): string | null {
  try {
    const m = new URL(url).pathname.match(/^\/t\/([A-Za-z0-9_-]+)\/?$/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

interface LinkRow {
  id: string;
  original_url: string;
  short_code: string | null;
}

async function resolveLinks(db: D1Database, content: string, lineAccountId: string | null): Promise<LinkRow[]> {
  const found = new Map<string, LinkRow>();
  for (const url of extractReportUrls(content)) {
    const code = trackingCode(url);
    let row: LinkRow | null = null;
    if (code) {
      row = await db
        .prepare('SELECT id, original_url, short_code FROM tracked_links WHERE short_code = ? OR id = ? LIMIT 1')
        .bind(code, code)
        .first<LinkRow>();
    }
    if (!row) {
      row = await db
        .prepare('SELECT id, original_url, short_code FROM tracked_links WHERE dedup_key = ?')
        .bind(`${lineAccountId ?? ''}|${url}`)
        .first<LinkRow>();
    }
    if (row) found.set(row.id, row);
  }
  return [...found.values()];
}

const local19 = (iso: string): string => iso.slice(0, 19);

function windowFor(sentAt: string, days: number, now: Date): { start: string; end: string } {
  const sent = new Date(sentAt);
  const endMs = Math.min(sent.getTime() + days * 24 * 60 * 60 * 1000, now.getTime());
  return { start: toJstString(sent), end: toJstString(new Date(Math.max(endMs, sent.getTime()))) };
}

interface BroadcastRow {
  id: string;
  title: string;
  line_account_id: string | null;
  target_type: string;
  sent_at: string | null;
  total_count: number;
  success_count: number;
  message_content: string;
}

async function trackedClicksFor(db: D1Database, b: BroadcastRow, days: number, now: Date): Promise<TrackedClicks> {
  const { start, end } = windowFor(b.sent_at ?? toJstString(now), days, now);
  const [from, to] = [local19(start), local19(end)];
  const links = await resolveLinks(db, b.message_content, b.line_account_id);
  const known = await db
    .prepare(`SELECT 1 AS x FROM messages_log WHERE broadcast_id = ? AND direction = 'outgoing' LIMIT 1`)
    .bind(b.id)
    .first<{ x: number }>();
  const recipientsKnown = Boolean(known);
  // 宛先が分かるときは、宛先の友だちのクリックだけを数える
  const friendFilter = recipientsKnown
    ? `lc.friend_id IN (SELECT friend_id FROM messages_log WHERE broadcast_id = ? AND direction = 'outgoing')`
    : '1 = 1';
  const counted = `lc.friend_id IS NOT NULL AND ${friendFilter}`;

  const perLink: TrackedClicksLink[] = [];
  let anonymousTotal = 0;
  let clicksTotal = 0;
  for (const link of links) {
    const binds: unknown[] = recipientsKnown ? [b.id, b.id] : [];
    const row = await db
      .prepare(
        `SELECT
           COUNT(CASE WHEN ${counted} THEN 1 END) AS clicks,
           COUNT(DISTINCT CASE WHEN ${counted} THEN lc.friend_id END) AS unique_friends,
           COUNT(CASE WHEN lc.friend_id IS NULL THEN 1 END) AS anonymous_clicks
         FROM link_clicks lc
         WHERE lc.tracked_link_id = ? AND lc.clicked_at >= ? AND lc.clicked_at < ?`,
      )
      .bind(...binds, link.id, from, to)
      .first<{ clicks: number; unique_friends: number; anonymous_clicks: number }>();
    const clicks = Number(row?.clicks ?? 0);
    const anonymousClicks = Number(row?.anonymous_clicks ?? 0);
    clicksTotal += clicks;
    anonymousTotal += anonymousClicks;
    perLink.push({ trackedLinkId: link.id, originalUrl: link.original_url, uniqueFriends: Number(row?.unique_friends ?? 0), clicks, anonymousClicks });
  }

  let uniqueFriends = 0;
  if (links.length > 0) {
    const placeholders = links.map(() => '?').join(', ');
    const row = await db
      .prepare(
        `SELECT COUNT(DISTINCT lc.friend_id) AS n FROM link_clicks lc
         WHERE lc.tracked_link_id IN (${placeholders}) AND lc.clicked_at >= ? AND lc.clicked_at < ? AND ${counted}`,
      )
      .bind(...links.map((l) => l.id), from, to, ...(recipientsKnown ? [b.id] : []))
      .first<{ n: number }>();
    uniqueFriends = Number(row?.n ?? 0);
  }

  let overlapsScenario = false;
  let overlapsOtherBroadcast = false;
  for (const link of links) {
    const needles = [link.original_url, ...(link.short_code ? [`/t/${link.short_code}`] : []), `/t/${link.id}`];
    for (const needle of needles) {
      if (!overlapsScenario) {
        const s = await db
          .prepare(
            `SELECT 1 AS x FROM scenario_steps ss JOIN scenarios sc ON sc.id = ss.scenario_id
             WHERE sc.is_active = 1 AND instr(ss.message_content, ?) > 0 LIMIT 1`,
          )
          .bind(needle)
          .first<{ x: number }>();
        overlapsScenario = Boolean(s);
      }
      if (!overlapsOtherBroadcast) {
        const o = await db
          .prepare(
            `SELECT 1 AS x FROM broadcasts
             WHERE id != ? AND status = 'sent' AND sent_at >= ? AND sent_at < ? AND instr(message_content, ?) > 0 LIMIT 1`,
          )
          .bind(b.id, from, to, needle)
          .first<{ x: number }>();
        overlapsOtherBroadcast = Boolean(o);
      }
    }
  }

  return {
    uniqueFriends,
    clicks: clicksTotal,
    anonymousClicks: anonymousTotal,
    windowStart: start,
    windowEnd: end,
    recipientsKnown,
    overlapsScenario,
    overlapsOtherBroadcast,
    links: perLink,
  };
}

async function insightFor(db: D1Database, broadcastId: string): Promise<DeliveryReportBroadcast['insight']> {
  const row = await db
    .prepare(
      `SELECT delivered, unique_impression, unique_click, status, fetched_at FROM broadcast_insights
       WHERE broadcast_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(broadcastId)
    .first<{ delivered: number | null; unique_impression: number | null; unique_click: number | null; status: string; fetched_at: string | null }>();
  if (!row) return null;
  return {
    delivered: row.delivered,
    uniqueImpression: row.unique_impression,
    uniqueClick: row.unique_click,
    status: row.status,
    fetchedAt: row.fetched_at,
  };
}

async function scenarioSendsBetween(db: D1Database, from: string, to: string, lineAccountId?: string): Promise<ScenarioSendCount[]> {
  const rows = await db
    .prepare(
      `SELECT sc.id AS scenario_id, sc.name AS scenario_name,
              COALESCE(ml.line_account_id, sc.line_account_id) AS line_account_id,
              COUNT(*) AS sent, COUNT(DISTINCT ml.friend_id) AS friends
       FROM messages_log ml
       JOIN scenario_steps ss ON ss.id = ml.scenario_step_id
       JOIN scenarios sc ON sc.id = ss.scenario_id
       WHERE ml.direction = 'outgoing'
         AND (ml.delivery_type IS NULL OR ml.delivery_type != 'test')
         AND ml.created_at >= ? AND ml.created_at < ?
         ${lineAccountId ? 'AND COALESCE(ml.line_account_id, sc.line_account_id) = ?' : ''}
       GROUP BY sc.id, COALESCE(ml.line_account_id, sc.line_account_id)
       ORDER BY sent DESC`,
    )
    .bind(from, to, ...(lineAccountId ? [lineAccountId] : []))
    .all<{ scenario_id: string; scenario_name: string; line_account_id: string | null; sent: number; friends: number }>();
  return (rows.results ?? []).map((r) => ({
    scenarioId: r.scenario_id,
    scenarioName: r.scenario_name,
    lineAccountId: r.line_account_id,
    sent: Number(r.sent),
    friends: Number(r.friends),
  }));
}

const BROADCAST_COLUMNS =
  'id, title, line_account_id, target_type, sent_at, total_count, success_count, message_content';

export async function getDeliveryReport(db: D1Database, query: DeliveryReportQuery): Promise<DeliveryReport> {
  const now = query.now ?? new Date();
  const days = query.clickWindowDays ?? DELIVERY_REPORT_DEFAULT_WINDOW_DAYS;
  let rows: BroadcastRow[];
  if (query.broadcastId) {
    const row = await db
      .prepare(`SELECT ${BROADCAST_COLUMNS} FROM broadcasts WHERE id = ? AND status = 'sent'`)
      .bind(query.broadcastId)
      .first<BroadcastRow>();
    rows = row ? [row] : [];
  } else {
    const res = await db
      .prepare(
        `SELECT ${BROADCAST_COLUMNS} FROM broadcasts
         WHERE status = 'sent' AND sent_at >= ? AND sent_at < ?
         ${query.lineAccountId ? 'AND line_account_id = ?' : ''}
         ORDER BY sent_at ASC LIMIT ${MAX_BROADCASTS}`,
      )
      .bind(query.from, query.to, ...(query.lineAccountId ? [query.lineAccountId] : []))
      .all<BroadcastRow>();
    rows = res.results ?? [];
  }

  const broadcasts: DeliveryReportBroadcast[] = [];
  for (const b of rows) {
    broadcasts.push({
      id: b.id,
      title: b.title,
      lineAccountId: b.line_account_id,
      targetType: b.target_type,
      sentAt: b.sent_at,
      totalCount: Number(b.total_count ?? 0),
      successCount: Number(b.success_count ?? 0),
      insight: await insightFor(db, b.id),
      trackedClicks: await trackedClicksFor(db, b, days, now),
    });
  }

  const scenarioSends = query.from && query.to ? await scenarioSendsBetween(db, query.from, query.to, query.lineAccountId) : [];
  return { from: query.from ?? null, to: query.to ?? null, clickWindowDays: days, broadcasts, scenarioSends };
}
