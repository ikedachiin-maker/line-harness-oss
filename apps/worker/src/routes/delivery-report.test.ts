import { describe, it, expect, vi, beforeEach } from 'vitest';

// Route-level test for GET /api/delivery-report. The db layer is mocked; the
// aggregation itself is covered against SQLite in packages/db/test/delivery-report.test.ts.
const dbMocks = {
  // eager module-load deps (mirror other route tests)
  getLineAccounts: vi.fn().mockResolvedValue([]),
  getStaffByApiKey: vi.fn(),
  recoverStalledBroadcasts: vi.fn(),
  recoverStuckDeliveries: vi.fn(),
  // route deps
  getDeliveryReport: vi.fn(),
  DELIVERY_REPORT_DEFAULT_WINDOW_DAYS: 7,
};
vi.mock('@line-crm/db', () => dbMocks);

const worker = (await import('../index.js')).default;

const API_KEY = 'test-owner-key';
const env = {
  DB: {} as D1Database,
  LINE_LOGIN_CHANNEL_ID: '2000000000',
  API_KEY,
  WORKER_URL: 'https://worker.example.com',
} as unknown as import('../index.js').Env['Bindings'];

function call(path: string, token: string | null = API_KEY) {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return worker.fetch(
    new Request(`https://worker.example.com${path}`, { headers }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
  );
}

const REPORT = { from: '2026-12-13T00:00:00', to: '2026-12-14T00:00:00', clickWindowDays: 7, broadcasts: [], scenarioSends: [] };

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getLineAccounts.mockResolvedValue([]);
  dbMocks.getStaffByApiKey.mockResolvedValue(null);
  dbMocks.getDeliveryReport.mockResolvedValue(REPORT);
});

describe('GET /api/delivery-report', () => {
  it('requires an API key', async () => {
    const res = await call('/api/delivery-report?from=2026-12-13T00:00:00&to=2026-12-14T00:00:00', null);
    expect(res.status).toBe(401);
    expect(dbMocks.getDeliveryReport).not.toHaveBeenCalled();
  });

  it('returns the report for a JST range', async () => {
    const res = await call('/api/delivery-report?from=2026-12-13T00:00:00&to=2026-12-14T00:00:00&lineAccountId=acc-1&clickWindowDays=3');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: REPORT });
    expect(dbMocks.getDeliveryReport).toHaveBeenCalledWith(env.DB, {
      broadcastId: undefined,
      from: '2026-12-13T00:00:00',
      to: '2026-12-14T00:00:00',
      lineAccountId: 'acc-1',
      clickWindowDays: 3,
    });
  });

  it('accepts a single broadcastId with the default window', async () => {
    const res = await call('/api/delivery-report?broadcastId=b-1');
    expect(res.status).toBe(200);
    expect(dbMocks.getDeliveryReport).toHaveBeenCalledWith(env.DB, expect.objectContaining({ broadcastId: 'b-1', from: undefined, to: undefined, clickWindowDays: 7 }));
  });

  it('works with a staff-role key (the harness hub uses one)', async () => {
    dbMocks.getStaffByApiKey.mockResolvedValue({ id: 's1', name: 'harness-hub', role: 'staff', is_active: 1 });
    const res = await call('/api/delivery-report?broadcastId=b-1', 'staff-key');
    expect(res.status).toBe(200);
  });

  it.each([
    ['', 'no range and no broadcastId'],
    ['?from=2026-12-13&to=2026-12-14', 'date without time'],
    ['?from=2026-12-13T00:00:00+09:00&to=2026-12-14T00:00:00', 'offset in the value'],
    ['?from=2026-12-14T00:00:00&to=2026-12-13T00:00:00', 'reversed range'],
    ['?from=2026-11-01T00:00:00&to=2026-12-14T00:00:00', 'longer than 31 days'],
    ['?broadcastId=b-1&clickWindowDays=0', 'window too small'],
    ['?broadcastId=b-1&clickWindowDays=31', 'window too large'],
    ['?broadcastId=b-1&clickWindowDays=2.5', 'non-integer window'],
  ])('rejects bad input (%s: %s)', async (query) => {
    const res = await call(`/api/delivery-report${query}`);
    expect(res.status).toBe(400);
    expect(dbMocks.getDeliveryReport).not.toHaveBeenCalled();
  });

  it('hides internal errors', async () => {
    dbMocks.getDeliveryReport.mockRejectedValue(new Error('D1 exploded with secrets'));
    const res = await call('/api/delivery-report?broadcastId=b-1');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('secrets');
  });
});
