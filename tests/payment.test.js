const { ECPAY_CONFIG, generateCheckMacValue } = require('../src/utils/ecpay');
const { isTradePaid, TRADE_STATUS_PAID } = require('../src/services/paymentService');

const ORDER = Object.freeze({
  merchant_trade_no: 'ORD20260101ABCDE',
  total_amount: 1620
});

function signed(params) {
  return {
    ...params,
    CheckMacValue: generateCheckMacValue(params, ECPAY_CONFIG.hashKey, ECPAY_CONFIG.hashIV)
  };
}

function paidTradeInfo(overrides = {}) {
  return {
    MerchantID: ECPAY_CONFIG.merchantId,
    MerchantTradeNo: ORDER.merchant_trade_no,
    TradeAmt: String(ORDER.total_amount),
    TradeStatus: TRADE_STATUS_PAID,
    ...overrides
  };
}

describe('isTradePaid', () => {
  it('回傳 true：已付款、簽章正確、交易編號與金額都相符', () => {
    expect(isTradePaid(ORDER, signed(paidTradeInfo()))).toBe(true);
  });

  it('尚未付款時回傳 false，且不要求簽章', () => {
    expect(isTradePaid(ORDER, { TradeStatus: '0' })).toBe(false);
  });

  it('已付款但缺少 CheckMacValue 時必須拒絕（不可略過驗簽）', () => {
    expect(() => isTradePaid(ORDER, paidTradeInfo())).toThrow('CheckMacValue missing');
    expect(() => isTradePaid(ORDER, paidTradeInfo({ CheckMacValue: '' }))).toThrow('CheckMacValue missing');
  });

  it('已付款但簽章被竄改時必須拒絕', () => {
    const forged = { ...signed(paidTradeInfo()), CheckMacValue: '0'.repeat(64) };

    expect(() => isTradePaid(ORDER, forged)).toThrow('CheckMacValue mismatch');
  });

  it('簽章正確但交易編號不是這張訂單時必須拒絕', () => {
    const otherOrder = signed(paidTradeInfo({ MerchantTradeNo: 'ORD20260101ZZZZZ' }));

    expect(() => isTradePaid(ORDER, otherOrder)).toThrow('MerchantTradeNo mismatch');
  });

  it('簽章正確但金額與訂單不符時必須拒絕', () => {
    expect(() => isTradePaid(ORDER, signed(paidTradeInfo({ TradeAmt: '1' })))).toThrow('TradeAmt mismatch');
  });
});
