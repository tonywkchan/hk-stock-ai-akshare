// 紙上交易背後 monitor（GitHub Actions 每約 5 分鐘跑，閂咗網頁照跑；完全分離 Muse）
// 用法：node scripts/paper-monitor.mjs [--practice] [--dry-run] [--file=path]
//   正常模式：只喺交易時段內執行（港股 09:30–12:00／13:00–16:00 HKT；美股美東 09:30–16:00，自動計夏令 EDT／冬令 EST；
//   跟 2026–2027 港美假期／半日市表，半日市下午同提早收市後當休市唔落單唔成交）
//   --practice：休市練習，用最後收市價執行，成交紀錄標明 practice，唔好當真市況
//   --dry-run：只計唔寫檔
// 報價：Yahoo Finance（可能延遲，唔係即時 tick）；成交價用檢查嗰刻實際報價，跳空穿價如實記錄，唔扮啱啱好限價/TP/SL 價。
// 心跳：每次跑都評估寫入 lastCheck＋heartbeat；無實質變化時心跳節流 15 分鐘先寫檔（避免約 200 個 commit/日），
//   頁面顯示上次檢查時間，超過 20 分鐘未更新警告排程可能延遲。自動交易排名只考慮當刻開市市場，雙休市唔落單並記錄原因。
// 虛擬資金紙上交易，唔係真交易，唔會落真單。SELL 為淡倉，唔計保證金（賣出所得入現金，平倉買回扣現金）。
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const PRACTICE = args.includes("--practice");
const DRY = args.includes("--dry-run");
const fileArg = args.find(a => a.startsWith("--file="));
const PAPER_PATH = fileArg ? fileArg.slice(7) : join(ROOT, "data", "paper.json");
const dashArg = args.find(a => a.startsWith("--dashboard="));
const DASH_PATH = dashArg ? dashArg.slice(12) : join(ROOT, "data", "dashboard.json");
const predArg = args.find(a => a.startsWith("--predictions="));
const PRED_PATH = predArg ? predArg.slice(14) : join(ROOT, "data", "predictions.json");
// 紙上自動交易規則（同 index.html AI 選股排名同一套，公開）：
// 綜合分=隔日參考35%+雷達30%+量能15%+(100-風險)10%+入場位置10%（布林20–60%最佳）
// 門檻（2026-12-22 用戶要求放寬）：綜合分≥58、風險<70、量比≥0.5、隔日參考唔偏空、冇看空警示、價格唔滯後。
// 預設關閉（paper.autoTrade.enabled，用戶喺頁面開先行）；虛擬資金，唔係真錢。
export const AUTO_DEFAULTS = { minScore: 58, maxRisk: 70, minVolRatio: 0.5, maxPositions: 3, stakeHK: 100000, stakeUS: 10000 };
// 舊預設門檻（頁面冇自訂門檻 UI，paper.json 入面呢組數只會係舊系統預設）。
// 用戶已要求放寬，所以已開啟自動交易而仍存舊預設時，monitor 會更新三個門檻並寫 autoLog，
// 唔會靜默改：enabled、注碼、持倉上限同其他設定一律保留；非舊預設嘅自訂門檻唔郁。
export const AUTO_LEGACY_THRESHOLDS = { minScore: 65, maxRisk: 60, minVolRatio: 0.8 };
export function normalizeAutoRules(stored) {
  const rules = { ...AUTO_DEFAULTS, ...(stored || {}) };
  const legacy = stored
    && stored.minScore === AUTO_LEGACY_THRESHOLDS.minScore
    && stored.maxRisk === AUTO_LEGACY_THRESHOLDS.maxRisk
    && stored.minVolRatio === AUTO_LEGACY_THRESHOLDS.minVolRatio;
  if (legacy) Object.assign(rules, { minScore: AUTO_DEFAULTS.minScore, maxRisk: AUTO_DEFAULTS.maxRisk, minVolRatio: AUTO_DEFAULTS.minVolRatio });
  return { rules, migrated: !!legacy };
}
export function autoThresholdFails(top, rules) {
  const fail = [];
  if (top.score == null || top.score < rules.minScore) fail.push(`綜合分 ${top.score ?? "資料不足"} < ${rules.minScore}`);
  if (top.risk >= rules.maxRisk) fail.push(`風險 ${top.risk} ≥ ${rules.maxRisk}`);
  if (top.volRatio == null || top.volRatio < rules.minVolRatio) fail.push(`量比 ${top.volRatio?.toFixed(2) ?? "資料不足"} < ${rules.minVolRatio}`);
  if (top.predDirection === "偏空") fail.push("隔日參考偏空");
  if (top.bearish) fail.push("看空警示成立");
  if (top.stale) fail.push("價格滯後，唔用舊價落單");
  return fail;
}
// 心跳節流：排程約每 5 分鐘跑一次（平日涵蓋港＋美時段約 16 小時，約 200 次/日），
// 若每次跑都寫心跳檔，workflow 就每次 commit（約 200 個 commit/日，repo 歷史好快脹）。
// 所以心跳最多每 15 分鐘寫一次（約 ≤68 個心跳 commit/日）；有實質變化（成交/取消/
// 狀態或詳情改變/autoLog 新增）就即刻寫，唔受節流。頁面警告門檻 20 分鐘，
// 即心跳到時未寫＋排程再延遲約 5 分鐘以上先警告，唔會正常節流就誤報。
export const HEARTBEAT_THROTTLE_MS = 15 * 60 * 1000;
export function heartbeatDue(prevTimeIso, now = new Date(), throttleMs = HEARTBEAT_THROTTLE_MS) {
  const prev = Date.parse(prevTimeIso || "");
  return !Number.isFinite(prev) || now.getTime() - prev >= throttleMs;
}

const symbolFor = (code, market) => market === "US" ? code : `${code}.HK`;
const round2 = n => Math.round(n * 100) / 100;

function partsInTz(now, tz) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(now);
  const get = t => p.find(x => x.type === t)?.value ?? "";
  return { wd: get("weekday"), date: `${get("year")}-${get("month")}-${get("day")}`, mins: (Number(get("hour")) % 24) * 60 + Number(get("minute")) };
}
// 假期／半日市表（index.html 同 scripts/paper-monitor.mjs 共用一致，改要兩邊一齊改）：
// 涵蓋 2026–2027 港股（HKEX 證券市場）同美股（NYSE/Nasdaq）主要假期；港股 half＝只開上午 09:30–12:00，
// 美股 early＝美東 09:30–13:00 提早收市。來源：HKEX 通告（2026-12-01，聖誕/新年/農曆新年安排）
// https://sc.hkex.com.hk/TuniS/www.hkex.com.hk/Services/Circulars-and-Notices/Participant-and-Members-Circulars/HKSCC/2026/20261201_CLR_HKSCC_047_2026?sc_lang=en
// 同 NYSE 假期曆（2026/2027 全日休市＋提早收市日）；表更新日期 2026-12-22。
// 表外年份（2028+）冇假期資料，照星期＋時間邏輯判斷並明示未涵蓋，唔扮知假期。
const HOLIDAY_YEARS=[2026,2027];
const MARKET_HOLIDAYS={
HK:{closed:["2026-01-01","2026-02-17","2026-02-18","2026-02-19","2026-04-03","2026-04-06","2026-04-07","2026-05-01","2026-05-25","2026-06-19","2026-07-01","2026-10-01","2026-10-19","2026-12-25",
"2027-01-01","2027-02-08","2027-02-09","2027-03-26","2027-03-29","2027-04-05","2027-05-13","2027-06-09","2027-07-01","2027-09-16","2027-10-01","2027-10-08","2027-12-27"],
half:["2026-02-16","2026-12-24","2026-12-31","2027-02-05","2027-12-24","2027-12-31"]},
US:{closed:["2026-01-01","2026-01-19","2026-02-16","2026-04-03","2026-05-25","2026-06-19","2026-07-03","2026-09-07","2026-11-26","2026-12-25",
"2027-01-01","2027-01-18","2027-02-15","2027-03-26","2027-05-31","2027-06-18","2027-07-05","2027-09-06","2027-11-25","2027-12-24"],
early:["2026-11-27","2026-12-24","2027-11-26"]}};
export { HOLIDAY_YEARS, MARKET_HOLIDAYS };
// 開市狀態：跟假期表，半日市下午/提早收市後當休市（唔落單唔成交）。note 講明原因俾頁面同記錄用。
export function marketStatus(market, now = new Date()) {
  const p = partsInTz(now, market === "US" ? "America/New_York" : "Asia/Hong_Kong"); // Intl 自動處理 EDT/EST
  const name = market === "US" ? "美股" : "港股";
  const covered = HOLIDAY_YEARS.includes(Number(p.date.slice(0, 4)));
  if (["Sat", "Sun"].includes(p.wd)) return { open: false, covered, note: `${name}週末休市` };
  const hol = MARKET_HOLIDAYS[market];
  if (covered && hol.closed.includes(p.date)) return { open: false, covered, note: `${name}假期休市（${p.date}）` };
  if (market === "US") {
    if (covered && hol.early.includes(p.date))
      return p.mins >= 570 && p.mins < 780
        ? { open: true, covered, note: `美股提早收市日（${p.date} 美東13:00收市）` }
        : { open: false, covered, note: `美股提早收市（${p.date} 美東13:00已收市）` };
    return { open: p.mins >= 570 && p.mins < 960, covered,
      note: covered ? (p.mins >= 570 && p.mins < 960 ? "美股開市" : "美股休市（非交易時段）")
        : "美股假期表未涵蓋呢個年份，照星期＋時間判斷" };
  }
  if (covered && hol.half.includes(p.date))
    return p.mins >= 570 && p.mins < 720
      ? { open: true, covered, note: `港股半日市（${p.date} 只開上午，12:00收市）` }
      : { open: false, covered, note: `港股半日市（${p.date} 下午休市）` };
  const open = (p.mins >= 570 && p.mins < 720) || (p.mins >= 780 && p.mins < 960);
  return { open, covered,
    note: covered ? (open ? "港股開市" : "港股休市（非交易時段）")
      : "港股假期表未涵蓋呢個年份，照星期＋時間判斷" };
}
export function marketOpen(market, now = new Date()) { return marketStatus(market, now).open; }
function marketToday(market, now = new Date()) {
  return partsInTz(now, market === "US" ? "America/New_York" : "Asia/Hong_Kong").date;
}
function dateInTz(ts, tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
}

// TP/SL 方向驗證：BUY（好倉）TP > 參考價 > SL；SELL（淡倉）TP < 參考價 < SL。回傳錯誤字串或 null。
export function validateTpSl(side, refPrice, tp, sl) {
  if (tp != null && !(tp > 0)) return "TP 必須大過 0";
  if (sl != null && !(sl > 0)) return "SL 必須大過 0";
  if (refPrice != null) {
    if (side === "BUY") {
      if (tp != null && tp <= refPrice) return `BUY 嘅 TP（${tp}）必須高過入場/限價（${refPrice}）`;
      if (sl != null && sl >= refPrice) return `BUY 嘅 SL（${sl}）必須低過入場/限價（${refPrice}）`;
    } else {
      if (tp != null && tp >= refPrice) return `SELL 嘅 TP（${tp}）必須低過入場/限價（${refPrice}）`;
      if (sl != null && sl <= refPrice) return `SELL 嘅 SL（${sl}）必須高過入場/限價（${refPrice}）`;
    }
  } else if (tp != null && sl != null) {
    if (side === "BUY" && tp <= sl) return "BUY 嘅 TP 必須高過 SL";
    if (side === "SELL" && tp >= sl) return "SELL 嘅 TP 必須低過 SL";
  }
  return null;
}

async function fetchQuote(code, market) {
  const symbol = symbolFor(code, market);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`Yahoo Finance HTTP ${res.status}`);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  const m = r?.meta ?? {};
  const price = m.regularMarketPrice ?? null;
  if (price == null) throw new Error("Yahoo Finance 無報價");
  const quoteTime = m.regularMarketTime ? m.regularMarketTime * 1000 : null;
  const tz = m.exchangeTimezoneName || (market === "US" ? "America/New_York" : "Asia/Hong_Kong");
  return { symbol, price, quoteTime, quoteDate: quoteTime ? dateInTz(quoteTime, tz) : null, currency: m.currency ?? null };
}

function loadPaper() {
  if (!existsSync(PAPER_PATH)) throw new Error(`搵唔到 ${PAPER_PATH}`);
  const p = JSON.parse(readFileSync(PAPER_PATH, "utf8"));
  p.accounts ??= { HK: { currency: "HKD", initial: 1000000, cash: 1000000 }, US: { currency: "USD", initial: 100000, cash: 100000 } };
  p.orders ??= []; p.positions ??= []; p.trades ??= [];
  return p;
}

let seq = 0;
const newId = prefix => `${prefix}-${Date.now().toString(36)}-${(++seq).toString(36)}`;

// ===== AI 選股排名（同 index.html tradeRankOf 同一公式）=====
const smaLast = (a, n) => a.length < n ? null : a.slice(-n).reduce((x, y) => x + y, 0) / n;
function emaArr(a, n) { const k = 2 / (n + 1), out = []; let e = null; for (const v of a) { e = e == null ? v : v * k + e * (1 - k); out.push(e); } return out; }
function rsiLast(closes, n = 14) {
  if (closes.length <= n) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; g += Math.max(d, 0); l += Math.max(-d, 0); }
  g /= n; l /= n;
  for (let i = n + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
export function tradeRank(w, snap, pred) {
  const bars = snap?.bars || [];
  if (bars.length < 20) return null;
  const closes = bars.map(b => b.c), last = bars.at(-1);
  const ma5 = smaLast(closes, 5), ma20 = smaLast(closes, 20), ma60 = smaLast(closes, 60);
  const vols = bars.map(b => b.v), prevVolAvg = vols.length > 21 ? smaLast(vols.slice(0, -1), 20) : null;
  const volRatio = (last.v > 0 && prevVolAvg > 0) ? last.v / prevVolAvg : null;
  const w60 = bars.slice(-60), hi60 = Math.max(...w60.map(b => b.h)), lo60 = Math.min(...w60.map(b => b.l));
  const pos60 = hi60 > lo60 ? (last.c - lo60) / (hi60 - lo60) * 100 : null;
  const rsi = rsiLast(closes);
  const e12 = emaArr(closes, 12), e26 = emaArr(closes, 26);
  const dif = closes.map((_, i) => e12[i] - e26[i]), dea = emaArr(dif, 9);
  const pct = snap.prevClose ? (snap.price / snap.prevClose - 1) * 100 : null;
  const alerts = [];
  if (ma20 != null && last.c < ma20) alerts.push("跌破 MA20（看空警示保留）");
  if (ma60 != null && last.c < ma60) alerts.push("跌破 MA60");
  if (volRatio != null && volRatio >= 2) alerts.push("量異常放大");
  if (pct != null && pct < 0 && volRatio != null && volRatio >= 1.5) alerts.push("價跌量增");
  if (pct != null && pct > 0 && volRatio != null && volRatio >= 1.5) alerts.push("價升量增");
  if (last.c >= hi60 * 0.98) alerts.push("接近 60 日高");
  if (last.c <= lo60 * 1.02) alerts.push("接近 60 日低");
  if (rsi != null && rsi >= 70) alerts.push("RSI 超買");
  if (rsi != null && rsi <= 30) alerts.push("RSI 超賣");
  const w20 = closes.slice(-20), mean = w20.reduce((a, b) => a + b, 0) / w20.length;
  const sd = Math.sqrt(w20.reduce((a, b) => a + (b - mean) ** 2, 0) / w20.length);
  const bollPos = (last.c - (mean - 2 * sd)) / ((4 * sd) || 1) * 100;
  let pv = 0, vv = 0;
  for (const b of bars.slice(-20)) { pv += (b.h + b.l + b.c) / 3 * (b.v || 0); vv += b.v || 0; }
  const vwap = vv > 0 ? pv / vv : null;
  const trend = ma20 != null ? Math.max(0, Math.min(100, 50 + (last.c / ma20 - 1) * 500)) : null;
  const dims = [trend, rsi, volRatio == null ? null : Math.min(100, volRatio * 50), pos60,
    Math.max(0, Math.min(100, 50 + (dif.at(-1) - dea.at(-1)) / (Math.abs(last.c) || 1) * 2000))];
  const valid = dims.filter(d => d != null);
  const radar = valid.length ? valid.reduce((a, d) => a + d, 0) / valid.length : null;
  let risk = 20 + alerts.length * 12;
  if (rsi != null && (rsi >= 70 || rsi <= 30)) risk += 15;
  if (pos60 != null && pos60 >= 90) risk += 10;
  risk = Math.min(100, risk);
  const predScore = pred ? (Number((String(pred.outlook).match(/分數\s*(\d+)/) || [])[1]) || null) : null;
  const volScore = volRatio == null ? null : Math.min(100, volRatio * 50);
  const entryScore = bollPos >= 20 && bollPos <= 60 ? 100
    : Math.max(0, 100 - Math.min(Math.abs(bollPos - 20), Math.abs(bollPos - 60)) * 1.5);
  const parts = [[predScore, 35], [radar, 30], [volScore, 15], [100 - risk, 10], [entryScore, 10]].filter(p => p[0] != null);
  const wsum = parts.reduce((a, p) => a + p[1], 0);
  const score = wsum ? Math.round(parts.reduce((a, p) => a + p[0] * p[1], 0) / wsum * 10) / 10 : null;
  let atr = 0; const nb = bars.length;
  for (let i = nb - 14; i < nb; i++) { const b = bars[i], p = bars[i - 1]; if (b && p) atr += Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)); }
  atr /= 14;
  const entry = vwap != null ? Math.min(last.c, vwap) : last.c;
  return { code: w.code, market: w.market, name: w.name || w.code, score, risk, radar, volRatio,
    predDirection: pred?.direction ?? null, predScore, bollPos, vwap, entry,
    tp: +(entry + 2 * atr).toFixed(3), sl: +(entry - 1.2 * atr).toFixed(3),
    bearish: alerts.some(a => a.includes("跌破 MA20")), alerts, lastClose: last.c, lastDate: last.d, stale: !!snap.stale };
}
export function autoTradeDecision(paper, dash, preds, now = new Date(), opts = {}) {
  const { rules } = normalizeAutoRules(paper.autoTrade?.rules);
  if (!paper.autoTrade?.enabled) return { action: "off", detail: "自動交易已關閉（預設），唔落單" };
  const watch = dash?.watchlist || [];
  const latestPred = (market, code) => {
    let best = null;
    for (const p of preds || []) if (p.market === market && p.code === code && (!best || p.targetDate > best.targetDate)) best = p;
    return best;
  };
  const ranked = watch.map(w => tradeRank(w, dash?.snapshots?.[symbolFor(w.code, w.market)], latestPred(w.market, w.code)))
    .filter(Boolean).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  // 只排開市市場：休市市場嘅股唔入排名，唔俾佢做頭位擋住開市市場過門檻嘅股。
  // --practice 休市練習係用戶手動觸發嘅練習，兩邊都當開市（成交標明練習）。
  const openMarkets = opts.practice ? ["HK", "US"] : ["HK", "US"].filter(m => marketOpen(m, now));
  const eligible = ranked.filter(r => openMarkets.includes(r.market));
  if (!openMarkets.length)
    return { action: "closed", ranked, eligible, openMarkets,
      detail: `港股同美股都休市（${marketStatus("HK", now).note}；${marketStatus("US", now).note}；排名只考慮開市市場），自動交易唔落單` };
  if (!eligible.length)
    return { action: "none", ranked, eligible, openMarkets,
      detail: `而家開市市場（${openMarkets.map(m => m === "US" ? "美股" : "港股").join("＋")}）觀察清單未有足夠數據排名，休市市場唔考慮，唔落單` };
  const top = eligible[0];
  const fail = autoThresholdFails(top, rules);
  if (fail.length) return { action: "none", top, ranked, eligible, openMarkets, detail: `開市市場頭位 ${top.market} ${top.code} 未過門檻（${fail.join("；")}），唔落單` };
  const openCount = paper.positions.filter(p => p.status === "open").length
    + paper.orders.filter(o => o.status === "pending" && o.auto).length;
  if (openCount >= rules.maxPositions)
    return { action: "blocked", top, ranked, eligible, openMarkets, detail: `持倉/待成交自動單已達上限 ${rules.maxPositions}，唔落新單` };
  const dup = paper.positions.some(p => p.status === "open" && p.market === top.market && p.code === top.code)
    || paper.orders.some(o => o.status === "pending" && o.market === top.market && o.code === top.code);
  if (dup) return { action: "blocked", top, ranked, eligible, openMarkets, detail: `${top.market} ${top.code} 已有持倉/待成交單，唔重複落` };
  const todayHkt = partsInTz(now, "Asia/Hong_Kong").date;
  const placedToday = paper.orders.some(o => o.auto && o.market === top.market && o.code === top.code
    && o.createdAt && partsInTz(new Date(o.createdAt), "Asia/Hong_Kong").date === todayHkt);
  if (placedToday) return { action: "blocked", top, ranked, eligible, openMarkets, detail: `${top.market} ${top.code} 今日已自動落過單，唔重複落` };
  const stake = top.market === "US" ? rules.stakeUS : rules.stakeHK;
  const shares = Math.floor(stake / top.entry);
  if (shares < 1) return { action: "blocked", top, ranked, eligible, openMarkets, detail: `入場價 ${top.entry} 高過注碼上限 ${stake}，唔落單` };
  return { action: "place", top, ranked, eligible, openMarkets, shares, stake,
    detail: `開市市場頭位 ${top.market} ${top.code} 綜合分 ${top.score}、風險 ${top.risk}、量比 ${top.volRatio.toFixed(2)}，過門檻` };
}

async function main() {
  const paper = loadPaper();
  const beforeJson = JSON.stringify({ ...paper, lastCheck: null, heartbeat: null });
  const now = new Date();
  const nowIso = now.toISOString();
  const actions = [];
  const notes = [];

  // 0) 紙上自動交易（預設關；用戶喺頁面開啟後，Actions monitor 閂頁面照跑）
  paper.autoTrade ??= { enabled: false };
  paper.autoLog ??= [];
  if (paper.autoTrade.enabled) {
    const { rules: normalizedRules, migrated } = normalizeAutoRules(paper.autoTrade.rules);
    if (migrated) {
      paper.autoTrade.rules = normalizedRules;
      paper.autoLog.push({ time: nowIso, action: "自動交易門檻已放寬",
        detail: "按用戶要求：綜合分≥58、風險<70、量比≥0.5；唔偏空、冇看空警示、價格唔滯後、注碼/持倉上限/唔重複保留" });
      actions.push("自動交易舊預設門檻已按用戶要求放寬並記錄 autoLog");
    }
    try {
      const dash = existsSync(DASH_PATH) ? JSON.parse(readFileSync(DASH_PATH, "utf8")) : null;
      const preds = existsSync(PRED_PATH) ? JSON.parse(readFileSync(PRED_PATH, "utf8")) : [];
      const dec = autoTradeDecision(paper, dash, preds, now, { practice: PRACTICE });
      if (dec.action === "place") {
        const t = dec.top;
        const order = { id: newId("o"), createdAt: nowIso, market: t.market, code: t.code, side: "BUY",
          orderType: "limit", limitPrice: +t.entry.toFixed(3), lots: dec.shares, sharesPerLot: 1, shares: dec.shares,
          tp: t.tp, sl: t.sl, status: "pending", auto: true,
          autoReason: `AI選股排名頭位：${dec.detail}；入場參考 ${t.entry.toFixed(3)}、TP ${t.tp}、SL ${t.sl}（虛擬資金，唔係投資建議）` };
        paper.orders.push(order);
        paper.autoLog.push({ time: nowIso, action: "自動落紙上BUY單", market: t.market, code: t.code,
          detail: `${dec.shares} 股限價 ${order.limitPrice}、TP ${t.tp}、SL ${t.sl}；${dec.detail}` });
        actions.push(`自動落紙上BUY單 ${t.market} ${t.code} ${dec.shares} 股限價 ${order.limitPrice}（${dec.detail}）`);
      } else {
        notes.push(`自動交易：${dec.detail}`);
        // 雙休市原因每日記一次入 autoLog（lastCheck 詳情每次心跳都有，唔使每5分鐘重複）
        if (dec.action === "closed") {
          const todayHkt = partsInTz(now, "Asia/Hong_Kong").date;
          const logged = paper.autoLog.some(x => x.action === "自動落單暫停（休市）"
            && x.time && partsInTz(new Date(x.time), "Asia/Hong_Kong").date === todayHkt);
          if (!logged) paper.autoLog.push({ time: nowIso, action: "自動落單暫停（休市）", detail: dec.detail });
        }
        // 阻擋原因每日每隻記一次入 autoLog，避免每5分鐘重複 commit
        if (dec.action === "blocked" && dec.top) {
          const todayHkt = partsInTz(now, "Asia/Hong_Kong").date;
          const logged = paper.autoLog.some(x => x.action === "自動落單被阻擋" && x.code === dec.top.code
            && x.time && partsInTz(new Date(x.time), "Asia/Hong_Kong").date === todayHkt && x.detail === dec.detail);
          if (!logged) paper.autoLog.push({ time: nowIso, action: "自動落單被阻擋", market: dec.top.market, code: dec.top.code, detail: dec.detail });
        }
      }
    } catch (e) {
      notes.push(`自動交易檢查失敗（${e instanceof Error ? e.message : "未知錯誤"}），唔落單`);
    }
  }

  const pending = paper.orders.filter(o => o.status === "pending");
  const openPositions = paper.positions.filter(p => p.status === "open");

  // 需要報價嘅代號（待成交訂單＋持倉）
  const wanted = new Map();
  for (const o of pending) wanted.set(`${o.market}:${o.code}`, { code: o.code, market: o.market });
  for (const p of openPositions) wanted.set(`${p.market}:${p.code}`, { code: p.code, market: p.market });

  const quotes = {};
  for (const { code, market } of wanted.values()) {
    try {
      const q = await fetchQuote(code, market);
      quotes[`${market}:${code}`] = q;
    } catch (e) {
      notes.push(`${market} ${code} 抓價失敗（${e instanceof Error ? e.message : "未知錯誤"}），唔執行`);
    }
  }

  // 判斷某市場而家可唔可以執行：練習模式用最後收市價；正常模式要交易時段內＋報價係今日（假期報價日期唔係今日就當休市）
  function executable(market, q) {
    if (!q) return { ok: false, why: "無報價" };
    if (PRACTICE) return { ok: true, why: "休市練習（最後收市價）" };
    if (!marketOpen(market, now)) return { ok: false, why: marketStatus(market, now).note };
    if (q.quoteDate && q.quoteDate !== marketToday(market, now)) return { ok: false, why: `報價日期 ${q.quoteDate} 唔係今日，可能假期休市` };
    return { ok: true, why: "交易時段（Yahoo 延遲報價）" };
  }

  function recordTrade(t) {
    paper.trades.push({ id: newId("t"), time: nowIso, practice: PRACTICE || undefined, ...t });
  }
  function closePosition(pos, price, reason, q) {
    const acct = paper.accounts[pos.market];
    const amount = round2(price * pos.shares);
    let pnl;
    if (pos.side === "LONG") { acct.cash = round2(acct.cash + amount); pnl = round2((price - pos.entryPrice) * pos.shares); }
    else { acct.cash = round2(acct.cash - amount); pnl = round2((pos.entryPrice - price) * pos.shares); }
    pos.status = "closed"; pos.closePrice = price; pos.closeTime = nowIso; pos.closeReason = reason; pos.pnl = pnl;
    recordTrade({ market: pos.market, code: pos.code, side: pos.side === "LONG" ? "SELL" : "BUY", action: "CLOSE", price, shares: pos.shares, amount, pnl, reason, positionId: pos.id, auto: pos.auto || undefined, quoteTime: q?.quoteTime ? new Date(q.quoteTime).toISOString() : null });
    actions.push(`平倉 ${pos.market} ${pos.code} ${pos.side} ${pos.shares} 股 @ ${price}（${reason}，盈虧 ${pnl}）`);
  }

  // 1) 取消申請
  for (const o of pending) {
    if (o.cancelRequested) { o.status = "cancelled"; o.cancelledAt = nowIso; actions.push(`取消訂單 ${o.market} ${o.code} ${o.side}`); }
  }

  // 2) 持倉 TP/SL／手動平倉申請
  for (const pos of openPositions) {
    const q = quotes[`${pos.market}:${pos.code}`];
    const ex = executable(pos.market, q);
    if (!ex.ok) { if (pos.closeRequested || pos.tp != null || pos.sl != null) notes.push(`${pos.market} ${pos.code} 持倉未執行：${ex.why}`); continue; }
    let reason = null;
    if (pos.closeRequested) reason = "手動平倉";
    else if (pos.side === "LONG") {
      if (pos.tp != null && q.price >= pos.tp) reason = `TP 到價（TP ${pos.tp}）`;
      else if (pos.sl != null && q.price <= pos.sl) reason = `SL 到價（SL ${pos.sl}）`;
    } else {
      if (pos.tp != null && q.price <= pos.tp) reason = `TP 到價（TP ${pos.tp}）`;
      else if (pos.sl != null && q.price >= pos.sl) reason = `SL 到價（SL ${pos.sl}）`;
    }
    if (reason) closePosition(pos, q.price, PRACTICE ? `${reason}・休市練習` : reason, q);
  }

  // 3) 待成交訂單
  for (const o of paper.orders.filter(x => x.status === "pending")) {
    const ref = o.orderType === "limit" ? o.limitPrice : null;
    const err = validateTpSl(o.side, ref, o.tp ?? null, o.sl ?? null)
      || (!(o.shares > 0) ? "股數必須大過 0" : null)
      || (o.orderType === "limit" && !(o.limitPrice > 0) ? "限價必須大過 0" : null);
    if (err) { o.status = "rejected"; o.rejectReason = err; o.rejectedAt = nowIso; actions.push(`拒絕訂單 ${o.market} ${o.code} ${o.side}：${err}`); continue; }
    const q = quotes[`${o.market}:${o.code}`];
    const ex = executable(o.market, q);
    if (!ex.ok) { notes.push(`${o.market} ${o.code} 訂單未執行：${ex.why}`); continue; }
    const triggered = o.orderType === "market"
      || (o.side === "BUY" ? q.price <= o.limitPrice : q.price >= o.limitPrice);
    if (!triggered) { notes.push(`${o.market} ${o.code} ${o.side} 未到價（現價 ${q.price}，限價 ${o.limitPrice}）`); continue; }
    // 市價單 TP/SL 要對成交價再驗方向
    const err2 = validateTpSl(o.side, q.price, o.tp ?? null, o.sl ?? null);
    if (err2) { o.status = "rejected"; o.rejectReason = `成交價 ${q.price} 下 ${err2}`; o.rejectedAt = nowIso; actions.push(`拒絕訂單 ${o.market} ${o.code}：${o.rejectReason}`); continue; }
    const acct = paper.accounts[o.market];
    const amount = round2(q.price * o.shares);
    if (o.side === "BUY" && acct.cash < amount) {
      o.status = "rejected"; o.rejectReason = `虛擬現金不足（需要 ${amount}，現金 ${acct.cash}）`; o.rejectedAt = nowIso;
      actions.push(`拒絕訂單 ${o.market} ${o.code} BUY：${o.rejectReason}`); continue;
    }
    if (o.side === "BUY") acct.cash = round2(acct.cash - amount);
    else acct.cash = round2(acct.cash + amount); // 淡倉賣出所得入現金，唔計保證金
    o.status = "filled"; o.filledAt = nowIso; o.fillPrice = q.price;
    const pos = { id: newId("p"), orderId: o.id, market: o.market, code: o.code, side: o.side === "BUY" ? "LONG" : "SHORT",
      shares: o.shares, entryPrice: q.price, entryTime: nowIso, tp: o.tp ?? null, sl: o.sl ?? null, status: "open", auto: o.auto || undefined, practice: PRACTICE || undefined };
    paper.positions.push(pos);
    recordTrade({ market: o.market, code: o.code, side: o.side, action: "OPEN", price: q.price, shares: o.shares, amount, pnl: null,
      reason: (o.orderType === "market" ? "市價單成交" : `限價到價（限價 ${o.limitPrice}）`) + (PRACTICE ? "・休市練習（最後收市價）" : ""),
      orderId: o.id, positionId: pos.id, auto: o.auto || undefined, quoteTime: q.quoteTime ? new Date(q.quoteTime).toISOString() : null });
    actions.push(`成交 ${o.market} ${o.code} ${o.side} ${o.shares} 股 @ ${q.price}（實際報價，唔係限價本身）`);
  }

  const stillPending = paper.orders.filter(o => o.status === "pending").length;
  const stillOpen = paper.positions.filter(p => p.status === "open").length;
  const status = actions.length ? `已執行 ${actions.length} 項`
    : (stillPending || stillOpen) ? "已檢查，無到價/休市未執行" : "無待成交訂單/持倉";
  const detail = [...actions, ...[...new Set(notes)]].join("；") || "無待成交訂單同持倉，唔使執行";
  const quoteSummary = {};
  for (const [k, q] of Object.entries(quotes)) quoteSummary[k] = { price: q.price, quoteTime: q.quoteTime ? new Date(q.quoteTime).toISOString() : null, quoteDate: q.quoteDate };

  const prev = paper.lastCheck;
  const newCheck = { time: nowIso, mode: PRACTICE ? "practice" : "normal", status, detail, quotes: quoteSummary,
    source: "Yahoo Finance（可能延遲，非即時 tick）" };
  // 寫檔條件（任一成立就寫，workflow 先會 commit）：
  // 1) 有實質變化：執行咗動作、訂單/持倉/autoLog 等欄位改咗、或 lastCheck 狀態/詳情/報價唔同
  // 2) 心跳到期：上次心跳（無就用 lastCheck 時間）隔咗 ≥15 分鐘，寫心跳證明 monitor 跑過，
  //    分得清「跑咗無變化」定「排程根本無跑」。節流原因見 HEARTBEAT_THROTTLE_MS 註解：
  //    唔節流約 200 個 commit/日，節流 15 分鐘約 ≤68 個/日。
  const material = JSON.stringify({ ...newCheck, time: null });
  const prevMaterial = prev ? JSON.stringify({ ...prev, time: null }) : null;
  const dirty = JSON.stringify({ ...paper, lastCheck: null, heartbeat: null }) !== beforeJson;
  const hbDue = heartbeatDue(paper.heartbeat?.time || prev?.time, now);
  if (!actions.length && !dirty && material === prevMaterial && !hbDue) {
    console.log(`[paper-monitor] ${status}：${detail}（無變化、心跳未到期，唔寫檔）`);
    return;
  }
  paper.lastCheck = newCheck;
  paper.heartbeat = { time: nowIso, mode: PRACTICE ? "practice" : "normal" };
  if (DRY) { console.log(`[paper-monitor][dry-run] ${status}：${detail}（會寫檔：${hbDue && !actions.length && !dirty && material === prevMaterial ? "心跳到期" : "有實質變化"}）`); return; }
  writeFileSync(PAPER_PATH, JSON.stringify(paper, null, 1) + "\n");
  console.log(`[paper-monitor] ${status}：${detail}`);
  console.log(`結餘 HK$${paper.accounts.HK.cash} / US$${paper.accounts.US.cash}（虛擬資金）`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
