const { v4: uuidv4 } = require('uuid');
const db = require('../database');

function generateOrderNo() {
  // Use Taipei date so the order number matches ECPay MerchantTradeDate
  const dateStr = new Date()
    .toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })
    .replace(/-/g, '');
  const random = uuidv4().slice(0, 5).toUpperCase();
  return `ORD-${dateStr}-${random}`;
}

function serializeOrder(order) {
  return {
    ...order,
    is_remote_area: Boolean(order.is_remote_area),
    is_express: Boolean(order.is_express)
  };
}

function findOrderById(orderId) {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
}

function findOrderForUser(orderId, userId) {
  return db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(orderId, userId);
}

// One page of the member's own orders, newest first, plus the total matching the filter
function listOrdersForUser(userId, { status = null, limit, offset }) {
  const where = status === null ? 'user_id = ?' : 'user_id = ? AND status = ?';
  const params = status === null ? [userId] : [userId, status];

  const total = db.prepare(`SELECT COUNT(*) as count FROM orders WHERE ${where}`).get(...params).count;
  // created_at 只精確到秒；以 rowid 做次排序，分頁才不會重複或遺漏
  const orders = db.prepare(
    `SELECT id, order_no, subtotal, discount, coupon_code, shipping_fee, shipping_method,
            is_remote_area, is_express, total_amount, status, created_at
     FROM orders WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);

  return { orders, total };
}

function getOrderItems(orderId) {
  return db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId);
}

function getOrderItemSummaries(orderId) {
  return db.prepare(
    'SELECT product_name, product_price, quantity FROM order_items WHERE order_id = ?'
  ).all(orderId);
}

// Cart items joined with the current product price and stock
function getCheckoutItems(userId) {
  return db.prepare(
    `SELECT ci.id, ci.product_id, ci.quantity,
            p.name as product_name, p.price as product_price, p.stock as product_stock
     FROM cart_items ci
     JOIN products p ON ci.product_id = p.id
     WHERE ci.user_id = ?`
  ).all(userId);
}

function findInsufficientItems(cartItems) {
  return cartItems.filter(item => item.quantity > item.product_stock);
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

/**
 * Cart rows whose quantity is not a positive integer (e.g. 1.5 or 1e-300 saved
 * by an older version of PATCH /api/cart). SQLite stores them as REAL without
 * complaint, so an order must never be built from them.
 */
function findInvalidQuantityItems(cartItems) {
  return cartItems.filter(item => !isPositiveInteger(item.quantity));
}

// An order number is only 5 random characters per day, so a rare UNIQUE collision
// is retried with a fresh number instead of surfacing as a 500.
const MAX_ORDER_NO_ATTEMPTS = 5;

function isOrderNoCollision(err) {
  return err
    && err.code === 'SQLITE_CONSTRAINT_UNIQUE'
    && /orders\.order_no/.test(err.message);
}

/**
 * Create an order from the member's cart in one transaction:
 * insert order → snapshot items → deduct stock → clear cart.
 * Amounts must already be calculated by the caller:
 * `subtotal` is the pre-discount item total, `discount` the coupon discount (0 when none),
 * and `shipping.totalAmount` the final amount = subtotal - discount + shipping fee.
 * `generateNo` is injectable so tests can force an order number collision.
 */
function createOrderFromCart({
  userId,
  recipient,
  delivery,
  cartItems,
  subtotal,
  discount = 0,
  couponCode = null,
  shipping,
  generateNo = generateOrderNo
}) {
  // Last line of defence: amounts and stock are whole numbers (see docs/DEVELOPMENT.md)
  if (findInvalidQuantityItems(cartItems).length > 0) {
    throw new RangeError('cart item quantity must be a positive integer');
  }
  // isSafeInteger：超過 2^53 的值即使 Number.isInteger 為 true，加減法也會失去精度（1e21 - 100 === 1e21）
  const amounts = [subtotal, discount, shipping.shippingFee, shipping.totalAmount];
  if (!amounts.every(Number.isSafeInteger)) {
    throw new RangeError('order amounts must be integers');
  }
  if (discount < 0 || discount > subtotal) {
    throw new RangeError('discount must be between 0 and the subtotal');
  }
  // 有優惠碼但折扣為 0 是合法的（例如 SPRING10 無門檻，小計 4 元時 10% 四捨五入為 0）；
  // 但沒有優惠碼就不可能有折扣
  if (couponCode === null && discount !== 0) {
    throw new RangeError('discount requires a couponCode');
  }
  // 總額必須等於 小計 - 折扣 + 運費；呼叫端若拿折扣前小計去算運費，這裡會擋下，
  // 否則會存下「有折扣但仍照原價收款」的訂單（綠界也會照 total_amount 收款）
  if (shipping.totalAmount !== subtotal - discount + shipping.shippingFee) {
    throw new RangeError('shipping.totalAmount must equal subtotal - discount + shippingFee');
  }

  for (let attempt = 1; ; attempt += 1) {
    try {
      return insertOrderWithItems({
        orderNo: generateNo(),
        userId,
        recipient,
        delivery,
        cartItems,
        subtotal,
        discount,
        couponCode,
        shipping
      });
    } catch (err) {
      if (!isOrderNoCollision(err) || attempt >= MAX_ORDER_NO_ATTEMPTS) {
        throw err;
      }
    }
  }
}

function insertOrderWithItems({
  orderNo,
  userId,
  recipient,
  delivery,
  cartItems,
  subtotal,
  discount,
  couponCode,
  shipping
}) {
  const orderId = uuidv4();
  const merchantTradeNo = orderNo.replace(/-/g, '');

  const insertOrder = db.prepare(
    `INSERT INTO orders (
       id, order_no, user_id, recipient_name, recipient_email, recipient_address,
       subtotal, discount, coupon_code, shipping_fee, shipping_method, is_remote_area, is_express,
       total_amount, merchant_trade_no
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertItem = db.prepare(
    `INSERT INTO order_items (id, order_id, product_id, product_name, product_price, quantity)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const updateStock = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?');
  const clearCart = db.prepare('DELETE FROM cart_items WHERE user_id = ?');

  db.transaction(() => {
    insertOrder.run(
      orderId,
      orderNo,
      userId,
      recipient.name,
      recipient.email,
      recipient.address,
      subtotal,
      discount,
      couponCode,
      shipping.shippingFee,
      delivery.method,
      delivery.isRemoteArea ? 1 : 0,
      delivery.isExpress ? 1 : 0,
      shipping.totalAmount,
      merchantTradeNo
    );

    for (const item of cartItems) {
      insertItem.run(uuidv4(), orderId, item.product_id, item.product_name, item.product_price, item.quantity);
      updateStock.run(item.quantity, item.product_id);
    }

    clearCart.run(userId);
  })();

  return orderId;
}

module.exports = {
  generateOrderNo,
  serializeOrder,
  findOrderById,
  findOrderForUser,
  listOrdersForUser,
  getOrderItems,
  getOrderItemSummaries,
  getCheckoutItems,
  findInsufficientItems,
  findInvalidQuantityItems,
  createOrderFromCart
};
