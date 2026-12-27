# Issue Loop

每輪依序判斷，做完一件事就結束本輪。只看自己開的 open Issue。

先在專案根目錄執行（下文的 `issue-loop` 即此腳本）：

```bash
node .claude/skills/work-issue/scripts/issue-loop.js decide
```

依輸出的 `action` 行動，不要自行改判：

1. `SKIP_LOCKED`（任務鎖存在）：本輪跳過，不動標籤、不刪鎖
2. `SKIP_IN_PROGRESS`（有 in-progress）：本輪跳過，保留標籤，不得視為中斷或改為 needs-human
3. `CHECK_CI`（有 in-review）：用 gh pr checks 查 PR 的 CI
   - 確定失敗：依下方「CI 修正」處理
   - 其他情況：等待人工合併，本輪不領新的 Issue
4. `RUN`（有 ready）：用 Skill 工具呼叫 work-issue，參數只給 Issue 編號（不得加 resume）
5. `BLOCKED_BY_FAILURE`（有失敗紀錄）：不呼叫 Skill
6. `WAIT_HUMAN`、`IDLE`：本輪不做事（作業完成後再手動取消排程）
7. `ERROR` 或腳本無法執行：不做任何變更

跳過或無法執行時，說明 `reason`（`ERROR` 另附 `hint`）。

## 失敗紀錄

下列情況執行 `issue-loop failure record '<錯誤關鍵句>'`，不重試，並回報原因與建議修正方式：

- Skill 呼叫失敗：不改用手動照做、不改權限、設定或標籤
- work-issue 在步驟 1 檢查不通過（取不到任務鎖除外）

人工排除後執行 `issue-loop failure clear`。

## CI 修正

1. 工作區必須乾淨，再執行 `issue-loop lock acquire <編號>`；任一不成立就結束本輪
2. 修正輪數以 Issue 上的回報留言計算（只數自己的、本輪動作為 CI 修正者）。已有 3 輪就改為 needs-human 並留言說明
3. 先留一則回報留言，本輪動作寫 CI 修正
4. 切到 PR 分支（只用 `git pull --ff-only`），用 gh run view <run id> --log-failed 取得 log，交給 test-runner 分析後修正
5. 本機測試通過，且 PR 仍是 OPEN，才套用 git-commit 的訊息格式 commit 並推送該分支（啟動 Loop 即已授權，不必詢問）
6. 另留言補上結果與 CI 狀態（開頭不用 `Loop 回報｜`）

取得鎖之後，不論完成或提前結束，都要執行 `issue-loop lock release <token>`。

## 邊界

- 同時只處理一個 Issue，只處理自己開的 Issue
- 不得合併 PR、推 main、force push 或 amend，不得修改 tests/acceptance/
- 不得移除別人的任務鎖
- 停止只代表結束本輪或本次任務，不取消排程

## 每輪回報

本輪有動作，就在該 Issue 留言（跳過、等待不算）：

Loop 回報｜Issue #<編號>｜第 <N> 輪
- 本輪動作：
- CI 狀態：
- 下一步：
