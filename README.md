# 存活監控

## 用途

監控 5 個主站，包含 27 個 HTTPS 探測點及 1 個外部合成監控探測點，記錄目前狀態、連續存活時間與近期中斷。公開頁面和資料只用代號，不公開受監控的網址。

## 架構

依照[設計文件](docs/design.md)，`config/sites.json` 定義探測點的代號、標籤和判定規則。Probe 工作流程以 Node.js 22 執行 `scripts/probe.mjs`，讀取上一版結果，並用單一提交覆寫 `data` 分支。該分支只存 `status.json`。

GitHub Pages 提供 `site/index.html`，由瀏覽器讀取 `data` 分支的資料。網址未設定或讀取失敗時，頁面改用 `site/status.sample.json` 並標示「示範資料」。

## 設定 `TARGETS`

到 GitHub 儲存庫的 **Settings** → **Secrets and variables** → **Actions**，選取 **New repository secret**。名稱填 `TARGETS`，值填探測點 ID 對應設定的 JSON 物件。只檢查 HTTP 狀態時填 HTTPS 網址字串；要檢查內容時填 `url` 和 `expect`：

```json
{
  "s01-a": "https://example.com/",
  "s01-b": { "url": "https://example.com/health", "expect": ["範例關鍵字", "範例識別字"] }
}
```

依 `config/sites.json` 補齊 HTTPS 探測點的 ID。物件只接受 `url` 和選填的 `expect`。`expect` 若有設定，須為至少含一個非空字串的陣列。未設定或格式不合法的 HTTPS 探測點顯示 `unknown`，不發出請求。

有 `expect` 時，逐塊比對 2xx 回應內文的前 2 MB，區分大小寫。找齊關鍵字就停止讀取；重試後仍缺漏時判為 `down`，錯誤類別為 `content`。`anyResponse` 只影響 4xx，不會略過內容比對。

實際網址和關鍵字只放在 secret。關鍵字請選不會出現在輸出 JSON 的獨特字詞，避免使用 `up`、`down`、`error`、`status`、`label` 等欄位名或狀態值。外洩檢查不分大小寫；只要輸出 JSON 含有任一關鍵字，整次探測就會以 `leak-check` 中止，不發布新資料。

## 調整探測規則

- 在 `config/sites.json` 的主站物件中設定 `degradedMs`（與 `code`、`probes` 同層）。單位是毫秒，須為正整數。回應超過門檻時判為 `degraded`。目前只有 S-05 設為 8000 ms，其餘主站沿用預設的 3000 ms。
- 在探測點物件中設定 `anyResponse: true`，可把 4xx 視為有回應。目前僅 `s05-o` 開啟。回應過慢或憑證剩不到 14 天仍會判為 `degraded`；5xx 或無回應仍會重試一次，重試失敗才判為 `down`。
- 探測點的 `source` 目前只接受 `"booking"`。有此欄位的探測點不需要 `TARGETS` 設定，也不發出 HTTP 探測請求。

以上欄位都可省略。填入不合法的值時，探測會以 `sites-config` 結束，不發布新資料。

## 外部合成監控

| 探測點 | 結果來源 | `source` |
|---|---|---|
| S-02·C | 外部合成監控 | `booking` |

Probe 從 `booking` 分支讀取 `booking.json`。檔案格式如下，`status` 只接受 `up` 或 `down`，`checkedAt` 須為 ISO 8601 UTC 時間：

```json
{"schema":1,"status":"up","checkedAt":"2026-12-11T04:59:01Z"}
```

75 分鐘內的結果沿用檔案內的狀態；`down` 的錯誤類別是 `synthetic`。檔案缺漏、格式錯誤、超過 75 分鐘，或時間比現在晚超過 5 分鐘時，判為 `unknown`，錯誤類別是 `stale`，不觸發中斷通知。

本機執行時，用 `BOOKING_STATUS` 指定結果檔。未指定時，S-02·C 會顯示 `unknown`。

## 接收中斷通知

資料發布成功後，探測點轉為 `down` 時會開立 `outage` issue，例如 `S-05·O 中斷`。已有開啟中的 issue 就不重複開立。第一次沒有上一版資料時，只為目前中斷且沒有開啟中 issue 的探測點開立。從 `down` 恢復為 `up` 或 `degraded` 時，程式留言後關閉對應的 issue；`unknown` 不視為恢復。

若要在 issue 附上狀態頁連結，到儲存庫的 **Settings** → **Secrets and variables** → **Actions** → **Variables**，設定 repo variable `STATUS_PAGE_URL` 為公開頁面網址。未設定時不顯示連結。通知失敗不影響已發布的探測結果。

## 設定頁面的資料網址

在 `site/index.html` 找到名稱為 `status-url` 的 `<meta>`，將它的 `content` 設為下列網址，並換掉 `<owner>` 和 `<repo>`：

```text
https://raw.githubusercontent.com/<owner>/<repo>/data/status.json
```

公開頁面需要能匿名讀取這份資料。可到 **Actions** 手動執行 **Probe**，先產生第一份 `status.json`。

## 開啟 GitHub Pages

到儲存庫的 **Settings** → **Pages**，將 **Source** 設為 **GitHub Actions**。初次部署可到 **Actions** 手動執行 **Pages**。

## 本機測試

在專案資料夾用 Node.js 22 執行測試。探測與通知的測試都使用模擬的網路回應：

```sh
npm test
```

以下指令實際探測範例網址，將結果寫到暫存資料夾：

```sh
tmp_dir="$(mktemp -d)"
TARGETS='{"s01-a":"https://example.com/"}' \
  OUT_STATUS="$tmp_dir/status.json" \
  node scripts/probe.mjs
```

下次執行可用 `PREV_STATUS` 指定上一版檔案，並用 `OUT_STATUS` 指定新的輸出檔。

## GitHub 排程限制

排程每 5 分鐘觸發一次，但 GitHub 可能延遲或略過。5 分鐘是目標，實際間隔以執行紀錄為準。Pages 只在 `main` 的 `site/` 變更或手動執行時部署，不會每次探測都部署。
