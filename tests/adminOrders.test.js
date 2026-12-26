const { app, request, getAdminToken, registerUser } = require('./setup');

describe('Admin Orders API', () => {
  let adminToken;
  let orderId;      // 維持 pending
  let paidOrderId;  // 已模擬付款，狀態為 paid

  async function placeOrder(token, productId) {
    await request(app)
      .post('/api/cart')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId, quantity: 1 });

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recipientName: '管理員測試收件人',
        recipientEmail: 'admin-test@example.com',
        recipientAddress: '台北市管理員測試路 456 號',
        shippingMethod: 'home_delivery',
        isRemoteArea: false,
        isExpress: false,
      });

    return orderRes.body.data.id;
  }

  beforeAll(async () => {
    adminToken = await getAdminToken();

    const prodRes = await request(app).get('/api/products');
    const productId = prodRes.body.data.products[0].id;

    // 兩筆訂單、兩種狀態，狀態篩選才有東西可以區分
    const { token: pendingUserToken } = await registerUser();
    orderId = await placeOrder(pendingUserToken, productId);

    const { token: paidUserToken } = await registerUser();
    paidOrderId = await placeOrder(paidUserToken, productId);
    await request(app)
      .patch(`/api/orders/${paidOrderId}/pay`)
      .set('Authorization', `Bearer ${paidUserToken}`)
      .send({ action: 'success' });
  });

  it('should get admin order list', async () => {
    const res = await request(app)
      .get('/api/admin/orders')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('data');
    expect(res.body).toHaveProperty('error', null);
    expect(res.body).toHaveProperty('message');
    expect(res.body.data).toHaveProperty('orders');
    expect(res.body.data).toHaveProperty('pagination');
    expect(Array.isArray(res.body.data.orders)).toBe(true);
    expect(res.body.data.orders.length).toBeGreaterThan(0);
  });

  it('should filter orders by status', async () => {
    const pendingRes = await request(app)
      .get('/api/admin/orders?status=pending')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(pendingRes.status).toBe(200);
    const pendingIds = pendingRes.body.data.orders.map(order => order.id);
    expect(pendingIds).toContain(orderId);
    expect(pendingIds).not.toContain(paidOrderId);
    expect(pendingRes.body.data.orders.every(order => order.status === 'pending')).toBe(true);

    const paidRes = await request(app)
      .get('/api/admin/orders?status=paid')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(paidRes.status).toBe(200);
    const paidIds = paidRes.body.data.orders.map(order => order.id);
    expect(paidIds).toContain(paidOrderId);
    expect(paidIds).not.toContain(orderId);
    expect(paidRes.body.data.orders.every(order => order.status === 'paid')).toBe(true);
  });

  it('should get admin order detail', async () => {
    const res = await request(app)
      .get(`/api/admin/orders/${orderId}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('data');
    expect(res.body).toHaveProperty('error', null);
    expect(res.body.data).toHaveProperty('id', orderId);
    expect(res.body.data).toHaveProperty('order_no');
    expect(res.body.data).toHaveProperty('subtotal');
    expect(res.body.data).toHaveProperty('shipping_fee');
    expect(res.body.data).toHaveProperty('shipping_method', 'home_delivery');
    expect(res.body.data.total_amount).toBe(
      res.body.data.subtotal + res.body.data.shipping_fee
    );
    expect(res.body.data).toHaveProperty('items');
    expect(res.body.data).toHaveProperty('user');
    expect(Array.isArray(res.body.data.items)).toBe(true);
  });

  it('should deny access to regular user', async () => {
    const { token } = await registerUser();
    const res = await request(app)
      .get('/api/admin/orders')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body).toHaveProperty('error');
    expect(res.body.error).not.toBeNull();
  });

  it('should deny a regular user from reading an admin order detail', async () => {
    const { token } = await registerUser();
    const res = await request(app)
      .get(`/api/admin/orders/${orderId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body).toHaveProperty('data', null);
  });

  it('should require authentication for the admin order endpoints', async () => {
    const list = await request(app).get('/api/admin/orders');
    expect(list.status).toBe(401);
    expect(list.body).toHaveProperty('data', null);

    const detail = await request(app).get(`/api/admin/orders/${orderId}`);
    expect(detail.status).toBe(401);
    expect(detail.body).toHaveProperty('data', null);
  });
});
