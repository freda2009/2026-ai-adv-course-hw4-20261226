// 會員訂單列表的查詢參數規則，不依賴 Express 或資料庫。
const { parsePositiveInteger } = require('./validators');

const ORDER_STATUSES = Object.freeze(['pending', 'paid', 'failed']);
const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

/**
 * 解析 GET /api/orders 的 query。
 * 成功回傳 { status, page, limit, offset }（未指定 status 時為 null）；
 * 任一參數不合法回傳 { errorMessage }。limit 超過上限時以上限計。
 */
function parseOrderListQuery({ status, page, limit } = {}) {
  if (status !== undefined && !ORDER_STATUSES.includes(status)) {
    return { errorMessage: `status 只接受 ${ORDER_STATUSES.join('、')}` };
  }

  const parsedPage = page === undefined ? DEFAULT_PAGE : parsePositiveInteger(page);
  const parsedLimit = limit === undefined ? DEFAULT_LIMIT : parsePositiveInteger(limit);
  if (parsedPage === null || parsedLimit === null) {
    return { errorMessage: 'page 與 limit 必須為正整數' };
  }

  const cappedLimit = Math.min(parsedLimit, MAX_LIMIT);
  const offset = (parsedPage - 1) * cappedLimit;
  // 過大的 page 會讓 offset 失去整數精度，SQLite 會拋錯
  if (!Number.isSafeInteger(offset)) {
    return { errorMessage: 'page 超出範圍' };
  }

  return { status: status ?? null, page: parsedPage, limit: cappedLimit, offset };
}

module.exports = {
  ORDER_STATUSES,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  parseOrderListQuery
};
