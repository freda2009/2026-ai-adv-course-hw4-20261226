# AI Review 報告：訂單、付款、運費、購物車

- 審查日期：2026-12-26
- 審查基準：`main` @ `343a0ea`
- 範圍：訂單（`orderRoutes` / `adminOrderRoutes` / `orderService`）、付款（`paymentService` / `ecpay`）、運費（`shipping`）、購物車（`cartRoutes`）、相關測試
- 第 1～12 節記錄的是**審查當時（修復前）**的狀態；修復結果與未處理項目見[第 13 節](#13-修復狀態)。

## 1. 審查方式

| 角色 | 做了什麼 | 限制 |
|---|---|---|
| `security-reviewer` | 靜態審查權限、身分驗證、金流驗證、輸入驗證 | 唯讀，沒有執行程式 |
| `code-reviewer` | 靜態審查業務邏輯、專案規範、測試完整性 | 唯讀，沒有執行程式，**無 diff** 可比對，無法判斷測試是否曾被刪除 |
| `test-runner` | 執行 `test:unit`、`test:integration` | 每個指令只跑 1 次，**未檢查 flaky**；未跑 acceptance 與 E2E |
| 主 session | 核對 reviewer 的關鍵結論、重現最嚴重的問題 | 只核對下表標示的項目 |

每個問題都標示驗證狀態，請依此判斷可信度：

- **已重現**：實際執行並觀察到結果
- **已核對**：主 session 親自讀過對應程式碼，確認屬實
- **靜態推論**：僅 reviewer 的靜態分析，未獨立驗證

## 2. 測試結果（修復前）

| 指令 | 結果 | 耗時 |
|---|---|---|
| `npm run test:unit` | 通過：7 個檔案 / 54 個測試，**1 個 skipped** | 3.10 秒 |
| `npm run test:integration` | 通過：1 個檔案 / 10 個測試，0 skipped | 0.68 秒 |

**測試全綠不代表沒有問題。** 下面的必修項目 M1、M2、M3、M4 都沒有被現有測試抓到：M1 是因為對應的測試被 `it.skip`，其餘三項是因為根本沒有測試。

唯一被跳過的測試是 `tests/shipping.test.js:29` 的「商品小計 1,500 元時免基本運費」，沒有任何註解說明原因。它剛好遮住 M1。

## 3. 問題總覽

| 類別 | 數量 | 說明 |
|---|---|---|
| 必修 | 4 | 金額錯誤、越權讀取、驗簽繞過，不建議在修好前上線 |
| 建議修正 | 7 | 影響正式環境安全或穩定性 |
| 後續改善 | 11 | 縱深防禦、可維護性、小問題 |
| 測試問題 | 5 | 缺口與測試本身的弱點 |

## 4. 必修

### M1. 免運門檻邊界錯誤：`>` 應為 `>=`

- **驗證狀態**：已核對（程式碼 + 測試輸出）
- **位置**：`src/utils/shipping.js:40`、`public/js/pages/checkout.js:28`、`tests/shipping.test.js:29`
- **發現者**：code-reviewer、security-reviewer，主 session 核對
- **問題**：
  - 後端 `qualifiesForFreeShipping` 是 `subtotal > 1500`，前端結帳頁是 `cartTotal >= 1500`。
  - 文件一致寫「**滿** 1,500 元免基本運費」（`docs/FEATURES.md:232`、`docs/README.md:70`、`docs/ARCHITECTURE.md:420`），所以後端錯了。
  - 小計剛好 1,500 元時，結帳頁顯示運費 0，後端建單卻收 120 元並以較高金額送綠界，使用者看到的金額與實際扣款不同。
  - 唯一測 1,500 邊界的測試被 `it.skip`，因此 CI 維持全綠。
  - code-reviewer 舉例：種子商品「紫色鬱金香盆栽」750 元買 2 件剛好 1,500 元（此例未獨立核對）。
- **建議**：改為 `>=`，移除 `.skip` 且**不要改斷言**，並補一個 API 層「小計剛好 1,500 元」的測試。
- **關聯**：`tests/acceptance/coupon.test.js:74`（折扣後剛好 1,500 元）也依賴這個修正。

### M2. `PATCH /api/cart/:itemId` 未驗證正整數，可用極小數量以運費價格下單

- **驗證狀態**：**已重現**（記憶體 DB，詳見第 8 節）
- **位置**：`src/routes/cartRoutes.js:296-299`（POST 在 `:195` 有用 `parsePositiveInteger`，PATCH 沒有）
- **發現者**：code-reviewer、security-reviewer
- **問題**：PATCH 只做 `Number(quantity)` 加 `isNaN`，違反 `docs/FEATURES.md` 的數量規格。實測結果：

  | 送出的 `quantity` | 結果 |
  |---|---|
  | `0`、`-5`、`null`、`""` | HTTP **500** `INTERNAL_ERROR`（DB 的 `CHECK(quantity > 0)` 擋下，但應回 400） |
  | `1.5`、`0.5`、`1e-300` | HTTP **200**，以 REAL 存入資料庫 |
  | `true` | HTTP 200，被轉成 1 |
  | `"2"`（字串） | HTTP 200，被轉成 2 |

- **可被利用的後果**（已重現至建單層）：
  - 3,980 元的商品，`quantity=1e-300` 建單成功（HTTP 201）：`subtotal = 3.98e-297`（REAL），`total_amount = 60`（只剩運費），**庫存 15 → 15，完全不扣**。
  - `quantity=1.5` 建單成功：庫存從 15 變成 **13.5**，違反「金額與庫存一律整數」。
  - 訪客購物車（`X-Session-Id`）一樣走同一個 PATCH，但建單只支援 JWT。
- **尚未驗證**：security-reviewer 進一步推論，這張 60 元的訂單送綠界後 `TotalAmount="60"` 會通過 `isTradePaid` 的金額比對並轉為 paid。此段需要連綠界 staging，這次沒有執行。實際損失也取決於出貨流程如何看待 `quantity=1e-300`；若出貨端把任何大於 0 的數量當成 1 件，嚴重度應提升為最高。
- **建議**：
  1. PATCH 改用 `parsePositiveInteger`，非法值回 400，並限制不得超過庫存。
  2. `createOrderFromCart` 再做一次防禦性檢查：每個品項 `Number.isInteger(quantity) && quantity > 0`，`subtotal` 也必須是整數。
  3. 補測 0、負數、`1.5`、`1e-300`、`null`、字串。

### M3. `GET /api/orders/:id` 沒有檢查訂單擁有者（IDOR）

- **驗證狀態**：已核對（程式碼）；未實際發送越權請求
- **位置**：`src/routes/orderRoutes.js:350-351`，呼叫 `src/services/orderService.js:21`（`findOrderById` 只用 id 查詢）
- **發現者**：code-reviewer、security-reviewer，主 session 核對
- **問題**：
  - 整個 router 有 `router.use(authMiddleware)`（`:22`），所以要登入；但同檔的 `/pay`（`:446`）與 `/check-payment`（`:499`）都用 `findOrderForUser(id, userId)`，只有詳情端點用 `findOrderById`。
  - 任何已登入會員（註冊免驗證）只要拿到別人的訂單 id，就能讀到收件人姓名、Email、地址與購買內容。
  - 訂單 UUID 不易猜，但會出現在網址（`/orders/<id>`、`/ecpay/payment/<id>`、ClientBackURL）、瀏覽器歷史與截圖中。
  - 規格要求他人訂單回 404（`docs/FEATURES.md:288-299`）。
- **建議**：改成 `findOrderForUser(req.params.id, req.user.userId)`，找不到回 **404**（不要回 403，避免洩漏訂單是否存在），並補「會員 B 讀會員 A 的訂單回 404」測試。`tests/acceptance/cancel-order.test.js:81` 已預期這個行為，但現行 `tests/orders.test.js` 沒有對應測試。

### M4. 付款回應缺少 `CheckMacValue` 時會略過驗簽（fail-open）

- **驗證狀態**：已核對（程式碼）
- **位置**：`src/services/paymentService.js:15`
- **發現者**：code-reviewer（評為阻擋）、security-reviewer（評為中）
- **問題**：條件是 `tradeInfo.CheckMacValue && !verifyCheckMacValue(...)`。回應沒有 `CheckMacValue` 時整段驗簽被跳過，只剩 `MerchantTradeNo` 與 `TradeAmt` 比對。這與 `docs/FEATURES.md:380`「先驗證回應的 CheckMacValue」不符。
- **嚴重度分歧**：資料目前是由伺服器以 HTTPS 直接向綠界取回，攻擊者需要能影響回應內容才能利用（例如 `ECPAY_ENV` 設錯，或日後改成接受外部來源），所以 security-reviewer 認為是縱深防禦缺口而非可直接利用的漏洞。本報告列為必修，因為修法只需拿掉前半條件，成本很低。
- **建議**：`TradeStatus === '1'` 時，`CheckMacValue` 必須存在且驗證通過，否則丟錯。`verifyCheckMacValue` 已能處理空值。補「簽章缺失」與「`MerchantTradeNo` 不符」的整合測試（目前只測簽章被竄改與金額不符）。

## 5. 建議修正

| ID | 問題 | 位置 | 驗證 | 建議 |
|---|---|---|---|---|
| S1 | **未付款訂單永久占用庫存**：建單即扣庫存，但沒有取消、逾時或回補機制；`failed` 也不回補。攻擊者可用多個免驗證帳號把庫存全部下單不付款，管理員也無法刪除這些商品（`adminProductRoutes.js:357-369` 因 pending 訂單回 409） | `orderService.js:67-112`、`orderRoutes.js:157-195`、`database.js:66` | 靜態推論 | 實作取消／逾時作廢，回補庫存須冪等（`WHERE status='pending'` 條件式更新，並以 `changes` 判斷），同一 transaction 內完成；限制每位會員同時存在的 pending 訂單數。**注意**：`orders.status` 的 CHECK 不含 `cancelled`，既有 DB 不會因改 `CREATE TABLE IF NOT EXISTS` 而更新，需要重建資料表的 migration。這是 Issue B 的待做功能（`docs/TESTING.md:48`），驗收測試完成前預期失敗，不算回歸 |
| S2 | **ECPay 預設 staging 且寫死 fallback**：`ECPAY_ENV \|\| 'staging'`，MerchantID／HashKey／HashIV 都有寫死預設值。這些是綠界公開的測試參數，不算外洩；但正式環境漏設環境變數時不會啟動失敗，而是悄悄用共享測試商店，付款是模擬的，`check-payment` 會把真實訂單標為 paid 卻沒有任何金流入帳 | `src/utils/ecpay.js:3-8` | 靜態推論 | `NODE_ENV=production` 時，上述四個變數缺任何一個就拒絕啟動，fallback 只保留給 development／test |
| S3 | **`check-payment` 忽略 `markOrderPaid` 的結果**，一律回「付款成功」。`await queryTradeInfo` 期間訂單狀態可能改變，UPDATE 影響 0 筆時，回應 `status` 不是 paid、訊息卻是成功。加入取消功能後會變成「已收款但訂單已取消」且無警示；`:509` 也把所有非 paid 狀態說成「付款失敗」 | `orderRoutes.js:521-528`、`:509` | 靜態推論 | 依回傳值與更新後的實際狀態組合訊息；已取消但已收款的情況要記錄並處理 |
| S4 | **登入／註冊無速率限制，且用同步 bcrypt**：`hashSync`／`compareSync` 會卡住 event loop；密碼無長度上限；登入無失敗鎖定。另有帳號列舉：註冊回 409「Email 已被註冊」、登入找不到使用者時不跑 bcrypt（可用時間差列舉） | `authRoutes.js:99,138,216,236`、`:128-135`、`:229`；`app.js` 沒有 helmet／rate-limit | 靜態推論 | 加 `express-rate-limit`（IP + email）、密碼長度上限（如 72 bytes）、改非同步 bcrypt、找不到使用者時仍做一次假比對 |
| S5 | **`JWT_SECRET` 只檢查「有設定」**：`.env.example` 的 `your-jwt-secret-key-here` 可直接啟動，攻擊者可偽造 `role: 'admin'` 的 token。另外 middleware 只確認使用者存在，`role` 直接信任 token 內容，管理員被降級後舊 token 7 天內仍有管理權限。（正面：簽發與驗證固定 HS256，有 `expiresIn: '7d'`） | `server.js:6-9`、`authMiddleware.js:18-31`、`cartRoutes.js:17-26`、`authRoutes.js:150,250` | 靜態推論 | 啟動時拒絕佔位值，production 要求長度至少 32 字元；`authMiddleware` 改查資料庫的 `role`，或縮短有效期、加 token 版本號 |
| S6 | **預設管理員 `admin@hexschool.com / 12345678` 在未設定環境變數時仍會 seed**，且這組帳密寫在 README、`.env.example` 與測試中，等於公開。正式環境忘了設 `ADMIN_PASSWORD` 就會建出已知帳密的管理員 | `src/database.js:115-127` | 靜態推論 | `NODE_ENV=production` 且未設定 `ADMIN_PASSWORD`（或仍為預設值）時拒絕啟動 |
| S7 | **前端以浮動版本、無 SRI 從 unpkg 載入 Vue**，且 JWT 存在 `localStorage`，也沒有 CSP 與其他安全標頭。CDN 或套件被污染時，惡意程式可直接取走 JWT（含管理員）。（備註：`orderId` 等伺服器輸出都在屬性中且用 `<%= %>` 跳脫，目前未發現 XSS） | `views/layouts/front.ejs:12`、`admin.ejs:15`、`public/js/auth.js:24-25` | 靜態推論 | 鎖定完整版本並加 `integrity` + `crossorigin`，或自行託管；加上 helmet 與 CSP |

## 6. 後續改善

| ID | 問題 | 位置 | 驗證 | 建議 |
|---|---|---|---|---|
| L1 | **訂單編號隨機碼僅 5 位十六進位**（16^5 ≈ 105 萬種／日），碰撞時違反 `order_no UNIQUE`，整筆回滾（資料不會錯），但使用者看到 500。依生日問題估算，單日約 145 筆時碰撞機率約 1%。`MerchantTradeNo` 也較易被猜 | `orderService.js:9` | 已核對 | 碰撞時重新產生並重試，或加長隨機碼（`merchant_trade_no` 上限 20 字元，目前用 16） |
| L2 | `GET /ecpay/payment/:orderId` 不需登入、不驗擁有者。持有訂單 UUID 即可取得簽好章的付款表單；訂單非 pending 回 302、不存在回 404，可探測訂單是否存在 | `pageRoutes.js:61-72` | 靜態推論 | 改用短效簽章 token（含 orderId、userId、過期時間），或由已登入前端 POST 取得表單；至少統一 404／302 行為 |
| L3 | `isRemoteArea`、`isExpress` 由客戶端自行宣告，未依地址驗證，可把偏遠地區的 `isRemoteArea` 填 `false` 少付 200 元。（運費金額本身是後端重算，這點正確） | `orderRoutes.js:149-155,181-186` | 靜態推論 | 偏商業邏輯，請自行評估：後端依郵遞區號判斷，或出貨時對帳補收 |
| L4 | 模擬付款路由在所有環境都註冊，只靠請求時的 `NODE_ENV` 判斷。誤設 `NODE_ENV=test` 的正式環境，任何會員都能把自己的訂單標為 paid | `orderRoutes.js:25-30,433` | 靜態推論 | 啟動時只在 `NODE_ENV === 'test'` 才掛載，production 偵測到 `NODE_ENV=test` 時拒絕啟動 |
| L5 | 訪客 `X-Session-Id` 沒有格式與長度驗證；登入／註冊會把 header 帶的任意 session 購物車併入並清空原 session。（擁有者隔離本身正確，無效 Bearer 不會降級成 session） | `sessionMiddleware.js:2-5`、`cartRoutes.js:38-40`、`authRoutes.js:12-41,145,245` | 靜態推論 | 伺服器端強制 UUID 格式，並限制每個 session 的項目數 |
| L6 | 頁面路由把內部錯誤訊息原樣回給瀏覽器：`res.status(500).send(err.message)`，可能含樣板路徑。（API 的 `errorHandler` 正常，不洩漏） | `pageRoutes.js:9,17`、`app.js:50` | 靜態推論 | 頁面路由也走 `next(err)` |
| L7 | `queryTradeInfo` 的 `fetch` 沒有逾時，綠界無回應時請求與前端按鈕長時間卡住；`check-payment` 沒有限流 | `src/utils/ecpay.js:160` | 靜態推論 | 加 `AbortSignal` 逾時（沿用 `ECPAY_QUERY_ERROR`），並對 `check-payment` 限流 |
| L8 | 路由仍有直接 SQL，模擬付款的狀態更新與 `markOrderPaid` 重複，規則日後可能不一致，不符合「路由不直接寫重複 SQL」的分層規範 | `orderRoutes.js:460`、`adminOrderRoutes.js:96-109,219` | 靜態推論 | 移到 service，至少先處理狀態更新 |
| L9 | JSDoc 回應碼不完整：訂單與購物車端點沒列 401，後台訂單沒列 401／403，PATCH 購物車的 400 只寫「庫存不足」。`docs/DEVELOPMENT.md:241` 要求列出所有狀態碼 | 三個 routes 檔 | 靜態推論 | 補齊後執行 `npm run openapi` |
| L10 | **（待確認）** 庫存檢查與價格讀取在 transaction 之外。單一 Node 程序下全程同步、沒有 `await`，所以安全；若多程序共用同一 SQLite，庫存可能在檢查後被扣走，`CHECK(stock >= 0)` 會擋下超賣並回滾，但回應是 500 而非 `STOCK_INSUFFICIENT`，價格也可能是舊值 | `orderRoutes.js:157-195`、`orderService.js:83` | 靜態推論 | 若有多程序部署計畫，把讀取與檢查移入 transaction |
| L11 | 其他小項：收件人姓名／地址／註冊資料沒有長度上限（只靠 JSON 100KB）；前端 `/admin/*` 頁面殼沒呼叫 `requireAdmin`（API 有保護，一般會員只會看到載入失敗，沒有資料外洩）；下單時 `ReturnURL` 指向 `/ecpay/notify` 但專案**沒有這個路由**（文件說明是主動查詢架構，付款全靠 `check-payment`），日後若新增 notify 必須驗 `CheckMacValue`（常數時間）、`TradeAmt`、`MerchantTradeNo` 並保持冪等 | `orderRoutes.js:124-139`、`authRoutes.js:102`、`ecpay.js:114` | 靜態推論 | 視需要處理 |

## 7. 測試問題

### T1. 必修項目缺少測試保護

| 缺少的案例 | 現況 |
|---|---|
| PATCH 購物車的 0、負數、小數、`null`、超過庫存 | `tests/cart.test.js:46` 只測數量 3，`:100` 只測 POST |
| 讀取他人訂單應回 404（M3） | `tests/orders.test.js:132` 只測不存在的 ID |
| 「已付款」但缺少 `CheckMacValue`、`MerchantTradeNo` 不符（M4） | `tests/integration/order-checkout.integration.test.js:426-428` 只測簽章竄改與金額不符 |
| API 層小計剛好 1,500 元（M1） | `tests/orders.test.js:48` 用種子商品單件，價格都不是 1,500 |
| 購買量剛好等於庫存（扣到 0）、庫存為 0、重複加入後超過庫存 | 無直接測試；`cart.test.js:159` 只在準備資料時加入等量商品，沒有斷言也沒有建單 |
| 越權與認證：`X-Session-Id` 單獨建單應 401、body 帶 `totalAmount`／`shippingFee`／`status`／`user_id` 應被忽略、session A 動 session B 的購物車項目、JWT 優先於 `X-Session-Id`、無效 Bearer 不降級 | `orders.test.js`、`cart.test.js` 均無 |
| 後台訂單：未登入 401、`/api/admin/orders/:id` 的 403 | `adminOrders.test.js` 只測列表的 403 |
| 跨使用者 `check-payment`、重複 `check-payment` 冪等、`/ecpay/payment/:id` 存取控制 | 整合測試無 |

### T2. 後台狀態篩選測試無法偵測篩選失效

`tests/adminOrders.test.js:50-60`：該檔只有一筆 pending 訂單，篩選完全不生效，或回傳空陣列（迴圈不執行），測試都會通過。建議加入 paid 訂單，並斷言筆數與 ID。

### T3. 部分斷言過寬

- `tests/orders.test.js:80`：空購物車只檢查有 `error` 欄位，值為 `null` 也會過，應斷言 `CART_EMPTY`；`:139` 的 404 同理。
- `tests/cart.test.js:27`：沒有驗證數量值。

### T4. 測試受本機 `.env` 影響

`tests/setup/testEnvironment.js` 沒有固定 `ADMIN_EMAIL`、`ADMIN_PASSWORD`，但 `tests/setup.js:10` 與 `tests/acceptance/helpers.js:8` 寫死預設帳密，而 `app.js` 會載入 `.env`。有人改過管理員帳密時，後台相關測試會失敗。建議在 `testEnvironment.js` 固定這兩個值。

### T5. 資料庫防護有兩個小缺口

目前**沒有發現**任何測試違反「Vitest 不得修改專案 `database.sqlite`」：三份 Vitest 設定都先載入 `DATABASE_PATH=':memory:'` 的環境，Integration 另有 SHA-256／大小／mtime 守衛。兩個缺口：

- Unit 與 acceptance 設定沒有雜湊守衛，只靠環境變數。
- `tests/integration/helpers.js:4-15` 的 `resetDatabase()` 會對每個表 `DELETE`，而「確認是記憶體 DB」的斷言在 `beforeEach` 之後才執行。若環境變數被改掉，會先清空真實 DB 才被發現。建議把 `file === ''` 檢查放進 `resetDatabase()` 開頭。

### 其他測試檢查結果

- `.skip` 只有 M1 那一處；未發現 `.only`、`.todo`、`xit`、`xdescribe` 或被註解掉的 `expect`。
- E2E 的 `try/catch` 用於嘗試多個定位器，全部失敗時會拋錯，沒有吞掉失敗。
- Playwright 未設定 `webServer`，CI 只跑 Unit 與 Integration，符合規範。
- `tests/acceptance/`（cancel-order、coupon、order-filter）對應的 Issue A、B、C 功能尚未實作，多數案例預期失敗，不算回歸。**這次沒有執行 acceptance 測試。**

## 8. M2 的重現方式與結果

在**記憶體 SQLite**（`DATABASE_PATH=':memory:'`、`NODE_ENV=test`）以 supertest 呼叫 app 重現。執行前後比對專案 `database.sqlite` 的 SHA-256，**完全一致**，沒有被修改。重現腳本放在 session 的暫存目錄，**沒有加入專案**。

重現步驟（任何人可用 `tests/setup.js` 的 `registerUser` 輔助函式自行驗證）：

1. 註冊使用者取得 JWT。
2. `POST /api/cart`：`{ "productId": <經典紅玫瑰花束 3,980 元，庫存 15>, "quantity": 1 }`。
3. `PATCH /api/cart/:itemId`：`{ "quantity": 1e-300 }` → 回 200。
4. `POST /api/orders`：`{ recipientName, recipientEmail, recipientAddress, "shippingMethod": "convenience_store", "isRemoteArea": false, "isExpress": false }` → 回 **201**。

實測結果：

| 項目 | `quantity = 1e-300` | `quantity = 1.5` |
|---|---|---|
| 建單 HTTP | 201 | 201 |
| `orders.subtotal` | `3.98e-297`（REAL） | 5970（INTEGER，SQLite 把 5970.0 轉為整數） |
| `orders.total_amount` | **60**（只剩超商運費） | 5970 |
| `order_items.quantity` | `1e-300`（REAL） | 1.5（REAL） |
| 商品庫存 | **15 → 15（未扣）** | **15 → 13.5** |

## 9. 確認正常的部分

兩位 reviewer 與主 session 都沒有發現問題的項目：

- 建單、品項快照、扣庫存、清空購物車四步在同一個**同步** `db.transaction()` 內，沒有混入 `await`；整合測試驗證了中途失敗會全數回滾。
- 小計、運費與總額由後端依資料庫價格與 `calculateShipping` 重算，不接受前端傳入的金額、運費、折扣、`status`、`role`；空購物車回 400 `CART_EMPTY`。
- 庫存判斷 `quantity > stock` 正確，剛好等於庫存時可以購買。
- 付款更新都帶 `status = 'pending'` 條件，狀態不會倒退；`markOrderPaid` 重複呼叫冪等。
- 所有 `/api/admin/*` 都掛 `authMiddleware, adminMiddleware`；`/api/orders` 整個 router 要求 JWT，訪客不能建單。
- 購物車 PATCH／DELETE 都有擁有者條件；`getOwnerCondition` 將 JWT 與 session 分成 `user_id`／`session_id`，不會交叉。
- SQL 全部參數化（僅 `owner.field` 與 migration 欄位名為程式內常數的字串拼接，非使用者可控）。
- 密碼以 bcrypt 儲存、回應不含 `password_hash`；JWT 固定 HS256 並有 7 天期限；註冊時 `role` 固定為 `'user'`。
- `verifyCheckMacValue` 使用 `crypto.timingSafeEqual`；`isTradePaid` 比對 `MerchantTradeNo` 與 `TradeAmt`；HashKey／HashIV 不出現在 log 或 API 回應；`buildAioFormHtml` 對欄位值做 HTML 跳脫。
- 審查到的 API 回應皆符合 `{ data, error, message }`。
- 掃描未發現真實 token、私鑰或 API key（`.env.example` 只有佔位值與綠界公開測試參數）。

## 10. 文件與程式不一致

- 程式與 `docs/FEATURES.md` 不符共 4 處，即 M1 至 M4。文件是正確規格，**應修程式而非改文件**。
- Unit/API 測試共 55 項，實際執行 54 項（1 項被 skip）；`docs/ARCHITECTURE.md:112` 記載 Shipping 13 項，實際執行 12 項。恢復 M1 的測試後即一致。

## 11. 建議修復順序

1. **M1**：`shipping.js` 改 `>=`，移除 `it.skip`。改動最小、立即消除前後端金額不一致。
2. **M2**：PATCH 改用 `parsePositiveInteger`，並在建單處加整數防禦檢查，補測試。涉及金額，優先度最高。
3. **M3**：`GET /api/orders/:id` 改用 `findOrderForUser`，補越權測試。
4. **M4**：缺簽章視為失敗，補整合測試。
5. 補齊 T1 列出的測試缺口，再處理 S1（取消／回補庫存，需 migration）與 S2、S5、S6（正式環境啟動檢查，可一次處理）。
6. S3、S4、S7 與 L 系列依排程處理。

## 12. 未涵蓋的範圍

- **未檢查**：`openapi.json` 是否與 JSDoc 同步；`tests/auth.test.js`、`tests/products.test.js`、`tests/adminProducts.test.js`（不在本次範圍）。
- **只做部分檢查**：`productRoutes.js`、`adminProductRoutes.js` 只由 security-reviewer 看過 middleware、輸入驗證與 SQL；`src/middleware/` 只由 security-reviewer 審查，code-reviewer 未涵蓋。
- **未讀取** `.env`（避免接觸真實機密）。請自行執行 `git ls-files .env` 確認它沒有被追蹤。
- **未執行**：acceptance 測試、E2E 測試、對綠界 staging 的任何呼叫。
- reviewer 的結論除標示「已重現」「已核對」外，皆為靜態分析，修復前建議先以測試重現。

## 13. 修復狀態

修復日期：2026-12-26。修復後執行 `npm run test:unit`：8 個檔案、**87 項通過、0 項 skip**（修復前為 54 項通過、1 項 skip）；`npm run test:integration`：**16 項通過**（修復前 10 項）。

**反向驗證**：把新測試放到修復前的原始碼上執行，Unit 有 10 項、Integration 有 7 項失敗，分別對應 M1、M2、M3、M4、S3、L1、L7，證明這些測試抓得到原本的問題，不只是剛好通過。

### 已修復

| ID | 修法 | 測試 |
|---|---|---|
| M1 | `shipping.js` 改為 `>=`；移除 `it.skip`（斷言不變） | `shipping.test.js` 1,500 邊界；`orders.test.js` API 層 1,499／1,500／1,501，與免運時附加費照收 |
| M2 | PATCH 改用 `parsePositiveInteger`（非法值回 400）；建單前拒絕非正整數數量的購物車資料（400 `VALIDATION_ERROR`）；`createOrderFromCart` 再做整數防禦檢查 | `cart.test.js` 11 種非法 body、字串整數、庫存邊界；`orders.test.js` 舊資料 1.5／0.5／1e-300 拒絕建單且不動庫存，修正數量後可下單；整合測試直接呼叫 `createOrderFromCart` 被拒 |
| M3 | `GET /api/orders/:id` 改用 `findOrderForUser`，他人訂單回 404 | `orders.test.js` 他人讀取 404、未登入 401、他人 `check-payment` 404、他人列表與模擬付款 |
| M4 | 缺少 `CheckMacValue` 視同驗證失敗（fail-closed） | 新增 `payment.test.js`；整合測試補「缺簽章」與「簽章正確但交易編號不符」 |
| S3 | `check-payment` 依資料庫實際狀態回覆；已收款但無法標記時回覆如實說明並寫 log | 整合測試兩個競態案例（訂單被改成 `failed`／`paid`） |
| L1 | 訂單編號 UNIQUE 衝突時重新產生並重試，最多 5 次；不改編號格式（整合測試與多處文件依賴 5 碼格式） | 整合測試：撞號後重試成功、連續撞號放棄且完整回滾、非撞號錯誤不重試 |
| L7（逾時） | `queryTradeInfo` 加 10 秒逾時（`AbortSignal.timeout`） | 整合測試確認請求帶有 abort signal；**逾時行為本身未實測**（需等待 10 秒） |
| L9（部分） | 補上 `PATCH /api/cart/:itemId` 與 `GET /api/orders/:id` 的 401／404 說明，並重新生成 `openapi.json` | — |
| T1（大部分） | 補齊 PATCH 非法數量、他人訂單、缺簽章、1,500 邊界、庫存剛好等於購買量與庫存為 0、庫存累加、`X-Session-Id` 單獨建單 401、客戶端金額與狀態須被忽略、session 隔離、JWT 優先與無效 Bearer 不降級、後台訂單詳情 403 與未登入 401、跨使用者 `check-payment` | 見左 |
| T2 | 後台篩選測試改為同時有 pending 與 paid 訂單，並斷言包含與不包含的 ID | `adminOrders.test.js` |
| T3 | 空購物車須為 `CART_EMPTY`、404 須為 `NOT_FOUND`、新增購物車數量須為 1 | `orders.test.js`、`cart.test.js` |
| T4 | `testEnvironment.js` 固定 `ADMIN_EMAIL`／`ADMIN_PASSWORD` | — |
| T5（部分） | 整合測試 `resetDatabase()` 開頭先確認是記憶體 DB，否則拒絕清空 | Unit 與 acceptance 設定的雜湊守衛**未加** |

### 未處理（原因）

| ID | 原因 |
|---|---|
| S1 取消／逾時作廢訂單 | 這是 Issue B 的完整功能，需要重建資料表的 migration，且 `tests/acceptance/` 為助教提供、不得修改，應另案實作 |
| S2、S5、S6、L4 正式環境啟動檢查 | 會改變 production 的啟動行為（缺環境變數就拒絕啟動），需要先確認部署方式再決定 |
| S4 登入速率限制與非同步 bcrypt | 需新增 `express-rate-limit` 依賴與限流政策 |
| S7 前端 CDN 版本與 SRI、CSP | 需鎖定版本並取得 integrity 雜湊，且 CSP 可能影響現有 inline 腳本 |
| L2、L3、L5 | 涉及付款頁存取流程與商業規則（偏遠地區判定），需要先決定做法 |
| L6、L8、L10、L11 | 影響面較大或屬低風險，維持原狀；L9 其餘端點的狀態碼說明、`check-payment` 限流亦未處理 |
| T1 剩餘 | 重複 `check-payment` 冪等，以及 `/ecpay/payment/:id` 存取控制（對應 L2 未修） |
| T5 剩餘 | Unit 與 acceptance 的雜湊守衛 |
