const {
  COUPON_ERRORS,
  COUPON_RULES,
  CouponError,
  normalizeCouponCode,
  applyCoupon
} = require('../src/utils/coupon');

function expectCouponError(input, code) {
  let thrown;
  try {
    applyCoupon(input);
  } catch (err) {
    thrown = err;
  }

  expect(thrown).toBeInstanceOf(CouponError);
  expect(thrown.code).toBe(code);
  expect(typeof thrown.message).toBe('string');
  expect(thrown.message.length).toBeGreaterThan(0);
}

describe('Coupon module', () => {
  describe('未使用優惠碼', () => {
    it.each([
      ['undefined', undefined],
      ['null', null],
      ['空字串', ''],
      ['只有空白', '   ']
    ])('%s：折扣 0、不記錄優惠碼、金額不變', (_label, couponCode) => {
      expect(applyCoupon({ subtotal: 1234, couponCode })).toEqual({
        couponCode: null,
        discount: 0,
        discountedSubtotal: 1234
      });
    });
  });

  describe('FLOWER100：折抵 100 元，商品小計滿 800 元', () => {
    it.each([
      [800, 100, 700],
      [801, 100, 701],
      [1600, 100, 1500],
      [5000, 100, 4900]
    ])('小計 %i 元可使用，折抵 %i 元，折扣後 %i 元', (subtotal, discount, discountedSubtotal) => {
      expect(applyCoupon({ subtotal, couponCode: 'FLOWER100' })).toEqual({
        couponCode: 'FLOWER100',
        discount,
        discountedSubtotal
      });
    });

    it.each([0, 1, 799])('小計 %i 元未達門檻，拒絕', (subtotal) => {
      expectCouponError({ subtotal, couponCode: 'FLOWER100' }, COUPON_ERRORS.MIN_SUBTOTAL);
    });

    it('未達門檻的訊息會說明門檻金額', () => {
      expect(() => applyCoupon({ subtotal: 799, couponCode: 'FLOWER100' })).toThrow(/800/);
    });
  });

  describe('SPRING10：9 折（折扣四捨五入至整數），最多折抵 300 元，無門檻', () => {
    it.each([
      [1000, 100],
      [1234, 123],  // 123.4 → 123
      [1235, 124],  // 123.5 → 124（四捨五入，不是銀行家捨入）
      [1236, 124],  // 123.6 → 124
      [2994, 299],  // 299.4 → 299
      [2995, 300],  // 299.5 → 300
      [3000, 300],  // 剛好 300
      [3001, 300],  // 300.1，仍是 300
      [3500, 300],  // 350 → 上限 300
      [100000, 300]
    ])('小計 %i 元折抵 %i 元', (subtotal, discount) => {
      const result = applyCoupon({ subtotal, couponCode: 'SPRING10' });

      expect(result.couponCode).toBe('SPRING10');
      expect(result.discount).toBe(discount);
      expect(result.discountedSubtotal).toBe(subtotal - discount);
    });

    it('無門檻：極小的小計也可使用，折扣四捨五入後可能為 0，但仍記錄優惠碼', () => {
      expect(applyCoupon({ subtotal: 4, couponCode: 'SPRING10' })).toEqual({
        couponCode: 'SPRING10',
        discount: 0,
        discountedSubtotal: 4
      });
      expect(applyCoupon({ subtotal: 5, couponCode: 'SPRING10' })).toMatchObject({ discount: 1 });
      expect(applyCoupon({ subtotal: 0, couponCode: 'SPRING10' })).toMatchObject({ discount: 0 });
    });

    it('0 到 10000 元的每個小計都與「10% 四捨五入、上限 300」的定義一致，折扣不超過小計', () => {
      for (let subtotal = 0; subtotal <= 10000; subtotal += 1) {
        const { discount, discountedSubtotal } = applyCoupon({ subtotal, couponCode: 'SPRING10' });

        // subtotal / 10 對整數是精確的除法，Math.round 在 .5 時進位，可作為獨立的對照
        expect(discount, `subtotal=${subtotal}`).toBe(Math.min(300, Math.round(subtotal / 10)));
        expect(discount).toBeLessThanOrEqual(subtotal);
        expect(Number.isInteger(discountedSubtotal)).toBe(true);
        expect(discountedSubtotal).toBe(subtotal - discount);
      }
    });
  });

  describe('SUMMER50：已失效', () => {
    it.each([1, 800, 1000, 100000])('小計 %i 元也不可使用', (subtotal) => {
      expectCouponError({ subtotal, couponCode: 'SUMMER50' }, COUPON_ERRORS.EXPIRED);
    });

    it('即使小寫也判定為已失效，而不是無效', () => {
      expectCouponError({ subtotal: 1000, couponCode: 'summer50' }, COUPON_ERRORS.EXPIRED);
    });
  });

  describe('優惠碼不分大小寫，並忽略前後空白', () => {
    it.each(['FLOWER100', 'flower100', 'Flower100', 'fLoWeR100', '  flower100  ', '\tFLOWER100\n'])(
      '%j 視為 FLOWER100',
      (couponCode) => {
        expect(applyCoupon({ subtotal: 800, couponCode })).toMatchObject({
          couponCode: 'FLOWER100',
          discount: 100
        });
      }
    );

    it('正規化後的優惠碼一律大寫', () => {
      expect(normalizeCouponCode(' spring10 ')).toBe('SPRING10');
      expect(normalizeCouponCode('   ')).toBeNull();
      expect(normalizeCouponCode(undefined)).toBeNull();
    });
  });

  describe('無效的優惠碼', () => {
    it.each([
      ['不存在的優惠碼', 'NOT-A-COUPON'],
      ['看起來像但不是', 'FLOWER1000'],
      ['夾帶空白', 'FLOWER 100'],
      ['超過長度上限', 'A'.repeat(33)],
      // 'ſ'.toUpperCase() === 'S'：若直接轉大寫就會誤判為 SPRING10
      ['Unicode 大小寫對映（長 s）', 'ſpring10'],
      ['全形字元', 'ＦＬＯＷＥＲ１００'],
      ['原型鏈屬性名', 'constructor'],
      ['原型鏈屬性名（大寫）', '__PROTO__'],
      ['toString', 'toString'],
      ['SQL 片段', "FLOWER100' OR '1'='1"]
    ])('%s：%j 回傳 COUPON_INVALID', (_label, couponCode) => {
      expectCouponError({ subtotal: 5000, couponCode }, COUPON_ERRORS.INVALID);
    });
  });

  describe('無效優惠碼的錯誤訊息', () => {
    it('不回顯使用者輸入（避免把超長或怪異字串原樣傳回）', () => {
      const hostile = '<script>alert(1)</script>'.repeat(50);

      let thrown;
      try {
        applyCoupon({ subtotal: 1000, couponCode: hostile });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(CouponError);
      expect(thrown.message).toBe('優惠碼無效');
      expect(thrown.message).not.toContain('script');
    });

    it('normalizeCouponCode 對不允許的字元同樣回報 COUPON_INVALID', () => {
      expect(() => normalizeCouponCode('ſpring10')).toThrow(CouponError);
      expect(() => normalizeCouponCode('FLOWER 100')).toThrow(CouponError);
    });
  });

  describe('輸入驗證', () => {
    it.each([
      ['數字', 100],
      ['布林', true],
      ['物件', { code: 'FLOWER100' }],
      ['陣列', ['FLOWER100']]
    ])('couponCode 不是字串（%s）：拋出 TypeError', (_label, couponCode) => {
      expect(() => applyCoupon({ subtotal: 1000, couponCode })).toThrow(TypeError);
    });

    it.each([
      ['負數', -1],
      ['小數', 1000.5],
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['數字字串', '1000'],
      ['undefined', undefined]
    ])('subtotal 不是非負整數（%s）：拋出 TypeError', (_label, subtotal) => {
      expect(() => applyCoupon({ subtotal, couponCode: 'FLOWER100' })).toThrow(TypeError);
      expect(() => applyCoupon({ subtotal, couponCode: undefined })).toThrow(TypeError);
    });
  });

  describe('資料結構', () => {
    it('CouponError 是 Error，帶有 code 與名稱', () => {
      const err = new CouponError(COUPON_ERRORS.INVALID, 'x');

      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('CouponError');
      expect(err.code).toBe('COUPON_INVALID');
    });

    it('規則表與回傳結果皆為唯讀', () => {
      expect(Object.isFrozen(COUPON_RULES)).toBe(true);
      expect(Object.values(COUPON_RULES).every(rule => Object.isFrozen(rule))).toBe(true);
      expect(Object.isFrozen(applyCoupon({ subtotal: 800, couponCode: 'FLOWER100' }))).toBe(true);
    });

    it('只有 FLOWER100、SPRING10、SUMMER50 三組優惠碼，且只有 SUMMER50 已失效', () => {
      expect(Object.keys(COUPON_RULES).sort()).toEqual(['FLOWER100', 'SPRING10', 'SUMMER50']);
      expect(Object.entries(COUPON_RULES).filter(([, rule]) => rule.expired).map(([code]) => code))
        .toEqual(['SUMMER50']);
    });
  });
});
