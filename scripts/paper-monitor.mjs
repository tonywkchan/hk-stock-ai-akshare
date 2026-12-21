// 紙上交易背後 monitor（GitHub Actions 每約 5 分鐘跑，閂咗網頁照跑；完全分離 Muse）
// 用法：node scripts/paper-monitor.mjs [--practice] [--dry-run] [--file=path]
//   正常模式：只喺交易時段內執行（港股 09:30–12:00／13:00–16:00 HKT；美股美東 09:30–16:00，自動計夏令 EDT／冬令 EST）
//   --practice：休市練習，用最後收市價執行，成交紀錄標明 practice，唔好當真市況
//   --dry-run：只計唔寫檔
// 報價：Yahoo Finance（可能延遲，唔係即時 tick）；成交價用檢查嗰刻實際報價，跳空穿價如實記錄，唔扮啱啱好限價/TP/SL 價。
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

const symbolFor = (code, market) => market === "US" ? code : `${code}.HK`;
const round2 = n => Math.round(n * 100) / 100;

function partsInTz(now, tz) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(now);
  const get = t => p.find(x => x.type === t)?.value ?? "";
  return { wd: get("weekday"), date: `${get("year")}-${get("month")}-${get("day")}`, mins: (Number(get("hour")) % 24) * 60 + Number(get("minute")) };
}
function marketOpen(market, now = new Date()) {
  if (market === "US") {
    const p = partsInTz(now, "America/New_York"); // Intl 自動處理 EDT/EST
    return !["Sat", "Sun"].includes(p.wd) && p.mins >= 570 && p.mins < 960;
  }
  const p = partsInTz(now, "Asia/Hong_Kong");
  return !["Sat", "Sun"].includes(p.wd) && ((p.mins >= 570 && p.mins < 720) || (p.mins >= 780 && p.mins < 960));
}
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

async function main() {
  const paper = loadPaper();
  const now = new Date();
  const nowIso = now.toISOString();
  const actions = [];
  const notes = [];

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
    if (!marketOpen(market, now)) return { ok: false, why: market === "US" ? "美股休市" : "港股休市" };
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
    recordTrade({ market: pos.market, code: pos.code, side: pos.side === "LONG" ? "SELL" : "BUY", action: "CLOSE", price, shares: pos.shares, amount, pnl, reason, positionId: pos.id, quoteTime: q?.quoteTime ? new Date(q.quoteTime).toISOString() : null });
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
      shares: o.shares, entryPrice: q.price, entryTime: nowIso, tp: o.tp ?? null, sl: o.sl ?? null, status: "open", practice: PRACTICE || undefined };
    paper.positions.push(pos);
    recordTrade({ market: o.market, code: o.code, side: o.side, action: "OPEN", price: q.price, shares: o.shares, amount, pnl: null,
      reason: (o.orderType === "market" ? "市價單成交" : `限價到價（限價 ${o.limitPrice}）`) + (PRACTICE ? "・休市練習（最後收市價）" : ""),
      orderId: o.id, positionId: pos.id, quoteTime: q.quoteTime ? new Date(q.quoteTime).toISOString() : null });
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
  // 無實質變化（狀態/詳情/報價一樣）就唔寫檔，避免 Actions 每 5 分鐘無謂 commit
  const material = JSON.stringify({ ...newCheck, time: null });
  const prevMaterial = prev ? JSON.stringify({ ...prev, time: null }) : null;
  if (!actions.length && material === prevMaterial) {
    console.log(`[paper-monitor] ${status}：${detail}（無變化，唔寫檔）`);
    return;
  }
  paper.lastCheck = newCheck;
  if (DRY) { console.log(`[paper-monitor][dry-run] ${status}：${detail}`); return; }
  writeFileSync(PAPER_PATH, JSON.stringify(paper, null, 1) + "\n");
  console.log(`[paper-monitor] ${status}：${detail}`);
  console.log(`結餘 HK$${paper.accounts.HK.cash} / US$${paper.accounts.US.cash}（虛擬資金）`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
