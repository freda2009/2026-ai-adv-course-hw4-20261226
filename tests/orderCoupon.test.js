const { app, request, getAdminToken, registerUser } = require('./setup');
const db = require('../src/database');

const ORDER_BODY = Object.freeze({
  recipientName: '優惠碼測試收件人',
  recipientEmail: 'coupon@example.com',
  recipientAddress: '台北市優惠碼測試路 1 號',
  shippingMethod: 'home_delivery',
  isRemoteArea: false,
  isExpress: false,
});

async function createProduct(price, stock = 10) {
  const adminToken = await getAdminToken();
  const res = await request(app)
    .post('/api/admin/products')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ name: `優惠碼商品 ${price}`, price, stock });
  return res.body.data.id;
}

async function memberWithCart(price, quantity = 1, stock = 10) {
  const productId = await createProduct(price, stock);
  const { token, user } = await registerUser();
  await request(app)
    .post('/api/cart')
    .set('Authorization', `Bearer ${token}`)
    .send({ productId, quantity });
  return { token, user, productId };
}

function placeOrder(token, overrides = {}) {
  return request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${token}`)
    .send({ ...ORDER_BODY, ...overrides });
}

const stockOf = productId => db.prepare('SELECT stock FROM products WHERE id = ?').get(productId).stock;
const ordersOf = userId => db.prepare('SELECT COUNT(*) AS n FROM orders WHERE user_id = ?').get(userId).n;
const cartCountOf = userId => db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?').get(userId).n;

describe('Order coupon API', () => {
  describe('套用優惠碼', () => {
    it('未使用優惠碼：discount 為 0、coupon_code 為 null，其餘金額與原本相同', async () => {
      const { token } = await memberWithCart(800);

      const res = await placeOrder(token);

      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        subtotal: 800,
        discount: 0,
        coupon_code: null,
        shipping_fee: 120,
        total_amount: 920,
      });
    });

    it.each([
      ['FLOWER100', 800, { discount: 100, shipping_fee: 120, total_amount: 820 }],
      ['SPRING10', 1000, { discount: 100, shipping_fee: 120, total_amount: 1020 }],
      ['SPRING10', 1234, { discount: 123, shipping_fee: 120, total_amount: 1231 }],
      ['SPRING10', 3500, { discount: 300, shipping_fee: 0, total_amount: 3200 }],
    ])('%s、小計 %i 元：折扣與總額正確', async (couponCode, subtotal, expected) => {
      const { token } = await memberWithCart(subtotal);

      const res = await placeOrder(token, { couponCode });

      expect(res.status).toBe(201);
      expect(res.body.error).toBeNull();
      expect(res.body.data).toMatchObject({ subtotal, coupon_code: couponCode, ...expected });
      // 訂單總額 = 商品小計 - 折扣 + 運費
      expect(res.body.data.total_amount).toBe(
        res.body.data.subtotal - res.body.data.discount + res.body.data.shipping_fee
      );
    });

    it('優惠碼不分大小寫，並以大寫記錄', async () => {
      const { token } = await memberWithCart(800);

      const res = await placeOrder(token, { couponCode: ' flower100 ' });

      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ coupon_code: 'FLOWER100', discount: 100 });
    });

    it('空字串或只有空白視為沒有使用優惠碼', async () => {
      for (const couponCode of ['', '   ', null]) {
        const { token } = await memberWithCart(800);

        const res = await placeOrder(token, { couponCode });

        expect(res.status, JSON.stringify(couponCode)).toBe(201);
        expect(res.body.data).toMatchObject({ discount: 0, coupon_code: null, total_amount: 920 });
      }
    });

    it('有優惠碼但折扣四捨五入為 0 時仍可下單，並記錄優惠碼', async () => {
      const { token } = await memberWithCart(4);

      const res = await placeOrder(token, { couponCode: 'SPRING10' });

      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ coupon_code: 'SPRING10', discount: 0, total_amount: 124 });
    });
  });

  describe('免運門檻以折扣後的商品小計判斷', () => {
    it.each([
      [1550, 1450, 120],  // 折扣後 1,450 < 1,500，仍收運費
      [1599, 1499, 120],  // 折扣後差 1 元
      [1600, 1500, 0],    // 折扣後剛好 1,500，免基本運費
      [1700, 1600, 0],
    ])('FLOWER100、小計 %i 元：折扣後 %i 元，運費 %i 元', async (subtotal, discounted, shippingFee) => {
      const { token } = await memberWithCart(subtotal);

      const res = await placeOrder(token, { couponCode: 'FLOWER100' });

      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        subtotal,
        discount: 100,
        shipping_fee: shippingFee,
        total_amount: discounted + shippingFee,
      });
    });

    it('折抵後掉到門檻以下就要收運費：SPRING10、小計 1,500 元折 150 元，折扣後 1,350 元', async () => {
      const { token } = await memberWithCart(1500);

      const withoutCoupon = await placeOrder(token);
      expect(withoutCoupon.body.data).toMatchObject({ shipping_fee: 0, total_amount: 1500 });

      const { token: token2 } = await memberWithCart(1500);
      const withCoupon = await placeOrder(token2, { couponCode: 'SPRING10' });
      expect(withCoupon.body.data).toMatchObject({ discount: 150, shipping_fee: 120, total_amount: 1470 });
    });

    it('優惠只折抵商品小計，不折抵運費與附加費', async () => {
      const { token } = await memberWithCart(800);

      const res = await placeOrder(token, {
        couponCode: 'FLOWER100',
        shippingMethod: 'convenience_store',
        isRemoteArea: true,
        isExpress: true,
      });

      // 700 + 超商 60 + 偏遠 200 + 急件 250
      expect(res.body.data).toMatchObject({ discount: 100, shipping_fee: 510, total_amount: 1210 });
    });
  });

  describe('無法使用的優惠碼：不建立訂單、不扣庫存、不清空購物車', () => {
    it.each([
      ['不存在的優惠碼', 'NOT-A-COUPON', 1000, 'COUPON_INVALID'],
      ['已失效的優惠碼', 'SUMMER50', 1000, 'COUPON_EXPIRED'],
      ['小寫的已失效優惠碼', 'summer50', 1000, 'COUPON_EXPIRED'],
      ['FLOWER100 小計 799 元', 'FLOWER100', 799, 'COUPON_MIN_SUBTOTAL'],
      ['FLOWER100 小計 1 元', 'FLOWER100', 1, 'COUPON_MIN_SUBTOTAL'],
    ])('%s 回傳 400 %s', async (_label, couponCode, subtotal, errorCode) => {
      const { token, user, productId } = await memberWithCart(subtotal);

      const res = await placeOrder(token, { couponCode });

      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('data', null);
      expect(res.body).toHaveProperty('error', errorCode);
      expect(typeof res.body.message).toBe('string');
      expect(ordersOf(user.id)).toBe(0);
      expect(stockOf(productId)).toBe(10);
      expect(cartCountOf(user.id)).toBe(1);
    });

    it.each([
      ['數字', 100],
      ['布林', true],
      ['物件', { code: 'FLOWER100' }],
      ['陣列', ['FLOWER100']],
    ])('couponCode 型別錯誤（%s）回傳 400 VALIDATION_ERROR', async (_label, couponCode) => {
      const { token, user, productId } = await memberWithCart(1000);

      const res = await placeOrder(token, { couponCode });

      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('data', null);
      expect(res.body).toHaveProperty('error', 'VALIDATION_ERROR');
      expect(ordersOf(user.id)).toBe(0);
      expect(stockOf(productId)).toBe(10);
      expect(cartCountOf(user.id)).toBe(1);
    });

    it('優惠碼失敗後修正重送，同一個購物車可以成功下單', async () => {
      const { token, user, productId } = await memberWithCart(800, 2, 5);

      const bad = await placeOrder(token, { couponCode: 'SUMMER50' });
      expect(bad.status).toBe(400);

      const good = await placeOrder(token, { couponCode: 'FLOWER100' });
      expect(good.status).toBe(201);
      // 小計 1,600、折扣後 1,500，免運
      expect(good.body.data).toMatchObject({ subtotal: 1600, discount: 100, shipping_fee: 0, total_amount: 1500 });
      expect(ordersOf(user.id)).toBe(1);
      expect(stockOf(productId)).toBe(3);
      expect(cartCountOf(user.id)).toBe(0);
    });

    it('購物車為空時仍以 CART_EMPTY 回報，不因優惠碼而改變', async () => {
      const { token } = await registerUser();

      const res = await placeOrder(token, { couponCode: 'FLOWER100' });

      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error', 'CART_EMPTY');
    });
  });

  describe('訂單會記錄優惠碼與折扣', () => {
    it('GET /api/orders/:id 回傳 coupon_code、discount 與折扣後的總額', async () => {
      const { token } = await memberWithCart(800);
      const created = await placeOrder(token, { couponCode: 'flower100' });

      const detail = await request(app)
        .get(`/api/orders/${created.body.data.id}`)
        .set('Authorization', `Bearer ${token}`);

      expect(detail.status).toBe(200);
      expect(detail.body.data).toMatchObject({
        subtotal: 800,
        coupon_code: 'FLOWER100',
        discount: 100,
        shipping_fee: 120,
        total_amount: 820,
      });
    });

    it('未使用優惠碼的訂單詳情也有 discount: 0 與 coupon_code: null', async () => {
      const { token } = await memberWithCart(800);
      const created = await placeOrder(token);

      const detail = await request(app)
        .get(`/api/orders/${created.body.data.id}`)
        .set('Authorization', `Bearer ${token}`);

      expect(detail.body.data).toMatchObject({ discount: 0, coupon_code: null, total_amount: 920 });
    });

    it('訂單列表也包含 discount 與 coupon_code', async () => {
      const { token } = await memberWithCart(800);
      await placeOrder(token, { couponCode: 'FLOWER100' });

      const list = await request(app).get('/api/orders').set('Authorization', `Bearer ${token}`);

      expect(list.body.data.orders).toHaveLength(1);
      expect(list.body.data.orders[0]).toMatchObject({ discount: 100, coupon_code: 'FLOWER100', total_amount: 820 });
    });

    it('後台訂單詳情可看到優惠碼與折扣', async () => {
      const { token } = await memberWithCart(800);
      const created = await placeOrder(token, { couponCode: 'FLOWER100' });
      const adminToken = await getAdminToken();

      const detail = await request(app)
        .get(`/api/admin/orders/${created.body.data.id}`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(detail.status).toBe(200);
      expect(detail.body.data).toMatchObject({ coupon_code: 'FLOWER100', discount: 100, total_amount: 820 });
    });

    it('優惠碼折扣是下單當下的快照，之後商品調價不影響已成立的訂單', async () => {
      const { token, productId } = await memberWithCart(800);
      const created = await placeOrder(token, { couponCode: 'FLOWER100' });
      const adminToken = await getAdminToken();
      await request(app)
        .put(`/api/admin/products/${productId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ price: 5000 });

      const detail = await request(app)
        .get(`/api/orders/${created.body.data.id}`)
        .set('Authorization', `Bearer ${token}`);

      expect(detail.body.data).toMatchObject({ subtotal: 800, discount: 100, total_amount: 820 });
    });
  });

  describe('信任邊界', () => {
    it('客戶端不能自行傳入折扣或總額，優惠碼以外的欄位一律忽略', async () => {
      const { token } = await memberWithCart(1000);

      const res = await placeOrder(token, {
        discount: 999,
        coupon_code: 'FLOWER100',
        totalAmount: 1,
        total_amount: 1,
      });

      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ discount: 0, coupon_code: null, total_amount: 1120 });
    });

    it('折扣依資料庫價格計算，而不是客戶端宣稱的小計', async () => {
      const { token } = await memberWithCart(799);

      const res = await placeOrder(token, { couponCode: 'FLOWER100', subtotal: 800 });

      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error', 'COUPON_MIN_SUBTOTAL');
    });
  });
});
