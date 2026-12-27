#!/usr/bin/env node
/**
 * Issue Loop 的判斷與鎖定工具。不寫 GitHub，只讀取；寫入僅限 .git/ 內的狀態檔。
 *
 *   decide [--issues-file <json>]     本輪該做什麼（輸出 JSON）
 *   lock acquire <issue>              原子取得任務鎖，輸出 token
 *   lock status
 *   lock release <token>
 *   failure record <訊息>             記下呼叫失敗，相同設定下不再重試
 *   failure clear                     人工修復環境問題後清除
 *
 * --state-dir <dir> 只供測試使用，預設為 git common dir（不會弄髒工作區）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const STALE_HOURS = 2;
const SKILL_DIR = path.resolve(__dirname, '..');
const CONFIG_FILES = [
  path.join(SKILL_DIR, 'SKILL.md'),
  path.resolve(SKILL_DIR, '../../loop.md'),
  __filename,
];

const args = process.argv.slice(2);
function option(name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined) throw new Error(`${name} 缺少參數值`);
  args.splice(i, 2);
  return value;
}

function output(data) {
  process.stdout.write(`${JSON.stringify(data)}\n`);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return { corrupted: true };
  }
}

function fingerprint() {
  const hash = crypto.createHash('sha256');
  for (const file of CONFIG_FILES) {
    hash.update(fs.existsSync(file) ? fs.readFileSync(file) : 'missing');
  }
  return hash.digest('hex').slice(0, 16);
}

function loadIssues(file) {
  if (file) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const gh = (a) => execFileSync('gh', a, { encoding: 'utf8' });
  const me = gh(['api', 'user', '-q', '.login']).trim();
  const list = JSON.parse(
    gh(['issue', 'list', '--author', '@me', '--state', 'open', '--limit', '200',
      '--json', 'number,state,labels,author,createdAt'])
  );
  return { me, issues: list };
}

function decide(paths, issuesFile) {
  // 鎖要最先檢查：有任務在跑時，連 GitHub 都不需要查
  const lock = readJson(paths.lock);
  if (fs.existsSync(paths.lockDir)) {
    const ageHours = lock && lock.startedAt
      ? (Date.now() - Date.parse(lock.startedAt)) / 3600000
      : null;
    const stale = ageHours === null || ageHours > STALE_HOURS;
    return {
      action: 'SKIP_LOCKED',
      issue: (lock && lock.issue) || null,
      reason: stale
        ? '任務鎖存在過久或內容不完整，可能已中斷但無法確認；保留標籤與鎖，請人工檢查'
        : '已有任務執行中，本輪跳過',
    };
  }

  const { me, issues } = loadIssues(issuesFile);
  if (!me || !Array.isArray(issues)) throw new Error('Issue 資料格式錯誤');
  const mine = issues
    .filter((i) => i.state === 'OPEN' && i.author && i.author.login === me)
    .map((i) => ({ ...i, names: i.labels.map((l) => l.name) }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.number - b.number);
  const having = (label) => mine.filter((i) => i.names.includes(label));
  const waitingHuman = having('needs-human').map((i) => i.number);
  const result = (action, issue, reason) => ({ action, issue, reason, needsHuman: waitingHuman });

  const inProgress = having('in-progress')[0];
  if (inProgress) {
    return result('SKIP_IN_PROGRESS', inProgress.number,
      '無法確認任務是否中斷，保留 in-progress；若確定已中斷，請人工執行 /work-issue <編號> resume');
  }

  const inReview = having('in-review').filter((i) => !i.names.includes('needs-human'))[0];
  if (inReview) {
    return result('CHECK_CI', inReview.number, '等待人工合併；只在 CI 失敗時處理');
  }

  const ready = having('ready').find((i) => !i.names.includes('needs-human'));
  if (ready) {
    const failure = readJson(paths.failure);
    if (failure && (failure.corrupted || failure.fingerprint === fingerprint())) {
      return result('BLOCKED_BY_FAILURE', ready.number,
        `上次呼叫失敗且設定未變更，不重試：${failure.message || '失敗紀錄毀損'}。` +
        '請修正設定（SKILL.md／loop.md 變更後自動解除），或排除環境問題後執行 failure clear');
    }
    return result('RUN', ready.number, '取建立時間最早的 ready Issue');
  }

  if (waitingHuman.length) return result('WAIT_HUMAN', null, '只有 needs-human，等待人工處理');
  return result('IDLE', null, '沒有可處理的 Issue');
}

function main() {
  const stateOverride = option('--state-dir');
  const issuesFile = option('--issues-file');
  const stateDir = stateOverride || path.resolve(
    execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim()
  );
  const lockDir = path.join(stateDir, 'issue-loop.lock');
  const paths = {
    lockDir,
    lock: path.join(lockDir, 'owner.json'),
    failure: path.join(stateDir, 'issue-loop.failure.json'),
  };
  const [command, sub, value] = args;

  if (command === 'decide') return output(decide(paths, issuesFile));

  if (command === 'lock' && sub === 'acquire') {
    if (!/^[1-9]\d*$/.test(value || '')) throw new Error('lock acquire 需要正整數 Issue 編號');
    try {
      fs.mkdirSync(lockDir); // 原子操作：同時只有一個呼叫者能建立成功
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      output({ acquired: false, holder: readJson(paths.lock) });
      process.exitCode = 3;
      return undefined;
    }
    const owner = {
      issue: Number(value),
      token: crypto.randomUUID(),
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(paths.lock, JSON.stringify(owner));
    return output({ acquired: true, ...owner });
  }

  if (command === 'lock' && sub === 'status') {
    return output({ locked: fs.existsSync(lockDir), holder: readJson(paths.lock) });
  }

  if (command === 'lock' && sub === 'release') {
    const owner = readJson(paths.lock);
    if (!owner || !value || owner.token !== value) {
      output({ released: false, reason: 'token 不符或沒有鎖；不得移除他人的鎖' });
      process.exitCode = 3;
      return undefined;
    }
    fs.rmSync(lockDir, { recursive: true });
    return output({ released: true });
  }

  if (command === 'failure' && sub === 'record') {
    if (!value) throw new Error('failure record 需要錯誤訊息');
    const record = { fingerprint: fingerprint(), message: value, at: new Date().toISOString() };
    fs.writeFileSync(paths.failure, JSON.stringify(record));
    return output({ recorded: true });
  }

  if (command === 'failure' && sub === 'clear') {
    fs.rmSync(paths.failure, { force: true });
    return output({ cleared: true });
  }

  throw new Error(`未知指令：${args.join(' ')}`);
}

try {
  main();
} catch (err) {
  output({
    action: 'ERROR',
    reason: String(err.message).split('\n')[0],
    hint: '檢查 gh auth status、網路、是否位於 git repository；本輪不做任何變更',
  });
  process.exitCode = 1;
}
