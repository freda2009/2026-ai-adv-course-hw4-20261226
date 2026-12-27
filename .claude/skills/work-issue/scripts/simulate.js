// 模擬驗證：只用假資料與臨時狀態目錄，不連 GitHub、不改真實鎖。
// 執行：node .claude/skills/work-issue/scripts/simulate.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const SCRIPT = path.join(__dirname, 'issue-loop.js');
const issue = (number, labels, extra = {}) => ({
  number,
  state: 'OPEN',
  author: { login: 'me' },
  labels: labels.map((name) => ({ name })),
  createdAt: `2026-01-${String(number).padStart(2, '0')}T00:00:00Z`,
  ...extra,
});

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-loop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync('node', [SCRIPT, ...args, '--state-dir', dir], { encoding: 'utf8' });
    return { code: r.status, ...JSON.parse(r.stdout) };
  };
  const decide = (issues) => {
    const file = path.join(dir, 'issues.json');
    fs.writeFileSync(file, JSON.stringify({ me: 'me', issues }));
    return run('decide', '--issues-file', file);
  };
  return { dir, run, decide };
}

test('無開啟中的 Issue', (t) => {
  assert.equal(sandbox(t).decide([]).action, 'IDLE');
});

test('CLOSED 與他人的 Issue 不影響 Loop', (t) => {
  const r = sandbox(t).decide([
    issue(1, ['in-review'], { state: 'CLOSED' }),
    issue(2, ['ready'], { author: { login: 'other' } }),
    issue(3, ['ready']),
  ]);
  assert.deepEqual([r.action, r.issue], ['RUN', 3]);
});

test('ready：取最早建立者', (t) => {
  const r = sandbox(t).decide([issue(7, ['ready']), issue(5, ['ready'])]);
  assert.deepEqual([r.action, r.issue], ['RUN', 5]);
});

test('in-progress：跳過，不領新的', (t) => {
  const r = sandbox(t).decide([issue(4, ['in-progress']), issue(5, ['ready'])]);
  assert.deepEqual([r.action, r.issue], ['SKIP_IN_PROGRESS', 4]);
});

test('in-review：只檢查 CI，不領新的', (t) => {
  const r = sandbox(t).decide([issue(4, ['in-review']), issue(5, ['ready'])]);
  assert.deepEqual([r.action, r.issue], ['CHECK_CI', 4]);
});

test('needs-human：等待人工', (t) => {
  const r = sandbox(t).decide([issue(4, ['needs-human'])]);
  assert.deepEqual([r.action, r.needsHuman], ['WAIT_HUMAN', [4]]);
});

test('needs-human 不擋其他 ready，但同時掛 ready 者不領', (t) => {
  const r = sandbox(t).decide([issue(4, ['needs-human', 'ready']), issue(5, ['ready'])]);
  assert.deepEqual([r.action, r.issue], ['RUN', 5]);
});

test('Skill 無法呼叫：記錄後不重試，清除後恢復', (t) => {
  const s = sandbox(t);
  s.run('failure', 'record', 'Skill work-issue cannot be used due to disable-model-invocation');
  assert.equal(s.decide([issue(5, ['ready'])]).action, 'BLOCKED_BY_FAILURE');
  assert.equal(s.decide([issue(5, ['ready'])]).action, 'BLOCKED_BY_FAILURE');
  s.run('failure', 'clear');
  assert.equal(s.decide([issue(5, ['ready'])]).action, 'RUN');
});

test('Skill 無法呼叫：設定變更後（指紋不同）自動解除', (t) => {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.dir, 'issue-loop.failure.json'),
    JSON.stringify({ fingerprint: 'old-config', message: 'x' }));
  assert.equal(s.decide([issue(5, ['ready'])]).action, 'RUN');
});

test('任務中斷：鎖留著就一直跳過；逾時只提示、不解鎖', (t) => {
  const s = sandbox(t);
  s.run('lock', 'acquire', '5');
  const owner = path.join(s.dir, 'issue-loop.lock', 'owner.json');
  const data = JSON.parse(fs.readFileSync(owner));
  fs.writeFileSync(owner, JSON.stringify({ ...data, startedAt: '2000-01-01T00:00:00Z' }));
  const r = s.decide([issue(5, ['in-progress'])]);
  assert.equal(r.action, 'SKIP_LOCKED');
  assert.match(r.reason, /人工/);
  assert.ok(fs.existsSync(owner));
});

test('任務中斷但鎖不存在：保留 in-progress', (t) => {
  assert.equal(sandbox(t).decide([issue(5, ['in-progress'])]).action, 'SKIP_IN_PROGRESS');
});

test('重複觸發：8 個同時搶鎖只有 1 個成功', async (t) => {
  const s = sandbox(t);
  const codes = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
    spawn('node', [SCRIPT, 'lock', 'acquire', '5', '--state-dir', s.dir], { stdio: 'ignore' })
      .on('close', resolve);
  })));
  assert.equal(codes.filter((c) => c === 0).length, 1);
  assert.equal(codes.filter((c) => c === 3).length, 7);
  assert.equal(s.decide([issue(5, ['ready'])]).action, 'SKIP_LOCKED');
});

test('鎖只能由持有者釋放', (t) => {
  const s = sandbox(t);
  const { token } = s.run('lock', 'acquire', '5');
  assert.equal(s.run('lock', 'release', 'wrong').released, false);
  assert.equal(s.run('lock', 'release', token).released, true);
  assert.equal(s.run('lock', 'status').locked, false);
});

test('資料讀取失敗回 ERROR', (t) => {
  const r = sandbox(t).run('decide', '--issues-file', '/nonexistent');
  assert.deepEqual([r.action, r.code], ['ERROR', 1]);
});
