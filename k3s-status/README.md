# status-eva

status-eva 是部署在 k3s 的公開監控頁。它每 30 秒向內部 Gatus 讀取檢查結果和 `/metrics`，提供站點狀態、回應時間、可用率及 TLS 憑證剩餘天數。檢查結果抓取失敗時保留最後一份快照；只有 `/metrics` 抓取失敗時，仍更新站點狀態，憑證天數以缺值呈現。

```text
瀏覽器 → Traefik（Gateway API）→ status-eva → Gatus
                                  靜態頁、JSON    內部檢查結果
```

## 公開資料白名單

| 層級 | 欄位 | 定義 |
|---|---|---|
| 頂層 | `generatedAt`, `summary`, `stations` | `generatedAt` 是快照產生的 ISO 時間。 |
| `summary` | `total`, `normal`, `abnormal`, `avgMs`, `avail24h`, `certMinDays`, `certWarn`, `lastUpdated` | 最後一次檢查成功才算正常；無結果也算異常。`avgMs` 只看各站最後一筆，略過沒有回應時間的站點，平均後取整數。`lastUpdated` 是最近成功抓取檢查結果的時間。 |
| `stations[]` | `group`, `groupName`, `id`, `label`, `up`, `avail24h`, `certDays`, `results` | 群組限 `S-` 加兩位數，站點限 `s` 加兩位數、連字號及一個小寫英文字母或數字。`groupName` 來自固定對照表，未知群組為 `null`。`label` 是站點代號的末字元轉大寫。 |
| `results[]` | `t`, `ok`, `ms`, `code` | 時間為 ISO 字串；`ok` 是布林值；奈秒轉毫秒後取整數；`code` 僅接受正整數。沒有時間量測或有效代碼時，對應欄位為 `null`。 |

`avail24h` 以抓取時間往前 24 小時內的有效檢查計算，回傳百分比並四捨五入到小數一位。全站可用率以檢查筆數加總，不取各站百分比的平均。沒有樣本時，`avail24h` 或 `avgMs` 為 `null`。API 每站最多回傳最新 100 筆，按時間由舊到新排列；可用率使用裁切前的有效樣本。

`certDays` 將憑證剩餘秒數除以 86,400 後向下取整；負值代表已過期。若同站有多筆有限值，採最小值；沒有有效樣本時為 `null`。`certMinDays` 是有資料站點的最短剩餘天數，全無資料時為 `null`。`certWarn` 是剩餘天數少於 14 天的站點數，不含缺值。

代理會逐欄重建快照，不轉送 `hostname`、`url`、`key`、`conditionResults`、`errors`、其他原始欄位、網址或 metrics 原文。看似主機名的站點識別欄位不會被當作代號。日誌只記啟動、上游錯誤類別或 HTTP 狀態碼。

| 測試檔 | 測試名稱 |
|---|---|
| [`test/sanitize.test.mjs`](test/sanitize.test.mjs) | 只輸出遞迴白名單，略過可能識別站點的代號與不合法條目 |
| [`test/sanitize.test.mjs`](test/sanitize.test.mjs) | 依時間整理結果，限制輸出筆數並計算站點與全站 24 小時指標 |
| [`test/server.test.mjs`](test/server.test.mjs) | 啟動即抓取，健康檢查及有無快照的 JSON 都帶安全標頭 |
| [`test/server.test.mjs`](test/server.test.mjs) | 靜態路徑拒絕穿越、不存在的檔案及非 GET／HEAD 方法 |
| [`test/server.test.mjs`](test/server.test.mjs) | 上游 HTTP 錯誤、格式錯誤或逾時時保留快照且只記錯誤類別 |
| [`test/server.test.mjs`](test/server.test.mjs) | 不合法的上游網址只記錯誤類別 |

## 本機開發

在 repo 根目錄使用 Node.js 22 或更新版本。不需安裝 npm 相依套件。開兩個終端機，先啟動假 Gatus，再啟動代理：

```sh
# 終端機 1
node k3s-status/dev/fake-gatus.mjs 9081

# 終端機 2
GATUS_URL=http://localhost:9081 PORT=9080 node k3s-status/server.mjs
```

啟動時會分別印出 `fake-gatus: listening on port 9081` 與 `status-eva: listening on port 9080`。假 Gatus 啟動時會平移 fixture 的時間戳，讓異常區段落在最近 24 小時內。`/metrics` 提供 Prometheus 純文字，涵蓋 30 天以上、14–29 天、少於 14 天、已過期與 1 站無資料。

```sh
curl -fsS http://localhost:9080/healthz
curl -fsS http://localhost:9080/api/status.json
node --test
```

`/healthz` 回傳 `200` 和 `ok`；取得快照後，JSON 會有 8 站、240 筆檢查、7 站正常與 1 站異常。憑證彙總為 `certMinDays: -1`、`certWarn: 2`，另有 1 站的 `certDays` 為 `null`。還沒有成功快照時，JSON 回 `503` 及 `{"error":"unavailable"}`。開啟 `http://localhost:9080/` 查看監控頁。用 `Tab` 進入時間軸，再用左右方向鍵移動檢查格。

## 部署到 k3s

前置條件：

- `ns-status` 已存在，並有名為 `gatus`、TCP 8080 的 Service；Gatus Pod 的 label 須與 [`deploy/networkpolicy.yaml`](deploy/networkpolicy.yaml) 相符。套用前確認其他既有用戶是否仍需存取 Gatus。
- Traefik 已啟用 Gateway API。`kube-system` 的 `public-gw` 須有 `status-https`（HTTPS）及 `web`（HTTP）listener，兩者的 `allowedRoutes` 須允許 `ns-status` 的 HTTPRoute。DNS 須指向該 Gateway，HTTPS listener 須備妥涵蓋公開主機名的 TLS 憑證。
- 叢集能拉取 GHCR 映像，並由網路外掛執行 Kubernetes NetworkPolicy。

1. 確認 Gatus 和 Gateway 都存在：

   ```sh
   kubectl get namespace ns-status
   kubectl -n ns-status get service gatus
   kubectl -n ns-status get pods -l app.kubernetes.io/name=gatus
   kubectl -n kube-system get gateway public-gw
   ```

2. 需要先確認本機建置時，執行 `docker build -t status-eva:local k3s-status`。部署使用 Actions 發布的 `ghcr.io/pichuang/status-eva:sha-<7 碼提交 SHA>`。`main` 上的相關變更會觸發建置，也可在 Actions 選 `main` 手動執行。映像目標為 `linux/amd64`；部署用提交標籤，不用會移動的 `latest`。

3. 依序套用 NetworkPolicy、Service、Deployment、HTTPRoute。將下方的 `sha-0123abc` 換成 GHCR 上已發布的實際標籤；管線只替換送給 `kubectl` 的內容。

   ```sh
   TAG=sha-0123abc
   kubectl apply -f k3s-status/deploy/networkpolicy.yaml
   kubectl apply -f k3s-status/deploy/service.yaml
   sed "s/REPLACE_TAG/$TAG/" k3s-status/deploy/deployment.yaml | kubectl apply -f -
   kubectl -n ns-status rollout status deployment/status-eva
   kubectl apply -f k3s-status/deploy/httproute.yaml
   ```

4. 檢查兩個 Pod 就緒、路由已接受及公開回應：

   ```sh
   kubectl -n ns-status get all
   kubectl -n ns-status describe httproute status-eva status-eva-redirect
   curl -I http://status.pichuang.com.tw
   curl -I https://status.pichuang.com.tw
   curl -fsS https://status.pichuang.com.tw/api/status.json
   ```

   HTTP 預期是 `301`，`Location` 為 HTTPS；HTTPS 頁面預期是 `200`。JSON 在代理成功抓取後才回 `200`，因此 Pod 就緒不等於已有資料。若 JSON 持續回 `503`，檢查 Gatus Service、Pod label、DNS 及網路政策。

## 設計指引

冒煙實測以假 Gatus 驗證無頭 Chrome 在 320、390、768、1024、1440 px 的版面。桌機與手機截圖位於本機 `$HOME/.claude/copilot-tasks/status-eva-shots/`，檔名分別為 `status-eva-1440.png` 與 `status-eva-390.png`，不納入 repo。

| 指引 | 採用方式 | 檔案 | 證據 |
|---|---|---|---|
| evangelion-ui | 使用 Original 琥珀、薄荷綠及朱紅；大數字集中在頂部，檢查格和曲線承載歷史資料。 | `public/styles.css`, `public/app.js` | 桌機截圖；Chrome 確認三種 web font 載入。 |
| frontend-design | 把站點檢查格做成首屏焦點，用細線把量測資料排成同一個盤面。 | `public/index.html`, `public/styles.css` | 桌機、手機截圖。 |
| ui-ux-pro-max | 站點狀態同時有文字、顏色與圖形，觸控格最小為 44 px。 | `public/index.html`, `public/styles.css`, `public/app.js` | Chrome 驗證焦點、方向鍵、窄版無頁面橫向溢出。 |
| taste-skill | 用實際運作的監控頁做多尺寸驗收，不加行銷 CTA、滿版 hero 或動態場景。 | `public/index.html`, `public/styles.css` | Chrome 自訂檢查通過；套件原生 `GATE: FAIL 29`，包含行銷頁的導覽、CTA 與一屏一節等規則。 |
| impeccable | 採用 Operate 模式，以掃讀和直接檢視為主；讀取失敗時保留資料並標明狀態。 | `public/index.html`, `public/app.js` | Chrome 模擬讀取失敗及恢復，驗證焦點保留、狀態改變才播報；context 指令未執行。 |
| unslop | 拿掉光暈、紫色漸層和裝飾標籤；數字、線型與字距各有用途。 | `public/styles.css` | 桌機、手機截圖。 |
| modern-web-guidance | 保留原生表格語意及鍵盤捲動，讓動態樣式預設關閉。 | `public/index.html`, `public/styles.css` | Chrome 驗證表格、鍵盤和減少動態模式；無 CSP 錯誤。 |

### Modern Web Guidance

- `responsive-table`：保留 `scope` 標明欄與列，給可捲動容器名稱與 `tabindex="0"`。在窄版仍可用鍵盤左右捲動，站點欄會固定在左側。
- `accessibility`：時間軸用原生按鈕做檢查格，透過 `:focus-visible` 顯示焦點。一站只佔一個 Tab 停駐點，該站的其他格用方向鍵移動。
- `motion`：只在 `prefers-reduced-motion: no-preference` 啟用短暫的邊線過場。減少動態模式下仍保留完整內容及焦點提示。

## 限制

- 預設只抓 Gatus API 的第一頁（最多 100 站）；24 小時可用率只計入 Gatus 實際回傳的樣本。前端 sparkline 保存本次開頁最多 60 份快照，重新整理後會重算。
- 兩個 Pod 各自輪詢，快照可能不同步，重啟也不會保留快照。資料滿 75 秒未更新時，頁面提示正在顯示上一份快照。
- 網路政策假設 Gatus 與 status-eva 同在 `ns-status`，CoreDNS Pod 有 `k8s-app: kube-dns`，Traefik 流量來自 `kube-system`。Gatus 的外連範圍只含 DNS 與 IPv4 TCP 80／443；若檢查使用其他協定或連接埠，先調整政策。既有 NetworkPolicy 的放行規則仍會合併生效。
- 基礎映像固定在 Node `22.22` minor，patch 更新會隨該標籤變動。已驗證本機映像以非 root 啟動，並檢查 YAML 和 Actions 語法。GHCR 發布、k3s 實際部署及 Gateway 路由尚未在叢集上驗證。
