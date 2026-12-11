# 存活監控

## 用途

監控 5 個主站、共 27 個 HTTPS 探測點，記錄目前狀態、連續存活時間與近期中斷。公開頁面和資料只用代號，不公開受監控的網址。

## 架構

依照[設計文件](docs/design.md)，`config/sites.json` 定義探測點的代號、標籤和判定規則。Probe 工作流程以 Node.js 22 執行 `scripts/probe.mjs`，讀取上一版結果，並用單一提交覆寫 `data` 分支。該分支只存 `status.json`。

GitHub Pages 提供 `site/index.html`，由瀏覽器讀取 `data` 分支的資料。網址未設定或讀取失敗時，頁面改用 `site/status.sample.json` 並標示「示範資料」。

## 設定 `TARGETS`

到 GitHub 儲存庫的 **Settings** → **Secrets and variables** → **Actions**，選取 **New repository secret**。名稱填 `TARGETS`，值填探測點 ID 對應 HTTPS 網址的 JSON 物件：

```json
{
  "s01-a": "https://example.com/",
  "s01-b": "https://example.com/health"
}
```

依 `config/sites.json` 補齊要監控的 ID。未設定的探測點顯示 `unknown`。實際網址只放在 secret，不寫入儲存庫。

## 調整探測規則

- 在 `config/sites.json` 的主站物件中設定 `degradedMs`（與 `code`、`probes` 同層）。單位是毫秒，須為正整數。回應超過門檻時判為 `degraded`。目前只有 S-05 設為 8000 ms，其餘主站沿用預設的 3000 ms。
- 在探測點物件中設定 `anyResponse: true`，可把 4xx 視為有回應。目前僅 `s05-o` 開啟。回應過慢或憑證剩不到 14 天仍會判為 `degraded`；5xx 或無回應仍會重試一次，重試失敗才判為 `down`。

兩個欄位都可省略。填入不合法的值時，探測會以 `sites-config` 結束，不發布新資料。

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
