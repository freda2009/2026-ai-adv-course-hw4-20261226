// 結帳優惠碼：規則集中於此表，不依賴 Express 或資料庫（與 shipping.js 同樣可單獨測試）。
// 優惠只折抵商品小計，不折抵運費；金額一律為整數元。

const COUPON_ERRORS = Object.freeze({
  INVALID: 'COUPON_INVALID',
  EXPIRED: 'COUPON_EXPIRED',
  MIN_SUBTOTAL: 'COUPON_MIN_SUBTOTAL'
});

// type 'fixed'：折抵固定金額；type 'percent'：依比例折抵，最多折 maxDiscount 元
const COUPON_RULES = Object.freeze({
  FLOWER100: Object.freeze({ type: 'fixed', amount: 100, minSubtotal: 800 }),
  SPRING10: Object.freeze({ type: 'percent', percent: 10, maxDiscount: 300 }),
  SUMMER50: Object.freeze({ type: 'fixed', amount: 50, expired: true })
});

// 只接受 ASCII 英數、底線與連字號。必須在轉大寫「之前」檢查原始輸入：
// 'ſ'.toUpperCase() === 'S'，先轉大寫的話這類 Unicode 怪字元會被誤判成合法的優惠碼
const COUPON_CODE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

class CouponError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CouponError';
    this.code = code;
  }
}

/**
 * 正規化使用者輸入的優惠碼：去除前後空白並轉大寫（優惠碼不分大小寫）。
 * 未提供（undefined、null、空白字串）回傳 null，代表「沒有使用優惠碼」。
 * 不是字串拋出 TypeError；含有不允許的字元或過長拋出 CouponError（COUPON_INVALID）。
 */
function normalizeCouponCode(couponCode) {
  if (couponCode === undefined || couponCode === null) {
    return null;
  }

  if (typeof couponCode !== 'string') {
    throw new TypeError('couponCode 必須為字串');
  }

  const trimmed = couponCode.trim();
  if (trimmed === '') {
    return null;
  }

  if (!COUPON_CODE_PATTERN.test(trimmed)) {
    // 訊息不回顯使用者輸入，避免把超長或怪異的字串原樣傳回
    throw new CouponError(COUPON_ERRORS.INVALID, '優惠碼無效');
  }

  return trimmed.toUpperCase();
}

function assertValidSubtotal(subtotal) {
  if (!Number.isInteger(subtotal) || subtotal < 0) {
    throw new TypeError('subtotal 必須為非負整數');
  }
}

function lookupRule(code) {
  if (!Object.prototype.hasOwnProperty.call(COUPON_RULES, code)) {
    throw new CouponError(COUPON_ERRORS.INVALID, '優惠碼無效');
  }
  return COUPON_RULES[code];
}

function computeDiscount(rule, subtotal) {
  if (rule.type === 'fixed') {
    return rule.amount;
  }

  // 全程整數運算的「四捨五入」：floor((subtotal × percent + 50) / 100)，避免浮點誤差
  const rounded = Math.floor((subtotal * rule.percent + 50) / 100);
  return Math.min(rounded, rule.maxDiscount);
}

/**
 * 依商品小計套用優惠碼。
 * 回傳 { couponCode, discount, discountedSubtotal }；沒有使用優惠碼時 couponCode 為 null、discount 為 0。
 * 優惠碼無效、已失效或未達門檻時拋出 CouponError（呼叫端應轉成 400，且不得建立訂單）。
 * 折扣後的商品小計 discountedSubtotal 用來判斷免運門檻。
 */
function applyCoupon({ subtotal, couponCode }) {
  assertValidSubtotal(subtotal);

  const code = normalizeCouponCode(couponCode);
  if (code === null) {
    return Object.freeze({ couponCode: null, discount: 0, discountedSubtotal: subtotal });
  }

  const rule = lookupRule(code);

  if (rule.expired) {
    throw new CouponError(COUPON_ERRORS.EXPIRED, `優惠碼 ${code} 已失效`);
  }

  if (rule.minSubtotal !== undefined && subtotal < rule.minSubtotal) {
    throw new CouponError(
      COUPON_ERRORS.MIN_SUBTOTAL,
      `優惠碼 ${code} 需商品小計滿 ${rule.minSubtotal} 元才能使用`
    );
  }

  // 折扣不會超過商品小計
  const discount = Math.min(computeDiscount(rule, subtotal), subtotal);

  return Object.freeze({
    couponCode: code,
    discount,
    discountedSubtotal: subtotal - discount
  });
}

module.exports = {
  COUPON_ERRORS,
  COUPON_RULES,
  CouponError,
  normalizeCouponCode,
  applyCoupon
};
