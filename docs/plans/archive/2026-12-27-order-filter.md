# 2026-12-27 我的訂單篩選與分頁

## User Story
作為會員，我希望依狀態篩選並分頁查詢自己的訂單，以便快速找到需要的訂單。

## Spec
### API 規格
- `GET /api/orders`（JWT）
- Query：`status`（`pending`／`paid`／`failed`）、`page`（預設 1）、`limit`（預設 10，最大 50）
- Response：`data: { orders, pagination: { total, page, limit, totalPages } }`
- 不合法參數回 400 `VALIDATION_ERROR`

### 資料庫變更
- 無

### 業務規則
- 只回傳自己的訂單，`created_at DESC, rowid DESC`
- 參數規則在 `src/utils/orderListQuery.js`
- 訂單頁逐頁取回全部訂單（篩選與分頁 UI 不在範圍）

## Tasks
- [x] 實作 API 端點
- [x] 撰寫測試
- [x] 更新文件與 openapi.json
