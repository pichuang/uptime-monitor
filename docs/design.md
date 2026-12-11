# 存活監控：設計

## 目的

監控使用者的四個主站是否活著、已連續存活多久。結果放在公開的 GitHub Pages 頁面，但不能讓頁面變成現成的攻擊目標清單：頁面、資料檔、Actions log 都不可出現網址、主機名稱或路徑。

## 監控對象

| 主站代號 | 探測點 id | 頁面標籤 |
|---|---|---|
| S-01 | s01-a | A |
| S-01 | s01-b | B |
| S-01 | s01-c | C |
| S-02 | s02-a | A |
| S-02 | s02-b | B |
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

**頁面與 repo 一律不出現網域、網址、站台的真實名稱或用途描述**（例如「部落格」「預約」）。代號與實際站台的對照只存在使用者自己手上與 secret 裡。

公開設定在 `config/sites.json`（只有主站代號、探測點 id、標籤，沒有名稱）。實際網址只放在 repo secret `TARGETS`，格式是探測點 id 對網址的 JSON 物件：

```json
{"s01-a":"https://…","s01-b":"https://…"}
```

## 架構

```
.github/workflows/probe.yml   每 5 分鐘 + 手動；跑 scripts/probe.mjs，結果推到 data 分支
.github/workflows/pages.yml   main 的 site/ 變動時部署 GitHub Pages
scripts/probe.mjs             探測、計算狀態、更新 state，寫出 status.json
scripts/lib/*.mjs             可測試的純函式
test/*.test.mjs               node:test 單元測試
config/sites.json             公開設定
site/index.html               統合監視盤正式頁（單檔，CSS／JS 內嵌）
site/status.sample.json       本機開發用的範例資料
```

- **資料分支 `data`**：只放 `status.json`。每次探測後以單一 orphan commit 強制推送（`git push --force`），避免每 5 分鐘一個 commit 讓 main 歷史膨脹。
- **頁面讀資料**：`site/index.html` 的 `<meta name="status-url">` 指向 `https://raw.githubusercontent.com/<owner>/<repo>/data/status.json`。raw 有約 5 分鐘快取，跟探測週期相當。meta 為空或讀取失敗時退回 `./status.sample.json`，並在頁面顯示「示範資料」。
- **為什麼不每次部署 Pages**：Pages 部署有每小時次數的軟性上限，每 5 分鐘部署一次會超過。

## 探測規則

每個探測點：

- `fetch`，逾時 10 秒，`redirect: "manual"`（3xx 算成功，回報實際狀態碼），User-Agent 用通用名稱 `uptime-probe`。
- 失敗時重試一次（間隔 3 秒），兩次都失敗才算中斷，避免網路瞬斷誤報。
- TLS 憑證剩餘天數：用 `node:tls` 連 443 讀 `valid_to`。讀不到時為 `null`。
- 狀態判定：
  - `down`：連線失敗、逾時、或 HTTP ≥ 500，或 4xx
  - `degraded`：HTTP 2xx／3xx，但回應 > 3000 ms，或憑證剩餘 < 14 天
  - `up`：其餘
- 主站狀態取其探測點中最差者（down > degraded > up）。

**不可外洩**：腳本啟動時對每個網址的主機名稱印 `::add-mask::<host>`，之後任何 log、錯誤訊息、status.json 都不得含網址、主機名稱或路徑。錯誤只記類別（`timeout`、`dns`、`tls`、`connect`、`http`）。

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

## 非目標

- 即時告警與通知（之後另議）
- 登入保護
- 多地點探測
