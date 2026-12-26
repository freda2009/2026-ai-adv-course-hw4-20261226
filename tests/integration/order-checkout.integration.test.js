const request = require('supertest');
const app = require('../setup/testServer');
const {
  ECPAY_CONFIG,
  generateCheckMacValue,
  verifyCheckMacValue
} = require('../../src/utils/ecpay');
const { calculateShipping } = require('../../src/utils/shipping');
const { createOrderFromCart, getCheckoutItems } = require('../../src/services/orderService');
const {
  db,
  resetDatabase,
  createProduct,
  getMainDatabaseInfo
} = require('./helpers');

const ORDER_PAYLOAD = {
  recipientName: '整合測試收件人',
  recipientEmail: 'recipient.integration@example.com',
  recipientAddress: '台北市信義區測試路 100 號',
  shippingMethod: 'convenience_store',
  isRemoteArea: true,
  isExpress: true
};

function expectEnvelope(response, status) {
  expect(response.status).toBe(status);
  expect(response.body).toHaveProperty('data');
  expect(response.body).toHaveProperty('error');
  expect(response.body).toHaveProperty('message');
}

async function registerMember(email = 'integration-member@example.com') {
  const response = await request(app)
    .post('/api/auth/register')
    .send({
      email,
      password: 'password123',
      name: '整合測試會員'
    });

  expectEnvelope(response, 201);
  expect(response.body.error).toBeNull();
  return response.body.data;
}

async function addProductToCart(token, productId, quantity) {
  const response = await request(app)
    .post('/api/cart')
    .set('Authorization', `Bearer ${token}`)
    .send({ productId, quantity });

  expectEnvelope(response, 200);
  expect(response.body.error).toBeNull();
  return response.body.data;
}

async function createPendingOrder(product, email = 'payment-member@example.com') {
  const member = await registerMember(email);
  await addProductToCart(member.token, product.id, 2);

  const response = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${member.token}`)
    .send(ORDER_PAYLOAD);

  expectEnvelope(response, 201);
  return {
    token: member.token,
    user: member.user,
    order: response.body.data
  };
}

// Build a QueryTradeInfo response body signed like ECPay does
function signedTradeInfo(params) {
  const signed = {
    ...params,
    CheckMacValue: generateCheckMacValue(params, ECPAY_CONFIG.hashKey, ECPAY_CONFIG.hashIV)
  };
  return new URLSearchParams(signed).toString();
}

function decodeHtmlAttribute(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseHiddenInputs(html) {
  const params = {};
  const pattern = /<input type="hidden" name="([^"]+)" value="([^"]*)">/g;
  for (const match of html.matchAll(pattern)) {
    params[match[1]] = decodeHtmlAttribute(match[2]);
  }
  return params;
}

describe('Order checkout integration flow', () => {
  let primaryProduct;

  beforeEach(() => {
    resetDatabase();
    primaryProduct = createProduct();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetDatabase();
  });

  afterAll(() => {
    db.close();
  });

  it('uses an isolated in-memory SQLite database', () => {
    const mainDatabase = getMainDatabaseInfo();

    expect(mainDatabase).toBeDefined();
    expect(mainDatabase.file).toBe('');
  });

  it('renders the cart and checkout entry points used by the frontend', async () => {
    const cartPage = await request(app).get('/cart');
    expect(cartPage.status).toBe(200);
    expect(cartPage.type).toBe('text/html');
    expect(cartPage.text).toContain('購物車');

    const checkoutPage = await request(app).get('/checkout');
    expect(checkoutPage.status).toBe(200);
    expect(checkoutPage.type).toBe('text/html');
    expect(checkoutPage.text).toContain('value="home_delivery"');
    expect(checkoutPage.text).toContain('value="convenience_store"');
    expect(checkoutPage.text).toContain('form.isRemoteArea');
    expect(checkoutPage.text).toContain('form.isExpress');

    const checkoutScript = await request(app).get('/js/pages/checkout.js');
    expect(checkoutScript.status).toBe(200);
    expect(checkoutScript.type).toMatch(/javascript/);
    expect(checkoutScript.text).toContain("apiFetch('/api/orders'");
    expect(checkoutScript.text).toContain('shippingMethod');
  });

  it('creates a member, cart, shipping order and persists every expected state change', async () => {
    const registerResponse = await request(app)
      .post('/api/auth/register')
      .send({
        email: 'complete-flow@example.com',
        password: 'password123',
        name: '完整流程會員'
      });

    expectEnvelope(registerResponse, 201);
    expect(registerResponse.body.error).toBeNull();
    expect(registerResponse.body.data.token).toEqual(expect.any(String));
    const { token, user } = registerResponse.body.data;

    const productResponse = await request(app).get('/api/products?page=1&limit=100');
    expectEnvelope(productResponse, 200);
    expect(productResponse.body.error).toBeNull();
    expect(productResponse.body.data.products).toHaveLength(1);
    expect(productResponse.body.data.products[0]).toMatchObject({
      id: primaryProduct.id,
      price: 700,
      stock: 10
    });

    const cartResponse = await request(app)
      .post('/api/cart')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId: primaryProduct.id, quantity: 2 });

    expectEnvelope(cartResponse, 200);
    expect(cartResponse.body.error).toBeNull();
    expect(cartResponse.body.data).toMatchObject({
      product_id: primaryProduct.id,
      quantity: 2
    });

    const orderResponse = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .send(ORDER_PAYLOAD);

    expectEnvelope(orderResponse, 201);
    expect(orderResponse.body.error).toBeNull();
    expect(orderResponse.body.data).toMatchObject({
      subtotal: 1400,
      shipping_fee: 510,
      shipping_method: 'convenience_store',
      is_remote_area: true,
      is_express: true,
      total_amount: 1910,
      status: 'pending'
    });
    expect(orderResponse.body.data.items).toEqual([
      {
        product_name: primaryProduct.name,
        product_price: 700,
        quantity: 2
      }
    ]);

    const orderId = orderResponse.body.data.id;
    const storedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    expect(storedOrder).toMatchObject({
      user_id: user.id,
      recipient_name: ORDER_PAYLOAD.recipientName,
      recipient_email: ORDER_PAYLOAD.recipientEmail,
      recipient_address: ORDER_PAYLOAD.recipientAddress,
      subtotal: 1400,
      shipping_fee: 510,
      shipping_method: 'convenience_store',
      is_remote_area: 1,
      is_express: 1,
      total_amount: 1910,
      status: 'pending'
    });
    expect(storedOrder.merchant_trade_no).toMatch(/^ORD\d{8}[A-F0-9]{5}$/);

    const storedItems = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId);
    expect(storedItems).toHaveLength(1);
    expect(storedItems[0]).toMatchObject({
      product_id: primaryProduct.id,
      product_name: primaryProduct.name,
      product_price: 700,
      quantity: 2
    });

    const storedProduct = db.prepare('SELECT stock FROM products WHERE id = ?').get(primaryProduct.id);
    expect(storedProduct.stock).toBe(8);

    const cartCount = db.prepare(
      'SELECT COUNT(*) AS count FROM cart_items WHERE user_id = ?'
    ).get(user.id);
    expect(cartCount.count).toBe(0);

    const detailResponse = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${token}`);
    expectEnvelope(detailResponse, 200);
    expect(detailResponse.body.data).toMatchObject({
      id: orderId,
      subtotal: 1400,
      shipping_fee: 510,
      total_amount: 1910
    });
    expect(detailResponse.body.data.items).toHaveLength(1);
  });

  it('does not create an order or deduct stock when current stock is insufficient', async () => {
    const member = await registerMember('insufficient-stock@example.com');
    await addProductToCart(member.token, primaryProduct.id, 3);

    db.prepare('UPDATE products SET stock = 1 WHERE id = ?').run(primaryProduct.id);

    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${member.token}`)
      .send(ORDER_PAYLOAD);

    expectEnvelope(response, 400);
    expect(response.body.data).toBeNull();
    expect(response.body.error).toBe('STOCK_INSUFFICIENT');
    expect(db.prepare('SELECT COUNT(*) AS count FROM orders').get().count).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS count FROM order_items').get().count).toBe(0);
    expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(primaryProduct.id).stock).toBe(1);

    const cartItem = db.prepare(
      'SELECT quantity FROM cart_items WHERE user_id = ? AND product_id = ?'
    ).get(member.user.id, primaryProduct.id);
    expect(cartItem.quantity).toBe(3);
  });

  it('rolls back the entire transaction when an order item insert fails midway', async () => {
    const secondProduct = createProduct({
      name: '回滾測試花束',
      price: 300,
      stock: 6
    });
    const member = await registerMember('rollback@example.com');
    await addProductToCart(member.token, primaryProduct.id, 2);
    await addProductToCart(member.token, secondProduct.id, 1);

    db.exec(`
      CREATE TRIGGER integration_fail_second_order_item
      BEFORE INSERT ON order_items
      WHEN (SELECT COUNT(*) FROM order_items WHERE order_id = NEW.order_id) >= 1
      BEGIN
        SELECT RAISE(ABORT, 'forced integration rollback');
      END;
    `);

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${member.token}`)
      .send(ORDER_PAYLOAD);

    expectEnvelope(response, 500);
    expect(response.body).toEqual({
      data: null,
      error: 'INTERNAL_ERROR',
      message: '伺服器內部錯誤'
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM orders').get().count).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS count FROM order_items').get().count).toBe(0);
    expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(primaryProduct.id).stock).toBe(10);
    expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(secondProduct.id).stock).toBe(6);
    expect(db.prepare(
      'SELECT COUNT(*) AS count FROM cart_items WHERE user_id = ?'
    ).get(member.user.id).count).toBe(2);
  });

  it('builds a valid ECPay staging form with the persisted order total', async () => {
    const { order } = await createPendingOrder(primaryProduct, 'ecpay-form@example.com');
    const response = await request(app).get(`/ecpay/payment/${order.id}`);

    expect(response.status).toBe(200);
    expect(response.type).toBe('text/html');
    expect(response.text).toContain(`action="${ECPAY_CONFIG.aioCheckOutUrl}"`);

    const params = parseHiddenInputs(response.text);
    expect(params).toMatchObject({
      MerchantID: ECPAY_CONFIG.merchantId,
      MerchantTradeNo: order.order_no.replace(/-/g, ''),
      TotalAmount: '1910',
      ItemName: `${primaryProduct.name} x2`,
      ReturnURL: 'http://localhost:3001/ecpay/notify',
      ClientBackURL: `http://localhost:3001/orders/${order.id}?payment=pending`,
      ChoosePayment: 'ALL',
      EncryptType: '1'
    });
    expect(params.CheckMacValue).toMatch(/^[A-F0-9]{64}$/);
    expect(verifyCheckMacValue(
      params,
      ECPAY_CONFIG.hashKey,
      ECPAY_CONFIG.hashIV
    )).toBe(true);
  });

  it('marks the order paid after a successful mocked QueryTradeInfo response', async () => {
    const { token, order } = await createPendingOrder(primaryProduct, 'ecpay-paid@example.com');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => signedTradeInfo({
        MerchantID: ECPAY_CONFIG.merchantId,
        MerchantTradeNo: order.order_no.replace(/-/g, ''),
        TradeAmt: String(order.total_amount),
        TradeStatus: '1'
      })
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .post(`/api/orders/${order.id}/check-payment`)
      .set('Authorization', `Bearer ${token}`);

    expectEnvelope(response, 200);
    expect(response.body.error).toBeNull();
    expect(response.body.data.status).toBe('paid');
    expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('paid');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(ECPAY_CONFIG.queryTradeInfoUrl);
    expect(options.method).toBe('POST');
    // 綠界無回應時要能逾時中止，不能讓請求無限期卡住
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const requestParams = Object.fromEntries(new URLSearchParams(options.body));
    expect(requestParams).toMatchObject({
      MerchantID: ECPAY_CONFIG.merchantId,
      MerchantTradeNo: order.order_no.replace(/-/g, '')
    });
    expect(Number(requestParams.TimeStamp)).toBeGreaterThan(0);
    expect(verifyCheckMacValue(
      requestParams,
      ECPAY_CONFIG.hashKey,
      ECPAY_CONFIG.hashIV
    )).toBe(true);
  });

  it('keeps the order pending when mocked ECPay reports unpaid', async () => {
    const { token, order } = await createPendingOrder(primaryProduct, 'ecpay-pending@example.com');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => `MerchantID=${ECPAY_CONFIG.merchantId}&TradeStatus=0&RtnCode=0`
    }));

    const response = await request(app)
      .post(`/api/orders/${order.id}/check-payment`)
      .set('Authorization', `Bearer ${token}`);

    expectEnvelope(response, 200);
    expect(response.body.data.status).toBe('pending');
    expect(response.body.data.ecpay_trade_status).toBe('0');
    expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('pending');
  });

  it('keeps the order pending when the mocked ECPay query fails', async () => {
    const { token, order } = await createPendingOrder(primaryProduct, 'ecpay-error@example.com');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => ''
    }));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await request(app)
      .post(`/api/orders/${order.id}/check-payment`)
      .set('Authorization', `Bearer ${token}`);

    expectEnvelope(response, 500);
    expect(response.body.data).toBeNull();
    expect(response.body.error).toBe('ECPAY_QUERY_ERROR');
    expect(response.body.message).not.toContain('503');
    expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('pending');
  });

  it('keeps the order pending when a paid response fails verification', async () => {
    const { token, order } = await createPendingOrder(primaryProduct, 'ecpay-forged@example.com');
    const merchantTradeNo = order.order_no.replace(/-/g, '');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const forgedResponses = [
      // Tampered signature
      `MerchantID=${ECPAY_CONFIG.merchantId}&MerchantTradeNo=${merchantTradeNo}&TradeAmt=${order.total_amount}&TradeStatus=1&CheckMacValue=${'0'.repeat(64)}`,
      // Valid signature but a different amount
      signedTradeInfo({
        MerchantID: ECPAY_CONFIG.merchantId,
        MerchantTradeNo: merchantTradeNo,
        TradeAmt: '1',
        TradeStatus: '1'
      }),
      // Paid but not signed at all: a missing CheckMacValue must not skip verification
      `MerchantID=${ECPAY_CONFIG.merchantId}&MerchantTradeNo=${merchantTradeNo}&TradeAmt=${order.total_amount}&TradeStatus=1`,
      // Valid signature, but it belongs to a different order
      signedTradeInfo({
        MerchantID: ECPAY_CONFIG.merchantId,
        MerchantTradeNo: 'ORD00000000ZZZZZ',
        TradeAmt: String(order.total_amount),
        TradeStatus: '1'
      })
    ];

    for (const body of forgedResponses) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => body
      }));

      const response = await request(app)
        .post(`/api/orders/${order.id}/check-payment`)
        .set('Authorization', `Bearer ${token}`);

      expectEnvelope(response, 500);
      expect(response.body.data).toBeNull();
      expect(response.body.error).toBe('ECPAY_QUERY_ERROR');
      expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('pending');
    }
  });

  describe('check-payment 期間訂單狀態被改動', () => {
    function stubPaidResponseThatChangesStatus(order, newStatus) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        // 模擬「等待綠界回應的這段時間，訂單已被別的流程改掉」
        text: async () => {
          db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(newStatus, order.id);
          return signedTradeInfo({
            MerchantID: ECPAY_CONFIG.merchantId,
            MerchantTradeNo: order.order_no.replace(/-/g, ''),
            TradeAmt: String(order.total_amount),
            TradeStatus: '1'
          });
        }
      }));
    }

    it('does not claim success when the order can no longer be marked paid', async () => {
      const { token, order } = await createPendingOrder(primaryProduct, 'ecpay-race-failed@example.com');
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      stubPaidResponseThatChangesStatus(order, 'failed');

      const response = await request(app)
        .post(`/api/orders/${order.id}/check-payment`)
        .set('Authorization', `Bearer ${token}`);

      expectEnvelope(response, 200);
      expect(response.body.data.status).toBe('failed');
      expect(response.body.message).not.toBe('付款成功');
      expect(response.body.message).toContain('無法標記為已付款');
      expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('failed');
      // 綠界已收款但本地沒能標記，必須留下紀錄方便人工處理
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`Order ${order.id} is paid at ECPay`));
    });

    it('still reports success when a concurrent request already marked it paid', async () => {
      const { token, order } = await createPendingOrder(primaryProduct, 'ecpay-race-paid@example.com');
      stubPaidResponseThatChangesStatus(order, 'paid');

      const response = await request(app)
        .post(`/api/orders/${order.id}/check-payment`)
        .set('Authorization', `Bearer ${token}`);

      expectEnvelope(response, 200);
      expect(response.body.data.status).toBe('paid');
      expect(response.body.message).toBe('付款成功');
    });
  });

  describe('訂單編號碰撞', () => {
    const RECIPIENT = { name: '碰撞測試', email: 'collision@example.com', address: '台北市測試路 1 號' };
    const DELIVERY = { method: 'home_delivery', isRemoteArea: false, isExpress: false };

    async function prepareSecondMemberCart() {
      const second = await registerMember('collision-second@example.com');
      await addProductToCart(second.token, primaryProduct.id, 1);
      const cartItems = getCheckoutItems(second.user.id);
      const subtotal = cartItems.reduce((sum, item) => sum + item.product_price * item.quantity, 0);
      const shipping = calculateShipping({ subtotal, method: DELIVERY.method });
      return { userId: second.user.id, cartItems, subtotal, shipping };
    }

    const getStock = () => db.prepare('SELECT stock FROM products WHERE id = ?').get(primaryProduct.id).stock;

    it('retries with a fresh order number instead of failing on a UNIQUE collision', async () => {
      const first = await createPendingOrder(primaryProduct, 'collision-first@example.com');
      const cart = await prepareSecondMemberCart();
      const stockBefore = getStock();

      const candidates = [first.order.order_no, first.order.order_no, 'ORD-20260101-FRESH'];
      const generateNo = vi.fn(() => candidates.shift());

      const orderId = createOrderFromCart({
        ...cart,
        recipient: RECIPIENT,
        delivery: DELIVERY,
        generateNo
      });

      expect(generateNo).toHaveBeenCalledTimes(3);
      const stored = db.prepare('SELECT order_no, merchant_trade_no FROM orders WHERE id = ?').get(orderId);
      expect(stored).toEqual({ order_no: 'ORD-20260101-FRESH', merchant_trade_no: 'ORD20260101FRESH' });
      // 撞號的嘗試必須完整回滾：只扣一次庫存、只留下一筆新訂單
      expect(getStock()).toBe(stockBefore - 1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n).toBe(2);
      expect(db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?').get(cart.userId).n).toBe(0);
    });

    it('gives up after repeated collisions and leaves stock, orders and cart untouched', async () => {
      const first = await createPendingOrder(primaryProduct, 'collision-first@example.com');
      const cart = await prepareSecondMemberCart();
      const stockBefore = getStock();
      const generateNo = vi.fn(() => first.order.order_no);

      expect(() => createOrderFromCart({
        ...cart,
        recipient: RECIPIENT,
        delivery: DELIVERY,
        generateNo
      })).toThrow(/UNIQUE constraint failed: orders\.order_no/);

      expect(generateNo).toHaveBeenCalledTimes(5);
      expect(getStock()).toBe(stockBefore);
      expect(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n).toBe(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?').get(cart.userId).n).toBe(1);
    });

    it('does not retry on errors other than an order number collision', async () => {
      const cart = await prepareSecondMemberCart();
      const generateNo = vi.fn(() => { throw new Error('boom'); });

      expect(() => createOrderFromCart({
        ...cart,
        recipient: RECIPIENT,
        delivery: DELIVERY,
        generateNo
      })).toThrow('boom');
      expect(generateNo).toHaveBeenCalledTimes(1);
    });

    it('refuses to build an order from a non-integer quantity even when called directly', async () => {
      const cart = await prepareSecondMemberCart();
      const badCart = { ...cart, cartItems: cart.cartItems.map(item => ({ ...item, quantity: 1e-300 })) };

      expect(() => createOrderFromCart({
        ...badCart,
        recipient: RECIPIENT,
        delivery: DELIVERY
      })).toThrow(RangeError);
      expect(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n).toBe(0);
    });
  });

  describe('優惠碼', () => {
    const HOME_DELIVERY_PAYLOAD = {
      ...ORDER_PAYLOAD,
      shippingMethod: 'home_delivery',
      isRemoteArea: false,
      isExpress: false
    };

    async function placeCouponOrder(email, couponCode) {
      // 小計 1,600 元：FLOWER100 折 100 元後剛好 1,500 元，免基本運費
      const product = createProduct({ price: 1600, stock: 5 });
      const member = await registerMember(email);
      await addProductToCart(member.token, product.id, 1);

      const response = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${member.token}`)
        .send({ ...HOME_DELIVERY_PAYLOAD, couponCode });

      return { product, member, response };
    }

    it('persists the coupon snapshot and completes the whole transaction', async () => {
      const { product, member, response } = await placeCouponOrder('coupon-persist@example.com', 'flower100');

      expectEnvelope(response, 201);
      expect(response.body.data).toMatchObject({
        subtotal: 1600,
        discount: 100,
        coupon_code: 'FLOWER100',
        shipping_fee: 0,
        total_amount: 1500
      });

      const stored = db.prepare(
        'SELECT subtotal, discount, coupon_code, shipping_fee, total_amount, status FROM orders WHERE id = ?'
      ).get(response.body.data.id);
      expect(stored).toEqual({
        subtotal: 1600,
        discount: 100,
        coupon_code: 'FLOWER100',
        shipping_fee: 0,
        total_amount: 1500,
        status: 'pending'
      });

      // 訂單品項仍是原價快照；折扣是整張訂單層級的欄位
      const items = db.prepare('SELECT product_price, quantity FROM order_items WHERE order_id = ?')
        .all(response.body.data.id);
      expect(items).toEqual([{ product_price: 1600, quantity: 1 }]);

      expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(product.id).stock).toBe(4);
      expect(db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?').get(member.user.id).n).toBe(0);
    });

    it('leaves orders, stock and cart untouched when the coupon is rejected', async () => {
      const { product, member, response } = await placeCouponOrder('coupon-rejected@example.com', 'SUMMER50');

      expectEnvelope(response, 400);
      expect(response.body.data).toBeNull();
      expect(response.body.error).toBe('COUPON_EXPIRED');
      expect(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n).toBe(0);
      expect(db.prepare('SELECT COUNT(*) AS n FROM order_items').get().n).toBe(0);
      expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(product.id).stock).toBe(5);
      expect(db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?').get(member.user.id).n).toBe(1);
    });

    it('rolls the coupon order back completely when an order item insert fails midway', async () => {
      const product = createProduct({ price: 900, stock: 5 });
      const second = createProduct({ price: 900, stock: 5 });
      const member = await registerMember('coupon-rollback@example.com');
      await addProductToCart(member.token, product.id, 1);
      await addProductToCart(member.token, second.id, 1);
      db.exec(`
        CREATE TRIGGER integration_fail_second_order_item
        BEFORE INSERT ON order_items
        WHEN (SELECT COUNT(*) FROM order_items WHERE order_id = NEW.order_id) >= 1
        BEGIN
          SELECT RAISE(ABORT, 'forced order item failure');
        END;
      `);
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const response = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${member.token}`)
        .send({ ...HOME_DELIVERY_PAYLOAD, couponCode: 'SPRING10' });

      expect(response.status).toBe(500);
      expect(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n).toBe(0);
      expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(product.id).stock).toBe(5);
      expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(second.id).stock).toBe(5);
      expect(db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?').get(member.user.id).n).toBe(2);
    });

    it('charges the discounted total in the ECPay payment form', async () => {
      const { response } = await placeCouponOrder('coupon-form@example.com', 'FLOWER100');
      const order = response.body.data;

      const form = await request(app).get(`/ecpay/payment/${order.id}`);

      expect(form.status).toBe(200);
      const params = parseHiddenInputs(form.text);
      expect(params.TotalAmount).toBe('1500');
      expect(verifyCheckMacValue(params, ECPAY_CONFIG.hashKey, ECPAY_CONFIG.hashIV)).toBe(true);
    });

    it('only accepts a payment result that matches the discounted total', async () => {
      const { member, response } = await placeCouponOrder('coupon-payment@example.com', 'FLOWER100');
      const order = response.body.data;
      const merchantTradeNo = order.order_no.replace(/-/g, '');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const checkPayment = () => request(app)
        .post(`/api/orders/${order.id}/check-payment`)
        .set('Authorization', `Bearer ${member.token}`);
      const stubTradeAmount = (amount) => vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => signedTradeInfo({
          MerchantID: ECPAY_CONFIG.merchantId,
          MerchantTradeNo: merchantTradeNo,
          TradeAmt: String(amount),
          TradeStatus: '1'
        })
      }));

      // 綠界回報的是折扣前的 1,600 元：金額與訂單不符，訂單維持 pending
      stubTradeAmount(1600);
      const mismatch = await checkPayment();
      expectEnvelope(mismatch, 500);
      expect(mismatch.body.error).toBe('ECPAY_QUERY_ERROR');
      expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('pending');

      // 回報折扣後的 1,500 元才算付款成功
      stubTradeAmount(1500);
      const paid = await checkPayment();
      expectEnvelope(paid, 200);
      expect(paid.body.data.status).toBe('paid');
      expect(paid.body.data).toMatchObject({ coupon_code: 'FLOWER100', discount: 100, total_amount: 1500 });
    });

    describe('createOrderFromCart 直接呼叫時的金額防線', () => {
      const RECIPIENT = { name: '防線測試', email: 'guard@example.com', address: '台北市測試路 1 號' };
      const DELIVERY = { method: 'home_delivery', isRemoteArea: false, isExpress: false };

      // 小計 1,600 元的商品；FLOWER100 折 100 元後剛好 1,500 元，免基本運費（運費 0、總額 1,500）
      async function prepareCart(price = 1600) {
        const product = createProduct({ price, stock: 5 });
        const member = await registerMember('amount-guard@example.com');
        await addProductToCart(member.token, product.id, 1);
        return { product, userId: member.user.id, cartItems: getCheckoutItems(member.user.id) };
      }

      function buildArgs(cart, overrides = {}) {
        return {
          userId: cart.userId,
          recipient: RECIPIENT,
          delivery: DELIVERY,
          cartItems: cart.cartItems,
          subtotal: 1600,
          discount: 100,
          couponCode: 'FLOWER100',
          shipping: calculateShipping({ subtotal: 1500, method: DELIVERY.method }),
          ...overrides
        };
      }

      function expectNothingWritten(cart) {
        expect(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n).toBe(0);
        expect(db.prepare('SELECT COUNT(*) AS n FROM order_items').get().n).toBe(0);
        expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(cart.product.id).stock).toBe(5);
        expect(db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?').get(cart.userId).n).toBe(1);
      }

      it('accepts consistent amounts and stores the discounted total', async () => {
        const cart = await prepareCart();

        const orderId = createOrderFromCart(buildArgs(cart));

        const stored = db.prepare(
          'SELECT subtotal, discount, coupon_code, shipping_fee, total_amount FROM orders WHERE id = ?'
        ).get(orderId);
        expect(stored).toEqual({
          subtotal: 1600,
          discount: 100,
          coupon_code: 'FLOWER100',
          shipping_fee: 0,
          total_amount: 1500
        });
      });

      it('accepts a coupon whose discount rounds down to 0', async () => {
        // SPRING10 無門檻：小計 4 元時 10% 四捨五入為 0，有優惠碼但沒有折扣是合法的
        const cart = await prepareCart(4);

        const orderId = createOrderFromCart(buildArgs(cart, {
          subtotal: 4,
          discount: 0,
          couponCode: 'SPRING10',
          shipping: calculateShipping({ subtotal: 4, method: DELIVERY.method })
        }));

        const stored = db.prepare('SELECT discount, coupon_code, total_amount FROM orders WHERE id = ?').get(orderId);
        expect(stored).toEqual({ discount: 0, coupon_code: 'SPRING10', total_amount: 124 });
      });

      const REJECTIONS = [
        {
          name: '用折扣前小計算運費（總額仍是 1,600 元）',
          overrides: () => ({ shipping: calculateShipping({ subtotal: 1600, method: DELIVERY.method }) }),
          message: /must equal subtotal - discount \+ shippingFee/
        },
        {
          name: '總額被改小',
          overrides: shipping => ({ shipping: { ...shipping(), totalAmount: 1400 } }),
          message: /must equal subtotal - discount \+ shippingFee/
        },
        {
          name: '運費與總額對不上',
          overrides: shipping => ({ shipping: { ...shipping(), shippingFee: 999 } }),
          message: /must equal subtotal - discount \+ shippingFee/
        },
        {
          name: '折扣為負數',
          overrides: () => ({ discount: -100 }),
          message: /discount must be between 0 and the subtotal/
        },
        {
          name: '折扣超過小計',
          overrides: () => ({ discount: 1700 }),
          message: /discount must be between 0 and the subtotal/
        },
        {
          name: '折扣不是整數',
          overrides: () => ({ discount: 100.5 }),
          message: /order amounts must be integers/
        },
        {
          name: '運費不是整數',
          overrides: shipping => ({ shipping: { ...shipping(), shippingFee: 0.5 } }),
          message: /order amounts must be integers/
        },
        {
          name: '小計超過安全整數範圍',
          overrides: () => ({ subtotal: 1e21 }),
          message: /order amounts must be integers/
        },
        {
          name: '有折扣卻沒有優惠碼',
          overrides: () => ({ couponCode: null }),
          message: /discount requires a couponCode/
        }
      ];

      it.each(REJECTIONS)('rejects $name and writes nothing', async ({ overrides, message }) => {
        const cart = await prepareCart();
        const validShipping = () => buildArgs(cart).shipping;

        expect(() => createOrderFromCart(buildArgs(cart, overrides(validShipping)))).toThrow(RangeError);
        expect(() => createOrderFromCart(buildArgs(cart, overrides(validShipping)))).toThrow(message);
        expectNothingWritten(cart);
      });
    });

    it('defines discount and coupon_code with defaults that keep orders without a coupon valid', () => {
      const columns = db.prepare('PRAGMA table_info(orders)').all();
      const discount = columns.find(column => column.name === 'discount');
      const couponCode = columns.find(column => column.name === 'coupon_code');

      expect(discount).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '0' });
      expect(couponCode).toMatchObject({ type: 'TEXT', notnull: 0 });
    });
  });
});
