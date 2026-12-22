# 港股＋美股 AI 智慧分析（GitHub 版，完全分離 Muse）

- **運行**：GitHub Actions 定時抓取（每日星期一至五 07:10／16:00／21:00 HKT）＋ GitHub Pages 顯示，Muse 唔開都照跑。
- **數據**：`watchlist.json`（觀察清單）、`data/dashboard.json`（行情快照）、`data/predictions.json`（預測記錄＋命中率）、`data/paper.json`（紙上交易虛擬戶口／訂單／持倉／成交）全部存喺呢個 repo，唔經 Muse 資料庫。
- **來源**：觀察清單頂部 combo box 二揀一，寫入 `data/settings.json` 後自動即刻抓取：AKShare（預設，東方財富優先、新浪後備，延遲未明示，唔係實時保證）／Yahoo Finance（延遲）。紙上交易 monitor 暫時仍用 Yahoo 延遲價，頁面有明示。恒指期貨夜盤、南向逐股淨買入、現金流、披露易自動公告免費來源未核實，明示 `NOT_AVAILABLE`，唔扮有。試算分析，唔係投資建議。

## 設定（一次過）

1. 開新 repo：https://github.com/new （唔好加 README／.gitignore）
   - **Public**：GitHub Free 可以用 Pages，但任何人睇到觀察清單同預測記錄（範例股就無所謂；加自己留意嘅股之前諗清楚）。
   - **Private**：Pages 要 GitHub Pro 先得（Free 帳戶 repo 必須 public 先有 Pages）；Actions 分鐘數亦有每月限額，呢個用量細，一般夠。
   - 官方說明：https://docs.github.com/en/pages/getting-started-with-github-pages/creating-a-github-pages-site
2. 將呢個資料夾所有檔案 push 上 repo（或叫小豬幫你傳，傳之前會列清單俾你確認）。
3. 開 Pages：repo → Settings → Pages → Source 揀 `Deploy from a branch` → branch `main`、folder `/ (root)` → Save。等一兩分鐘，網址會係 `https://<你帳戶>.github.io/<repo名>/`。
4. 第一次抓取：repo → Actions → 「定時抓取港股＋美股行情」→ Run workflow（揀 manual）。之後三個時段自動跑。

## 紙上交易（虛擬資金，唔係真交易）

頁面下方有紙上交易區塊：虛擬戶口 HK$1,000,000／US$100,000 分開，初始空倉。可 set 市場（港股／美股）、代號（容錯 `nvida`→NVDA、`700`→0700，明示對應）、BUY／SELL、限價／市價、手數×每手股數、TP 止賺／SL 止蝕（方向錯會拒絕講明）。SELL 為淡倉，唔計保證金。

**背後 monitor 原理（閂網頁照跑）**：訂單寫入 repo 嘅 `data/paper.json`；GitHub Actions workflow「紙上交易 monitor」喺 GitHub 伺服器每約 5 分鐘檢查一次（星期一至五涵蓋港股＋美股時段），抓 Yahoo Finance 延遲報價，交易時段內到價自動執行限價單同持倉 TP/SL 平倉，成交結果寫返入 `data/paper.json` 並 commit。你閂咗瀏覽器、熄機都照跑，下次開頁就見到成交紀錄。取消訂單／手動平倉都係寫入申請，monitor 下次檢查執行。monitor 每次跑都評估寫入心跳（`data/paper.json` 嘅 `heartbeat`＋`lastCheck`）：有實質變化即刻寫檔 commit；無變化時心跳節流最多每 15 分鐘寫一次（排程約每 5 分鐘、平日約 200 次，若次次寫約 200 個 commit/日，節流後約 ≤68 個/日）。紙上交易區顯示「monitor 上次檢查」時間同幾分鐘前，超過 20 分鐘未更新當眼警告排程可能延遲／被丟棄。**丟棄偵測＋自動重試（watchdog）**：頁面開住時每 5 分鐘檢查心跳時間（flag），開市期間心跳超過 20 分鐘冇變、又有 token，就自動 dispatch paper-monitor 一次並顯示「偵測到 monitor 心跳停滯，已自動重試」；心跳更新即停，上次重試時間存瀏覽器 localStorage，同一停滯最多每 20 分鐘重試一次，唔無限 dispatch。冇 token 只顯示警告＋手動路徑（去 Actions 手動 Run／設定 token）。**閂咗頁面就偵測唔到**：GitHub 排程本身被丟棄時冇外部 watchdog，要等下一次排程、開返頁面偵測，或者手動 Run。

**落單要 token（一次設定）**：

1. 去 https://github.com/settings/personal-access-tokens/new 開 fine-grained token：Repository access 揀 **Only select repositories → 只揀呢個 repo**；Permissions → Contents 揀 **Read and write**、Actions 揀 **Read and write**（即刻抓取觸發 workflow 要用；舊 token 冇 Actions 權限就去 https://github.com/settings/personal-access-tokens 改權限或開過新 token，頁面觸發失敗會明示 HTTP 403/404，唔扮成功）；其他權限唔使俾。到期日自己揀（到期要重新開過）。
2. 喺頁面紙上交易區塊展開「設定 token」，填 owner／repo／branch（Pages 網址會自動預填）同貼入 token，㩒儲存。Token **只存喺你瀏覽器 localStorage**，唔入程式碼、唔傳去 GitHub 以外任何地方；唔好將 token 貼去聊天、唔好 commit 入 repo。
3. 之後落單經 GitHub Contents API 寫入 `data/paper.json`（寫入前讀最新 sha，衝突會重讀再寫）。冇 token 時頁面係唯讀，落唔到單，唔扮落到。

**紙上交易限制（真實反應）**：

- **Public repo 訂單公開**：`data/paper.json` 入面嘅訂單、持倉、成交紀錄任何人睇到。唔想公開就用 private repo＋GitHub Pro Pages，或者唔好喺 GitHub 版落單。
- Actions 排程最密 5 分鐘，繁忙時延遲幾分鐘到幾十分鐘、極端會跳過；報價係 Yahoo 延遲價，唔係即時 tick。跳空穿價時成交價係檢查嗰刻實際報價，唔會啱啱好限價／TP／SL 價，紀錄會如實寫明。
- 休市（包括假期，報價日期唔係今日）唔執行；抓唔到價唔執行，狀態寫入 `lastCheck`。Yahoo 可能封鎖 GitHub 機房 IP，未喺 GitHub 上實測過，第一次 Actions run 先知。
- Private repo 分鐘數警告：monitor 每 5 分鐘跑一次，每次最少計 1 分鐘，Free private 每月限額好快用完；public repo 標準 runner 免費。
- 想休市練習：Actions →「紙上交易 monitor」→ Run workflow → 勾 practice，會用最後收市價執行，成交紀錄標明練習，唔好當真市況。
- 重置戶口：直接改 `data/paper.json`（cash 改返初始、orders/positions/trades 清空）再 commit，或者叫小豬幫手。

## 改觀察清單＋即刻抓取

喺頁面觀察清單頂部新增、每張卡右上角刪除（寫入 `watchlist.json`，要 token），或者直接改 `watchlist.json`（GitHub 網頁㩒鉛筆改都得）：港股 code 用 4 位數字（`0700`），美股用 ticker（`NVDA`）。預測記錄會保留，命中率繼續累積。

**即刻抓取**：頁面新增／刪除成功後會自動觸發 GitHub Actions fetch workflow（manual slot），頁面顯示「抓取中…」並輪詢 `data/dashboard.json`，新數據到咗（約 1–3 分鐘）自動更新，新增股由待抓取卡變正常行情卡、刪除確認消失；等超過 3 分鐘會明示超時同俾 Actions 連結，唔無限等。亦可隨時㩒觀察清單頂部「即刻抓取／Refresh」掣手動觸發。觸發要 token 有 **Actions Read and write** 權限（見上面 token 設定）；冇權限 API 回 403/404，頁面會明示要加權限，唔扮觸發到。抓取期間加／刪／Refresh 掣會 disable 防重複；連續加／刪嘅抓取會排隊逐個觸發，唔會漏。

## AI 選股＋紙上自動交易

「AI 選股」分頁頂部有一條龍流程區（一版睇晒，唔使跳分頁）：① 縮窄名單——每池頭20入面波幅風險分≥5（滿分20，分高=波幅細）先合資格，再按綜合分取頭5做短名單，淘汰原因摘要（風險分不足／排名5以外）明示，唔湊數；候選池冇量比，入清單抓取後先有。② 分析走勢——短名單每隻 MA排列/RSI/MACD/量比/布林位置/隔日參考＋結論/入場/TP/SL，未入清單嘅明示資料不足並可一鍵加入。③ 持倉監察——紙上持倉＋待成交集中顯示，接近TP/SL（≤2%）、跌破MA20、隔日參考偏空、風險≥70、量能異常、價格滯後出警示；冇數據明示資料不足。詳細區塊喺流程區下面，兩步原流程保留：① 每日候選池（港股池＋美股池分開顯示）——fetch 流程用 AKShare 東方財富列表（港股 `stock_hk_spot_em`／美股 `stock_us_spot_em`，東財美股延遲約15分鐘；限流轉新浪等效列表源並標明）篩選：港股成交額 ≥ HK$5,000萬、股價 ≥ HK$1；美股成交額 ≥ US$5,000萬、股價 US$5–10,000；成交量 > 0，綜合分＝流動性30＋動能30＋強勢位置20＋波幅風險20，頭 20 存入 `data/candidates.json` hk/us 兩區（日期/源/規則版本齊全，過期頁面明示）。每池獨立空池保護：合資格 <20（例如開市前成交額未更新）、抓取失敗，或新池合資格跌到舊池（≥80 隻）一半以下（例如朝早成交額未累積、新浪按成交額早停掃得幾十隻），保留該池舊數據並寫明簡短原因，唔洗走舊池；舊池過 3 日先接受新池。新浪後備按成交額降序掃描，頁尾跌穿門檻即停（之後唔會合資格）並明示掃描數唔係全市場隻數；掃到頁數上限會標部分掃描。錯誤訊息只顯示簡短中文原因（例如東財限流已轉新浪後備），原始例外/進度條唔上頁面。每隻可一鍵加入觀察清單（跟市場 HK/US），亦可一鍵加入頭 N 隻（要 token 同確認）。② 觀察清單可能交易排名——綜合分＝隔日參考35%＋雷達30%＋量能15%＋(100−風險)10%＋入場位置10%，附入場參考（現價/VWAP 較低者）、TP（入場+2×ATR14）、SL（入場−1.2×ATR14）。

**紙上自動交易（虛擬資金，預設關閉）**：喺 AI 選股分頁開啟後，GitHub Actions paper-monitor（約每 5 分鐘，閂網頁照跑，排程可能延遲）只排當刻開市市場（港股時段只排港股、美股時段只排美股，雙休市唔落單並喺 autoLog/lastCheck 記錄原因；休市市場唔會做頭位擋住開市市場；開市判斷跟 2026–2027 港股 HKEX／美股 NYSE 假期表，更新日期 2026-12-22，港股半日市只開上午、美股提早收市日美東 13:00 收市，之後當休市唔落單唔成交，表外年份照星期＋時間判斷並明示未涵蓋），開市市場排名頭位過門檻（2026-12-22 用戶要求放寬：綜合分 ≥58、風險 <70、量比 ≥0.5、唔偏空、冇看空警示、價格唔滯後；已開啟而 `paper.json` 仍存舊預設 65/60/0.8 時，monitor 下次跑會更新三個門檻並寫 `autoLog`，enabled、注碼同持倉上限保留，唔靜默改）自動落紙上 BUY 限價單；每隻注碼上限港股 HK$100,000／美股 US$10,000、同時持倉上限 3 隻、同一隻唔重複落。成交/TP/SL 沿用紙上 monitor（Yahoo 延遲價）。紀錄喺 `data/paper.json` 嘅 `autoLog` 同 AI 分頁報告區。**真錢自動交易唔支援**（冇接券商），唔好當投資建議。

## 數據源二揀一

- **Yahoo Finance（延遲）**：免 key，港股通常延遲約 15 分鐘，休市顯示最後收市價。
- **AKShare（預設，東方財富／新浪源）**：免 key，Actions 會自動 `pip install akshare` 跑 `scripts/fetch_akshare.py`。東方財富源有當日最新價但可能限流，失敗自動轉新浪日線；延遲幾多官方未明示，頁面唔扮實時，每卡日期為準。本地實測 0700／NVDA／指數數字同 Yahoo 收市對得上。

## 真實限制

- Actions 排程唔保證準時：繁忙時（尤其整點）可延遲幾分鐘到幾十分鐘，極端情況會被丟棄；唔可以做即時盤中報價。
- Yahoo 可能封鎖 GitHub 機房 IP：未喺 GitHub 上實測過（本地實測成功）。如果 Actions 日誌顯示 `Yahoo Finance HTTP 403/429`，頁面會明示失敗、保留舊數據，唔會扮有新數據；到時要換來源。
- Public repo 若長期無活動，GitHub 可能自動停用排程 workflow；發現唔再更新就去 Actions 分頁㩒 Enable workflow。
- 16:00 抓港股收市時恒指期貨（至 16:30）未收、21:00 沽空官方檔案（約 23:30 派送兼收費）未有，卡上會明示，唔扮完整。
