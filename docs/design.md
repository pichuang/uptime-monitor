# 存活監控：設計

## 目的

監控 5 個主站是否可用，以及已連續可用多久。結果放在公開的 GitHub Pages 頁面。公開頁面、資料檔、Actions log 和中斷 issue 都不應顯示受監控的網址、主機名稱、路徑或內容關鍵字。

## 監控對象

| 主站代號 | 探測點 id | 頁面標籤／說明 |
|---|---|---|
| S-01 | s01-a | A |
| S-01 | s01-b | B |
| S-01 | s01-c | C |
| S-02 | s02-a | A |
| S-02 | s02-b | B |
| S-02 | s02-c | C（外部合成監控） |
| S-03 | s03-a | A |
| S-04 | s04-a | A |
| S-05 | s05-a | A |
| S-05 | s05-b | B |
| S-05 | s05-c | C |
| S-05 | s05-d | D |
| S-05 | s05-e | E |
| S-05 | s05-f | F |
| S-05 | s05-g | G |
| S-05 | s05-h | H |
| S-05 | s05-i | I |
| S-05 | s05-j | J |
| S-05 | s05-k | K |
| S-05 | s05-l | L |
| S-05 | s05-m | M |
| S-05 | s05-n | N |
| S-05 | s05-o | O |
| S-05 | s05-p | P |
| S-05 | s05-q | Q |
| S-05 | s05-r | R |
| S-05 | s05-s | S |
| S-05 | s05-t | T |

主站另有中文代號，頁面的主站列會顯示：S-01 飛機、S-02 順流、S-03 大銘、S-04 黑空、S-05 無名。這些也是代號，不是站台名稱。

**頁面與 repo 一律不出現受監控站台的網域、網址、真實名稱或用途描述**。代號與實際站台的對照只存在使用者自己手上與 secret 裡。

公開設定在 `config/sites.json`，包含主站代號、探測點 ID、標籤及探測規則。實際探測網址和內容關鍵字只放在 repo secret `TARGETS`，格式是探測點 ID 對設定的 JSON 物件：

```json
{
  "s01-a": "https://example.com/",
  "s01-b": { "url": "https://example.com/health", "expect": ["範例關鍵字"] }
}
```

值可以是 HTTPS 網址字串，或只含 `url` 和選填 `expect` 的物件。`url` 必須是有效的 HTTPS 網址；`expect` 必須是至少含一個非空字串的陣列。遇到未知鍵或不合法的值時，該探測點為 `unknown`，錯誤類別為 `config`，不發出請求；其他探測點照常執行。

## 架構

```
.github/workflows/probe.yml   每 5 分鐘 + 手動；跑 scripts/probe.mjs，結果推到 data 分支
.github/workflows/pages.yml   main 的 site/ 變動時部署 GitHub Pages
scripts/probe.mjs             探測、計算狀態、更新 state，寫出 status.json
scripts/alert.mjs             資料發布後比對狀態，開立或關閉中斷 issue
scripts/lib/*.mjs             可測試的純函式
test/*.test.mjs               node:test 單元測試
config/sites.json             公開設定
site/index.html               統合監視盤正式頁（單檔，CSS／JS 內嵌）
site/status.sample.json       本機開發用的範例資料
```

- **資料分支 `data`**：只放 `status.json`。每次探測後以單一 orphan commit 強制推送（`git push --force`），避免每 5 分鐘一個 commit 讓 main 歷史膨脹。
- **外部合成監控分支 `booking`**：Probe 讀取該分支的 `booking.json`，並以 `BOOKING_STATUS` 傳入暫存檔路徑。分支不存在時略過；查詢或抓取失敗時記錄警告，其他探測點照常執行。
- **頁面讀資料**：`site/index.html` 的 `<meta name="status-url">` 指向 `https://raw.githubusercontent.com/<owner>/<repo>/data/status.json`。raw 有約 5 分鐘快取，跟探測週期相當。meta 為空或讀取失敗時退回 `./status.sample.json`，並在頁面顯示「示範資料」。
- **為什麼不每次部署 Pages**：Pages 部署有每小時次數的軟性上限，每 5 分鐘部署一次會超過。

## 探測規則

主站與探測點支援下列選填欄位：

- `degradedMs` 放在主站物件，與 `code`、`probes` 同層。須為正整數，預設 3000 ms。S-05 設為 8000 ms，站下所有探測點都用這個門檻。
- `anyResponse` 放在探測點物件，與 `id`、`label` 同層。須為布林值，預設 `false`。只有 `s05-o` 設為 `true`。開啟時接受 4xx，`error` 為 `null`；內容比對不受影響。
- `source` 放在探測點物件，與 `id`、`label` 同層。目前只接受 `"booking"`。這類探測點不讀取對應的 `TARGETS` 設定，也不進行 HTTP 或 TLS 探測。

欄位值不合法時回報 `sites-config` 並以離開碼 1 結束。這些設定欄位和 HTTP 狀態碼都不發布到 `status.json`。

- `fetch` 逾時為 10 秒，包含讀取內文。採用 `redirect: "manual"`，不跟隨重新導向。User-Agent 使用 `uptime-probe`。
- 有 `expect` 且收到 2xx（200 至 299）時才讀取內文；其他回應收到標頭後就取消內文。前 2 MB（2,097,152 位元組）按區塊以 UTF-8 解碼和比對，保留前一塊的尾端以辨識跨區塊的關鍵字。比對區分大小寫，無效位元組解碼為替代字元。找到全部關鍵字或達到上限時就取消串流。
- `responseMs` 只量到收到 HTTP 標頭，不含讀取內文的時間。讀取途中逾時或斷線時，依網路錯誤分類，`httpStatus` 和 `responseMs` 都為 `null`。
- 無回應、收到 5xx 或缺少任一關鍵字時，等 3 秒重試一次，採用重試結果。4xx 不重試。
- TLS 憑證剩餘天數由 `node:tls` 讀取 `valid_to`。讀不到時為 `null`。
- 各探測點平行執行，共用 25 秒的上限。到時會取消尚未完成的工作。未完成的 HTTP 探測記為 `down`（`timeout`），未取得的外部合成監控結果記為 `unknown`（`stale`）。若僅憑證查詢未完成，保留 HTTP 判定，`certDays` 記為 `null`。

| 狀態 | 判定 |
|---|---|
| `down` | 重試後仍無回應、仍為 5xx 或仍缺少任一關鍵字，或收到 4xx 且未開啟 `anyResponse`。 |
| `degraded` | 有可接受的回應，但回應時間大於 `degradedMs` 或憑證剩餘天數小於 14 天。 |
| `up` | 有可接受的回應，且未達降級條件。 |
| `unknown` | 未提供有效的探測設定，或沒有可用的外部合成監控結果。 |

主站狀態取探測點中最差的已知狀態（`down` > `degraded` > `up`）。全部未知時為 `unknown`。

**不可外洩**：腳本在 GitHub Actions 啟動時，用 `::add-mask::` 遮罩主機名稱、網址和每個關鍵字。輸出 `status.json` 前，以不分大小寫的方式檢查 JSON 是否含主機名稱或關鍵字。若有，回報 `leak-check` 並以離開碼 1 結束，不寫入新檔案。診斷只記錯誤類別（`config`、`timeout`、`dns`、`tls`、`connect`、`http`、`content`、`synthetic`、`stale`），不輸出秘密值或內文。

### 外部合成監控

`booking.json` 只含 `schema`、`status` 和 `checkedAt`。`schema` 必須為 `1`，`status` 只接受 `up` 或 `down`，`checkedAt` 須為 ISO 8601 UTC 時間。

```json
{"schema":1,"status":"down","checkedAt":"2026-12-11T04:59:01Z"}
```

當結果距今不超過 75 分鐘，且不比現在晚超過 5 分鐘時，S-02·C 沿用檔案內的狀態。`down` 以 `synthetic` 為錯誤類別，照常比對狀態並通知。檔案缺漏、無法讀取、格式錯誤，或時間超出範圍時，判為 `unknown`，錯誤類別為 `stale`，不開立或關閉 issue。

`responseMs` 和 `certDays` 一律為 `null`。`lastCheckedAt` 記錄來源的 `checkedAt`，包括格式正確但已過期的結果。沒有可用時間時保留上一版的 `lastCheckedAt`。有效結果按 Probe 的執行時間計入每日統計，同一份來源結果可重複計入。

## status.json 格式（頁面與探測腳本共同遵守）

```json
{
  "schema": 1,
  "generatedAt": "2026-12-11T06:35:02Z",
  "intervalMinutes": 5,
  "run": { "id": "12345", "durationMs": 19800 },
  "groups": [
    {
      "code": "S-01",
      "status": "up",
      "probes": [
        {
          "id": "s01-b",
          "label": "B",
          "status": "up",
          "responseMs": 184,
          "error": null,
          "certDays": 62,
          "lastCheckedAt": "2026-12-11T06:35:02Z",
          "upSince": "2026-10-31T00:22:32Z",
          "downSince": null,
          "availability": { "24h": 100, "7d": 100, "30d": 99.98, "90d": 99.98 },
          "daily": [ { "date": "2026-12-11", "checks": 180, "up": 180, "degraded": 0, "down": 0 } ]
        }
      ]
    }
  ],
  "incidents": [
    { "probeId": "s02-b", "status": "down", "startedAt": "…", "endedAt": null }
  ]
}
```

- 時間一律 UTC ISO 8601，頁面轉成台灣時間（UTC+8）顯示。
- `upSince`：最近一次由非 up（down）轉為可用（up 或 degraded）的時間；從沒中斷過就是第一次探測時間。目前 down 時為 `null`，改填 `downSince`。
- `availability`：可用（up＋degraded）次數 ÷ 總次數 × 100，保留兩位小數；該區間沒有資料時為 `null`。由 `daily` 算出，24h 用最近兩天的 bucket 近似即可，但要在程式註解寫明。
- `daily`：最多保留 90 天，舊的丟掉；日期以台灣時間切日。
- `incidents`：最多保留最近 20 筆，探測點轉為 down 時新增，恢復時填 `endedAt`。
- 探測腳本讀上一版 `status.json`（從 data 分支取得）作為狀態，算完寫回。

## 中斷通知

`Publish status` 成功後，`scripts/alert.mjs` 讀取探測前留下的上一版與本次結果，不重新抓取 `data` 分支。通知以探測點為單位，比對這兩份資料：

| 轉換 | 動作 |
|---|---|
| 非 `down` → `down` | 沒有開啟中的對應 issue 才開立。 |
| `down` → `up` 或 `degraded` | 有對應 issue 時先留言恢復時間，再關閉。 |
| 其他情況 | 不變更 issue。`unknown` 不代表恢復。 |

第一次執行或找不到上一版檔案時，只為目前 `down` 且沒有開啟中 issue 的探測點開立通知，不關閉任何 issue。若上一版存在但無法讀取或解析，通知會回報設定錯誤，不當作首次執行。

有開立或關閉候選時，程式才向 GitHub API 分頁查詢加上 `outage` 標籤的開啟中 issue。查詢結果排除 pull request，再用內文的 `<!-- uptime-probe-id: s05-o -->` 標記比對探測點。issue 標題使用 `{主站代號}·{探測點標籤} 中斷`（例如 `S-05·O 中斷`），不拿標題當識別依據。開立前若找不到標籤會建立 `outage`；如果 API 回報已存在，仍可開立。

開立通知只帶代號、錯誤類別與台灣時間（UTC+8）。若要加上連結，設定 repo variable `STATUS_PAGE_URL` 為公開頁面網址；未設定時省略該行。送出前會檢查標題、內文及留言，除了獨立的狀態頁連結欄位，不允許出現網址或網域。

工作流程使用 Actions 內建 token，保留 `contents: write` 發布資料，另加 `issues: write` 管理 issue。通知步驟設為 `continue-on-error: true`，失敗只記錄錯誤代碼，不改動已發布的資料。程式只處理本次比對得到的轉換，不補送先前失敗的通知。

## 非目標

- 即時告警（通知隨探測週期執行）
- 登入保護
- 多地點探測
