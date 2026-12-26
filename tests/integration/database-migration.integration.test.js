const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const PROJECT_ROOT = path.resolve(__dirname, '../..');

// 最早期的 orders 結構：沒有 merchant_trade_no、配送快照與優惠碼欄位
const LEGACY_ORDERS_SCHEMA = `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user', 'admin')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE orders (
    id TEXT PRIMARY KEY,
    order_no TEXT UNIQUE NOT NULL,
    user_id TEXT NOT NULL,
    recipient_name TEXT NOT NULL,
    recipient_email TEXT NOT NULL,
    recipient_address TEXT NOT NULL,
    total_amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'paid', 'failed')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
`;

const ORDER_COLUMNS_ADDED_BY_MIGRATIONS = [
  'merchant_trade_no',
  'subtotal',
  'shipping_fee',
  'shipping_method',
  'is_remote_area',
  'is_express',
  'discount',
  'coupon_code'
];

describe('Database migration for existing databases', () => {
  let tempDirectory;
  let databaseFile;

  beforeEach(() => {
    tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'flower-migration-'));
    databaseFile = path.join(tempDirectory, 'legacy.sqlite');

    // 建立舊版資料庫：一位會員與一筆舊訂單（總額 1,234 元，沒有任何運費或優惠碼欄位）
    const legacy = new Database(databaseFile);
    legacy.exec(LEGACY_ORDERS_SCHEMA);
    legacy.prepare(
      'INSERT INTO users (id, email, password_hash, name) VALUES (?, ?, ?, ?)'
    ).run('legacy-user', 'legacy@example.com', 'not-a-real-hash', '舊會員');
    legacy.prepare(
      `INSERT INTO orders (id, order_no, user_id, recipient_name, recipient_email, recipient_address, total_amount, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('legacy-order', 'ORD-20250101-OLD01', 'legacy-user', '舊收件人', 'old@example.com', '舊地址', 1234, 'paid');
    legacy.close();
  });

  afterEach(() => {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  });

  // database.js 在載入時就會建立資料表並執行 migration，而且是單例：
  // 在獨立的 Node 行程中載入，指向這個臨時檔案，才不會碰到測試用的記憶體資料庫或專案的 database.sqlite
  function startServerAgainstDatabase() {
    expect(databaseFile.startsWith(os.tmpdir())).toBe(true);
    execFileSync(process.execPath, ['-e', "require('./src/database')"], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, NODE_ENV: 'test', DATABASE_PATH: databaseFile },
      stdio: 'pipe'
    });
  }

  function readOrderColumns() {
    const db = new Database(databaseFile, { readonly: true });
    try {
      return db.prepare('PRAGMA table_info(orders)').all();
    } finally {
      db.close();
    }
  }

  function readLegacyOrder() {
    const db = new Database(databaseFile, { readonly: true });
    try {
      return {
        order: db.prepare(
          `SELECT order_no, status, total_amount, subtotal, shipping_fee, shipping_method,
                  is_remote_area, is_express, discount, coupon_code, merchant_trade_no
           FROM orders WHERE id = 'legacy-order'`
        ).get(),
        orderCount: db.prepare('SELECT COUNT(*) AS n FROM orders').get().n
      };
    } finally {
      db.close();
    }
  }

  it('adds every missing order column to an existing database', () => {
    const columnsBefore = readOrderColumns().map(column => column.name);
    for (const column of ORDER_COLUMNS_ADDED_BY_MIGRATIONS) {
      expect(columnsBefore).not.toContain(column);
    }

    startServerAgainstDatabase();

    const byName = Object.fromEntries(readOrderColumns().map(column => [column.name, column]));
    for (const column of ORDER_COLUMNS_ADDED_BY_MIGRATIONS) {
      expect(byName).toHaveProperty(column);
    }
    expect(byName.discount).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '0' });
    expect(byName.coupon_code).toMatchObject({ type: 'TEXT', notnull: 0 });
  });

  it('keeps a legacy order unchanged: no discount, no coupon, same total', () => {
    startServerAgainstDatabase();

    const { order, orderCount } = readLegacyOrder();
    expect(orderCount).toBe(1);
    expect(order).toMatchObject({
      order_no: 'ORD-20250101-OLD01',
      status: 'paid',
      total_amount: 1234,
      // 舊訂單沒有小計快照：以總額回填，所以「小計 - 折扣 + 運費」仍等於總額
      subtotal: 1234,
      shipping_fee: 0,
      discount: 0,
      coupon_code: null
    });
    expect(order.subtotal - order.discount + order.shipping_fee).toBe(order.total_amount);
  });

  it('can run again on an already migrated database without errors or changes', () => {
    startServerAgainstDatabase();
    const afterFirstRun = readLegacyOrder();

    expect(() => startServerAgainstDatabase()).not.toThrow();

    expect(readLegacyOrder()).toEqual(afterFirstRun);
  });
});
