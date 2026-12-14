import { Hono } from 'hono';
import { getDeliveryReport, DELIVERY_REPORT_DEFAULT_WINDOW_DAYS } from '@line-crm/db';
import type { Env } from '../index.js';

/**
 * GET /api/delivery-report — 一斉配信ごとの送信数・LINE の数字・自前の計測リンクのクリックと、
 * 期間内のステップ配信の数。読み取りだけ (毎朝のレポート用)。
 *
 *   ?from=2026-12-13T00:00:00&to=2026-12-14T00:00:00[&lineAccountId=][&clickWindowDays=7]
 *   ?broadcastId=<id>[&clickWindowDays=7]
 *
 * from / to は JST の 'YYYY-MM-DDTHH:MM:SS' (from 以上 to 未満、最大31日)。
 * 集計の決まりは packages/db/src/delivery-report.ts の冒頭を参照。
 */
const deliveryReport = new Hono<Env>();

const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
const MAX_RANGE_MS = 31 * 24 * 60 * 60 * 1000;

function parseLocal(value: string): number {
  return new Date(`${value}+09:00`).getTime();
}

deliveryReport.get('/api/delivery-report', async (c) => {
  const broadcastId = c.req.query('broadcastId') || undefined;
  const from = c.req.query('from') || undefined;
  const to = c.req.query('to') || undefined;
  const lineAccountId = c.req.query('lineAccountId') || undefined;
  const rawWindow = c.req.query('clickWindowDays');
  const clickWindowDays = rawWindow === undefined ? DELIVERY_REPORT_DEFAULT_WINDOW_DAYS : Number(rawWindow);

  if (!Number.isInteger(clickWindowDays) || clickWindowDays < 1 || clickWindowDays > 30) {
    return c.json({ success: false, error: 'clickWindowDays must be an integer from 1 to 30' }, 400);
  }
  if (!broadcastId) {
    if (!from || !to || !LOCAL_DATETIME.test(from) || !LOCAL_DATETIME.test(to)) {
      return c.json({ success: false, error: 'from and to (YYYY-MM-DDTHH:MM:SS, JST) or broadcastId are required' }, 400);
    }
    const span = parseLocal(to) - parseLocal(from);
    if (!Number.isFinite(span) || span <= 0 || span > MAX_RANGE_MS) {
      return c.json({ success: false, error: 'to must be after from, within 31 days' }, 400);
    }
  }

  try {
    const data = await getDeliveryReport(c.env.DB, {
      broadcastId,
      from: broadcastId ? undefined : from,
      to: broadcastId ? undefined : to,
      lineAccountId,
      clickWindowDays,
    });
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/delivery-report error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { deliveryReport };
