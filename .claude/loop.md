# Issue Loop

每輪最多做一件事就結束本輪。只看自己開的 open Issue；CLOSED Issue 一律忽略（即使還掛著標籤）。

## 第 1 步：判斷

在專案根目錄執行（唯讀）：

```bash
node .claude/skills/work-issue/scripts/issue-loop.js decide
```

只依輸出的 `action` 行動，不要自己改用別的判斷：

| action | 本輪做什麼 |
|--------|-----------|
| `SKIP_LOCKED` | 跳過。不動標籤、不刪鎖。回報 `reason` |
| `SKIP_IN_PROGRESS` | 跳過。**保留 `in-progress`**，不得視為異常中斷、不得改成 `needs-human`。回報 `reason` |
| `CHECK_CI` | 見下方「CI 檢查」 |
| `RUN` | 用 Skill 工具呼叫 `work-issue`，參數只給 Issue 編號（**不得加 `resume`**） |
| `BLOCKED_BY_FAILURE` | 不呼叫 Skill。回報 `reason` |
| `WAIT_HUMAN` | 不做事，列出等待人工的 Issue |
| `IDLE` | 不做事，等待下一輪 |
| `ERROR` | 不做任何變更。回報 `reason` 與 `hint` |

腳本本身無法執行（找不到檔案、權限被拒、沒有 `node`）→ 回報原因，本輪結束，不要改用手動判斷。

## Skill 呼叫失敗

Skill 工具回錯（找不到、不允許模型呼叫、權限被拒等）時：

1. **不重試**、不改用手動照著 SKILL.md 做、不改權限或設定、不改 Issue 標籤。
2. 記錄一次，之後各輪會得到 `BLOCKED_BY_FAILURE`：
   `node .claude/skills/work-issue/scripts/issue-loop.js failure record '<錯誤關鍵句>'`
3. 向使用者回報：錯誤訊息、可能原因、建議修正方式（例如檢查 `SKILL.md` 的 `disable-model-invocation`、權限設定、是否在專案根目錄啟動）。

## Skill 在步驟 1 檢查不通過

`work-issue` 因工作區不乾淨、已有分支或 PR 等原因在步驟 1 停止時，標籤仍是 `ready`。用同一個 `failure record` 指令記下原因，避免每輪重複同一個錯誤，並告訴使用者：排除後執行 `failure clear`。取不到任務鎖（另一個任務在跑）不算失敗，不要記錄。

## CI 檢查（`CHECK_CI`）

`in-review` 代表等待人工合併。用 `gh pr list --state open --json number,headRefName,closingIssuesReferences` 找出對應 PR，再用 `gh pr checks <PR>` 查看。

- 通過、執行中、沒有檢查、找不到開啟中的 PR：不做任何事，本輪不領新 Issue。
- 只有**確定失敗**才修正，順序如下：
  1. 工作區必須乾淨（`git status --porcelain` 無輸出），否則回報後結束本輪。
  2. 取得任務鎖 `... issue-loop.js lock acquire <Issue 編號>`；取不到就結束本輪。
  3. 修正輪數以 Issue 上的回報留言計算：只數作者是自己、以 `Loop 回報｜` 開頭且「本輪動作」為 CI 修正的留言。已有 3 則 → 改為 `needs-human` 並留言說明，不再修。
  4. **先**依「每輪回報」格式在 Issue 留言，「本輪動作」寫 CI 修正（中斷也會計入次數）。
  5. 切到 PR 的分支（`git switch`，只用 `git pull --ff-only` 更新）。用 `gh run view <run id> --log-failed` 取得 log 交給 `test-runner` 分析，修正、本機測試通過後，套用 `git-commit` skill 的訊息格式直接 commit。啟動 Loop 即已授權在該 PR 分支上 commit，不必停下來問；不含 push `main`、amend 或改寫歷史。
  6. 推送前再查 `gh pr view <PR> --json state`，必須仍是 `OPEN`。只推該分支。
  7. 另留一則留言補上修正結果、CI 狀態與下一步（不以 `Loop 回報｜` 開頭，避免重複計算），`lock release <token>`。

  取得鎖之後，**任何提前結束**（超過 3 輪、`pull` 失敗、本機測試沒通過、PR 已合併或關閉、權限被拒）都要先 `lock release <token>` 再結束本輪。

## 邊界

- 同時只處理一個 Issue。
- 不得合併 PR、不得推 `main`、不得 force push、不得修改 `tests/acceptance/`。
- 不得自行移除別人的任務鎖。
- **停止**只代表結束本輪或本次 Issue 任務。不要因此取消排程；排程只由使用者取消。
- `needs-human` 的 Issue 不處理，但不擋住其他 `ready` Issue。

## 每輪回報

每輪在對話中用一兩句說明 action 與原因。本輪有動作，就在該 Issue 留言（跳過、等待不算動作）：

```
Loop 回報｜Issue #<編號>｜第 <N> 輪
- 本輪動作：
- CI 狀態：
- 下一步：
```

`<N>` 是該 Issue 上自己的 `Loop 回報｜` 留言數加 1。
