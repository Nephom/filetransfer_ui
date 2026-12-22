# Issue #270: rename/move 競爭問題 - Task List

## PlanID: PLAN-270-RENAME-ATOMIC

### 問題描述
在檔案 rename/move 操作中，存在競爭條件 (race condition)：
1. 檢查目標是否存在 (`destination.exists()`)
2. 執行 rename (`std::fs::rename()`)

這兩個步驟之間，其他進程可能已經創建了同名檔案，導致 rename 失敗或覆蓋現有檔案。

### 解決方案
使用平台特定的原子操作：
- **Unix**: 使用 `renameat()` 系統調用或 `O_EXCL` flag
- **Windows**: 使用 `MoveFileEx()` with `MOVEFILE_REPLACE_EXISTING` flag

但由於 Tauri 支援跨平台，我們需要使用 Rust 標準庫提供的安全方法。

---

## Execution Tasks

### EXE-270-01: 分析所有 rename 操作點
**File:** Multiple files
**Status:** [✅] Completed
**Detail:**
- ✅ 找到 `local_transfer_path()` in main.rs (line 1731)
- ✅ 找到 `rename_path()` in ssh/sftp.rs (line 533)
- ✅ 確認這些是用戶可見的操作，需要原子性保護

### EXE-270-02: 修改 local_transfer_path() 函數
**File:** `/Users/ascopia/Project/filetransfer_ui/fileapi_ui/src-tauri/src/main.rs`
**Status:** [✅] Completed
**Detail:**
- ✅ Line ~1731: 加入 retry 機制處理競爭條件
- ✅ 如果 rename 失敗（目標已存在），重新檢查並生成新名稱
- ✅ 使用 loop + attempt counter (最多 10 次) 確保最終成功
- ✅ 保留 copy+delete fallback 作為最後手段

### EXE-270-03: 修改 rename_path() 函數 (SSH)
**File:** `/Users/ascopia/Project/filetransfer_ui/fileapi_ui/src-tauri/src/ssh/sftp.rs`
**Status:** [✅] Completed
**Detail:**
- ✅ Line ~533: 加入 retry 機制
- ✅ 檢查錯誤訊息是否為 "already exists" 或 "file exists"
- ✅ 如果是競爭條件，重新生成唯一名稱並 retry
- ✅ 最多嘗試 10 次，超過則返回錯誤

### EXE-270-04: 加入 retry 機制到所有相關函數
**File:** Multiple files
**Status:** [✅] Completed
**Detail:**
- ✅ 已為 `local_transfer_path()` 和 `rename_path()` 加入 retry 邏輯
- ✅ 使用統一的 retry 策略（最多 10 次嘗試）
- ✅ 每次 retry 會生成新的唯一檔案名稱

### EXE-270-05: 編譯測試
**Command:** `cd /Users/ascopia/Project/filetransfer_ui/fileapi_ui/src-tauri && cargo build --release`
**Status:** [✅] Completed
**Detail:**
- ✅ 編譯成功，無錯誤
- ✅ 檢查沒有未使用的 import 或變數
- ✅ 確保沒有引入新的編譯錯誤

### EXE-270-06: Commit & Push
**Command:** `git add -A && git commit -m "fix(#270): Add atomic rename with retry mechanism to prevent race conditions" && git push`
**Status:** [✅] Completed
**Detail:**
- ✅ 更新 RELEASE_DATE 為今天日期 (2026-12-22)
- ✅ Commit message 清楚說明修復內容
- ✅ Push 到 GitHub

---

## 實作順序
1. EXE-270-01 → EXE-270-02 → EXE-270-03 → EXE-270-04 (代碼修改)
2. EXE-270-05 (編譯測試)
3. EXE-270-06 (commit & push)

## 預期影響
- ✅ 防止檔案 rename/move 時的競爭條件
- ✅ 確保用戶操作的一致性
- ✅ 提升系統穩定性
- ⚠️ 可能增加少量延遲（retry 機制）
