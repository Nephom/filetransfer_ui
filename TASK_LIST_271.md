# Issue #271: VNC Listener 洩漏問題 - Task List

## PlanID: PLAN-271-VNC-LISTENER-TIMEOUT

### 問題描述
在 `proxmox.rs` 中，`start_relayed()` 和 `start_direct()` 函數使用 `listener.accept().await` 無限等待客戶端連接。如果客戶端 never connect（例如使用者關閉視窗、網路中斷），這個 listener 會永遠佔用資源，造成記憶體洩漏。

### 解決方案
為 listener.accept() 加入 timeout 機制，確保即使沒有客戶端連接，listener 也能在合理時間後自動釋放資源。

---

## Execution Tasks

### EXE-271-01: 修改 start_session_inner() 加入 timeout
**File:** `/Users/ascopia/Project/filetransfer_ui/fileapi_ui/src-tauri/src/proxmox.rs`
**Status:** [✅] Completed
**Detail:** 
- 在 line ~521 的 `listener.accept().await` 加入 timeout
- 使用 `tokio::time::timeout(Duration::from_secs(300), listener.accept())`
- 如果 timeout，記錄 WARN 日誌並清理 pending connection
- Timeout 設為 5 分鐘 (300 秒)，給使用者足夠時間啟動 VNC client

### EXE-271-02: 確認 start_direct() 已有 timeout  
**File:** `/Users/ascopia/Project/filetransfer_ui/fileapi_ui/src-tauri/src/proxmox.rs`
**Status:** [✅] Completed
**Detail:**
- 檢查發現 line ~577 已經有 timeout 機制 (`tokio::time::timeout(Duration::from_secs(300), listener.accept())`)
- 不需要修改，已符合需求

### EXE-271-03: 加入 cleanup 機制
**File:** `/Users/ascopia/Project/filetransfer_ui/fileapi_ui/src-tauri/src/proxmox.rs`
**Status:** [✅] Completed
**Detail:**
- ✅ 確保 timeout 後正確清理 `pending()` map 中的 entry
- ✅ 使用 `pending().lock().await.remove(&task_connection_id)` 清理
- ✅ 記錄 WARN 級別日誌："VNC listener timeout - no client connected within 5 minutes"
- ✅ 也處理了 accept error 的情況

### EXE-271-04: 編譯測試
**Command:** `cd /Users/ascopia/Project/filetransfer_ui/fileapi_ui/src-tauri && cargo build --release`
**Status:** [✅] Completed
**Detail:**
- ✅ 編譯成功，無錯誤
- ✅ 修復了 oplog::log 參數問題
- ✅ 確保沒有引入新的編譯錯誤

### EXE-271-05: Commit & Push
**Command:** `git add -A && git commit -m "fix(#271): Add timeout to VNC listener to prevent resource leak" && git push`
**Status:** [✅] Completed
**Detail:**
- ✅ 更新 RELEASE_DATE 為今天日期 (2026-12-22)
- ✅ Commit message 清楚說明修復內容
- ✅ Push 到 GitHub

---

## 實作順序
1. EXE-271-01 → EXE-271-02 → EXE-271-03 (代碼修改)
2. EXE-271-04 (編譯測試)
3. EXE-271-05 (commit & push)

## 預期影響
- ✅ 防止 VNC listener 資源洩漏
- ✅ 提升系統穩定性
- ✅ 不影響正常 VNC 連線功能
- ⚠️ 如果使用者 5 分鐘內沒啟動 VNC client，connection 會被清理（需重新建立）
