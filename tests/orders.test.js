const { v4: uuidv4 } = require('uuid');
const { app, request, getAdminToken, registerUser } = require('./setup');
const db = require('../src/database');

const ORDER_BODY = Object.freeze({
  recipientName: '測試收件人',
  recipientEmail: 'recipient@example.com',
  recipientAddress: '台北市測試路 123 號',
  shippingMethod: 'home_delivery',
  isRemoteArea: false,
  isExpress: false,
});

async function createProduct({ name, price, stock }) {
  const adminToken = await getAdminToken();
  const res = await request(app)
    .post('/api/admin/products')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ name, price, stock });
  return res.body.data.id;
}

async function addToCart(token, productId, quantity) {
  return request(app)
    .post('/api/cart')
    .set('Authorization', `Bearer ${token}`)
    .send({ productId, quantity });
}

function placeOrder(token, overrides = {}) {
  return request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${token}`)
    .send({ ...ORDER_BODY, ...overrides });
}

function getStock(productId) {
  return db.prepare('SELECT stock FROM products WHERE id = ?').get(productId).stock;
}

describe('Orders API', () => {
  let userToken;
  let productId;
  let productPrice;
  let orderId;

  beforeAll(async () => {
    // Register a user for order tests
    const { token } = await registerUser();
    userToken = token;

    // Get a product id
    const prodRes = await request(app).get('/api/products');
    productId = prodRes.body.data.products[0].id;
    productPrice = prodRes.body.data.products[0].price;

    // Add product to cart
    await request(app)
      .post('/api/cart')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ productId, quantity: 1 });
  });

  it('should create an order from cart', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        recipientName: '測試收件人',
        recipientEmail: 'recipient@example.com',
        recipientAddress: '台北市測試路 123 號',
        shippingMethod: 'convenience_store',
        isRemoteArea: true,
        isExpress: true,
      });

    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty('data');
    expect(res.body).toHaveProperty('error', null);
    expect(res.body).toHaveProperty('message');
    expect(res.body.data).toHaveProperty('id');
    expect(res.body.data).toHaveProperty('order_no');
    expect(res.body.data).toHaveProperty('subtotal', productPrice);
    expect(res.body.data).toHaveProperty(
      'shipping_fee',
      (productPrice >= 1500 ? 0 : 60) + 200 + 250
    );
    expect(res.body.data).toHaveProperty('shipping_method', 'convenience_store');
    expect(res.body.data).toHaveProperty('is_remote_area', true);
    expect(res.body.data).toHaveProperty('is_express', true);
    expect(res.body.data).toHaveProperty('total_amount');
    expect(res.body.data.total_amount).toBe(
      res.body.data.subtotal + res.body.data.shipping_fee
    );
    expect(res.body.data).toHaveProperty('status', 'pending');
    expect(res.body.data).toHaveProperty('items');
    expect(Array.isArray(res.body.data.items)).toBe(true);

    orderId = res.body.data.id;
  });

  it('should fail to create order with empty cart', async () => {
    // The cart was already cleared by the previous order
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        recipientName: '測試收件人',
        recipientEmail: 'recipient@example.com',
        recipientAddress: '台北市測試路 123 號',
        shippingMethod: 'home_delivery',
        isRemoteArea: false,
        isExpress: false,
      });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('data', null);
    expect(res.body).toHaveProperty('error', 'CART_EMPTY');
  });

  it('should fail to create order without auth', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        recipientName: '測試收件人',
        recipientEmail: 'recipient@example.com',
        recipientAddress: '台北市測試路 123 號',
      });

    expect(res.status).toBe(401);
    expect(res.body).toHaveProperty('error');
    expect(res.body.error).not.toBeNull();
  });

  it('should get order list', async () => {
    const res = await request(app)
      .get('/api/orders')
      .set('Authorization', `Bearer ${userToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('data');
    expect(res.body).toHaveProperty('error', null);
    expect(res.body.data).toHaveProperty('orders');
    expect(Array.isArray(res.body.data.orders)).toBe(true);
    expect(res.body.data.orders.length).toBeGreaterThan(0);
  });

  it('should get order detail', async () => {
    const res = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${userToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('data');
    expect(res.body).toHaveProperty('error', null);
    expect(res.body.data).toHaveProperty('id', orderId);
    expect(res.body.data).toHaveProperty('order_no');
    expect(res.body.data).toHaveProperty('subtotal', productPrice);
    expect(res.body.data).toHaveProperty('shipping_fee');
    expect(res.body.data).toHaveProperty('shipping_method', 'convenience_store');
    expect(res.body.data).toHaveProperty('is_remote_area', true);
    expect(res.body.data).toHaveProperty('is_express', true);
    expect(res.body.data.total_amount).toBe(
      res.body.data.subtotal + res.body.data.shipping_fee
    );
    expect(res.body.data).toHaveProperty('items');
    expect(Array.isArray(res.body.data.items)).toBe(true);
  });

  it('should return 404 for non-existent order', async () => {
    const res = await request(app)
      .get('/api/orders/non-existent-order-id')
      .set('Authorization', `Bearer ${userToken}`);

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty('data', null);
    expect(res.body).toHaveProperty('error', 'NOT_FOUND');
  });

  it('should reject non-string recipient fields', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        recipientName: { first: '測試' },
        recipientEmail: 'recipient@example.com',
        recipientAddress: '台北市測試路 123 號',
        shippingMethod: 'home_delivery',
        isRemoteArea: false,
        isExpress: false,
      });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('data', null);
    expect(res.body).toHaveProperty('error', 'VALIDATION_ERROR');
  });

  it('should hide mock payment outside the test environment', async () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const res = await request(app)
        .patch(`/api/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${userToken}`)
        .send({ action: 'success' });

      expect(res.status).toBe(404);
      expect(res.body).toHaveProperty('data', null);
      expect(res.body).toHaveProperty('error', 'NOT_FOUND');
    } finally {
      process.env.NODE_ENV = originalEnv;
    }
  });

  it('should mock payment once in the test environment', async () => {
    const res = await request(app)
      .patch(`/api/orders/${orderId}/pay`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ action: 'success' });

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('error', null);
    expect(res.body.data).toHaveProperty('status', 'paid');

    const again = await request(app)
      .patch(`/api/orders/${orderId}/pay`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ action: 'fail' });

    expect(again.status).toBe(400);
    expect(again.body).toHaveProperty('error', 'INVALID_STATUS');
  });

  describe('他人的訂單', () => {
    it('should return 404 when another member reads the order detail', async () => {
      const { token: otherToken } = await registerUser();

      const res = await request(app)
        .get(`/api/orders/${orderId}`)
        .set('Authorization', `Bearer ${otherToken}`);

      // 與「訂單不存在」同樣回 404，不洩漏該訂單是否存在，也不回傳任何訂單資料
      expect(res.status).toBe(404);
      expect(res.body).toHaveProperty('data', null);
      expect(res.body).toHaveProperty('error', 'NOT_FOUND');
    });

    it('should require authentication to read an order detail', async () => {
      const res = await request(app).get(`/api/orders/${orderId}`);

      expect(res.status).toBe(401);
      expect(res.body).toHaveProperty('data', null);
    });

    it('should return 404 when another member checks the payment of the order', async () => {
      const { token: otherToken } = await registerUser();

      const res = await request(app)
        .post(`/api/orders/${orderId}/check-payment`)
        .set('Authorization', `Bearer ${otherToken}`);

      expect(res.status).toBe(404);
      expect(res.body).toHaveProperty('error', 'NOT_FOUND');
    });

    it('should not list or mock-pay the order of another member', async () => {
      const { token: otherToken } = await registerUser();

      const list = await request(app)
        .get('/api/orders')
        .set('Authorization', `Bearer ${otherToken}`);
      expect(list.body.data.orders).toHaveLength(0);

      const pay = await request(app)
        .patch(`/api/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${otherToken}`)
        .send({ action: 'success' });
      expect(pay.status).toBe(404);
    });
  });

  describe('建單的信任邊界', () => {
    it('should reject order creation that only carries a guest session', async () => {
      const guestId = 'guest-order-' + Date.now();
      await request(app)
        .post('/api/cart')
        .set('X-Session-Id', guestId)
        .send({ productId, quantity: 1 });

      const res = await request(app)
        .post('/api/orders')
        .set('X-Session-Id', guestId)
        .send(ORDER_BODY);

      expect(res.status).toBe(401);
      expect(res.body).toHaveProperty('data', null);
    });

    it('should ignore amounts, status and owner supplied by the client', async () => {
      const { token, user } = await registerUser();
      await addToCart(token, productId, 1);

      const res = await placeOrder(token, {
        subtotal: 1,
        shippingFee: 0,
        totalAmount: 1,
        total_amount: 1,
        status: 'paid',
        user_id: 'someone-else',
        id: 'forged-order-id',
      });

      expect(res.status).toBe(201);
      const expectedShipping = productPrice >= 1500 ? 0 : 120;
      expect(res.body.data).toHaveProperty('subtotal', productPrice);
      expect(res.body.data).toHaveProperty('shipping_fee', expectedShipping);
      expect(res.body.data).toHaveProperty('total_amount', productPrice + expectedShipping);
      expect(res.body.data).toHaveProperty('status', 'pending');
      expect(res.body.data.id).not.toBe('forged-order-id');

      const stored = db.prepare('SELECT user_id, status FROM orders WHERE id = ?').get(res.body.data.id);
      expect(stored).toEqual({ user_id: user.id, status: 'pending' });
    });
  });

  describe('免運門檻（滿 1,500 元免基本運費）', () => {
    it.each([
      [1499, 120, 1619],
      [1500, 0, 1500],
      [1501, 0, 1501],
    ])('商品小計 %i 元：宅配運費 %i 元、總額 %i 元', async (price, expectedShipping, expectedTotal) => {
      const boundaryProductId = await createProduct({ name: `免運邊界 ${price}`, price, stock: 5 });
      const { token } = await registerUser();
      await addToCart(token, boundaryProductId, 1);

      const res = await placeOrder(token);

      expect(res.status).toBe(201);
      expect(res.body.data).toHaveProperty('subtotal', price);
      expect(res.body.data).toHaveProperty('shipping_fee', expectedShipping);
      expect(res.body.data).toHaveProperty('total_amount', expectedTotal);
    });

    it('免運時偏遠與急件附加費仍照收', async () => {
      const freeProductId = await createProduct({ name: '免運附加費', price: 1500, stock: 5 });
      const { token } = await registerUser();
      await addToCart(token, freeProductId, 1);

      const res = await placeOrder(token, { isRemoteArea: true, isExpress: true });

      expect(res.status).toBe(201);
      expect(res.body.data).toHaveProperty('shipping_fee', 450);
      expect(res.body.data).toHaveProperty('total_amount', 1950);
    });
  });

  describe('庫存邊界', () => {
    it('should allow buying exactly the remaining stock and then sell out', async () => {
      const limitedId = await createProduct({ name: '庫存剛好', price: 400, stock: 2 });
      const { token } = await registerUser();
      expect((await addToCart(token, limitedId, 2)).status).toBe(200);

      const res = await placeOrder(token);

      expect(res.status).toBe(201);
      expect(getStock(limitedId)).toBe(0);

      // 庫存為 0 之後，任何人都不能再加入購物車
      const { token: lateToken } = await registerUser();
      const late = await addToCart(lateToken, limitedId, 1);
      expect(late.status).toBe(400);
      expect(late.body).toHaveProperty('error', 'STOCK_INSUFFICIENT');
    });

    it('should reject adding more than the stock in one request or by repeated adds', async () => {
      const limitedId = await createProduct({ name: '庫存累加', price: 400, stock: 2 });
      const { token } = await registerUser();

      const tooMany = await addToCart(token, limitedId, 3);
      expect(tooMany.status).toBe(400);
      expect(tooMany.body).toHaveProperty('error', 'STOCK_INSUFFICIENT');

      expect((await addToCart(token, limitedId, 2)).status).toBe(200);
      const overflow = await addToCart(token, limitedId, 1);
      expect(overflow.status).toBe(400);
      expect(overflow.body).toHaveProperty('error', 'STOCK_INSUFFICIENT');
    });

    it('should refuse to order when stock dropped below the cart quantity', async () => {
      const limitedId = await createProduct({ name: '庫存被改少', price: 400, stock: 3 });
      const { token } = await registerUser();
      await addToCart(token, limitedId, 3);
      db.prepare('UPDATE products SET stock = 2 WHERE id = ?').run(limitedId);

      const res = await placeOrder(token);

      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error', 'STOCK_INSUFFICIENT');
      expect(getStock(limitedId)).toBe(2);
    });
  });

  describe('購物車內的非整數數量（舊版 PATCH 遺留資料）', () => {
    it.each([1.5, 0.5, 1e-300])('should refuse to create an order from quantity %s', async (badQuantity) => {
      const limitedId = await createProduct({ name: `非整數數量 ${badQuantity}`, price: 3980, stock: 15 });
      const { token, user } = await registerUser();
      // 舊版 API 會把這類數量存進資料庫，這裡直接寫入以模擬既有的髒資料
      db.prepare('INSERT INTO cart_items (id, user_id, product_id, quantity) VALUES (?, ?, ?, ?)')
        .run(uuidv4(), user.id, limitedId, badQuantity);

      const res = await placeOrder(token, { shippingMethod: 'convenience_store' });

      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('data', null);
      expect(res.body).toHaveProperty('error', 'VALIDATION_ERROR');
      expect(res.body.message).toContain(`非整數數量 ${badQuantity}`);

      // 沒有成立訂單、沒有動到庫存、購物車保持原樣讓使用者自行調整
      expect(db.prepare('SELECT COUNT(*) AS n FROM orders WHERE user_id = ?').get(user.id).n).toBe(0);
      expect(getStock(limitedId)).toBe(15);
      expect(db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?').get(user.id).n).toBe(1);
    });

    it('should recover once the member fixes the quantity', async () => {
      const limitedId = await createProduct({ name: '修正後可下單', price: 500, stock: 5 });
      const { token, user } = await registerUser();
      const itemId = uuidv4();
      db.prepare('INSERT INTO cart_items (id, user_id, product_id, quantity) VALUES (?, ?, ?, ?)')
        .run(itemId, user.id, limitedId, 1.5);

      expect((await placeOrder(token)).status).toBe(400);

      const fix = await request(app)
        .patch(`/api/cart/${itemId}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 2 });
      expect(fix.status).toBe(200);

      const res = await placeOrder(token);
      expect(res.status).toBe(201);
      expect(res.body.data).toHaveProperty('subtotal', 1000);
      expect(getStock(limitedId)).toBe(3);
    });
  });
});
