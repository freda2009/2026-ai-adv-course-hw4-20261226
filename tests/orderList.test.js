const { request, app, registerUser } = require('./setup');
const db = require('../src/database');
const { parseOrderListQuery } = require('../src/utils/orderListQuery');

describe('parseOrderListQuery', () => {
  it('沒有參數時使用預設值', () => {
    expect(parseOrderListQuery({})).toEqual({ status: null, page: 1, limit: 10, offset: 0 });
  });

  it.each([
    [{ limit: '49' }, 49],
    [{ limit: '50' }, 50],
    [{ limit: '51' }, 50]
  ])('limit 上限 %o → %i', (query, limit) => {
    expect(parseOrderListQuery(query).limit).toBe(limit);
  });

  it('offset 依裁切後的 limit 計算', () => {
    expect(parseOrderListQuery({ page: '3', limit: '100' }).offset).toBe(100);
  });

  it.each([
    { status: '' },
    { status: 'PAID' },
    { status: ['paid', 'pending'] },
    { page: '' },
    { page: '1.5' },
    { page: 'abc' },
    { page: ['1', '2'] },
    { page: '999999999999999999999' },
    { limit: '0' },
    { limit: '1e2' }
  ])('拒絕 %o', (query) => {
    expect(parseOrderListQuery(query).errorMessage).toEqual(expect.any(String));
  });
});

describe('GET /api/orders 分頁與篩選', () => {
  let token;
  let userId;

  function insertOrder(id, ownerId, status, createdAt) {
    db.prepare(
      `INSERT INTO orders (id, order_no, user_id, recipient_name, recipient_email, recipient_address,
                           subtotal, total_amount, status, created_at)
       VALUES (?, ?, ?, '甲', 'a@example.com', '台北市', 100, 100, ?, ?)`
    ).run(id, `NO-${id}`, ownerId, status, createdAt);
  }

  const list = (query = '') => request(app)
    .get(`/api/orders${query}`)
    .set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    ({ token, user: { id: userId } } = await registerUser());
    const other = await registerUser();
    // 三筆建立時間完全相同，用來確認分頁順序固定
    for (const id of ['list-a', 'list-b', 'list-c']) {
      insertOrder(id, userId, 'pending', '2026-01-01 00:00:00');
    }
    insertOrder('list-failed', userId, 'failed', '2026-01-02 00:00:00');
    insertOrder('list-other', other.user.id, 'failed', '2026-01-03 00:00:00');
  });

  it('同秒建立的訂單逐頁取回不重複、不遺漏', async () => {
    const ids = [];
    for (let page = 1; page <= 4; page++) {
      const res = await list(`?limit=1&page=${page}`);
      ids.push(res.body.data.orders[0].id);
    }
    expect(ids).toEqual(['list-failed', 'list-c', 'list-b', 'list-a']);
  });

  it('status=failed 只含自己的訂單', async () => {
    const res = await list('?status=failed');
    expect(res.body.data.orders.map(order => order.id)).toEqual(['list-failed']);
    expect(res.body.data.pagination).toEqual({ total: 1, page: 1, limit: 10, totalPages: 1 });
  });

  it('超出最後一頁時回傳空陣列並保留總數', async () => {
    const res = await list('?page=9');
    expect(res.status).toBe(200);
    expect(res.body.data.orders).toEqual([]);
    expect(res.body.data.pagination).toEqual({ total: 4, page: 9, limit: 10, totalPages: 1 });
  });

  it('沒有符合的訂單時 totalPages 為 0', async () => {
    const res = await list('?status=paid');
    expect(res.body.data.pagination).toEqual({ total: 0, page: 1, limit: 10, totalPages: 0 });
  });

  it('不合法參數回 400 VALIDATION_ERROR', async () => {
    const res = await list('?page=999999999999999999999');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ data: null, error: 'VALIDATION_ERROR' });
  });
});
