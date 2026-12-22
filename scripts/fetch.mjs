// 港股＋美股智慧分析 — GitHub Actions 定時抓取（完全分離 Muse）
// 用法：node scripts/fetch.mjs [morning|close|evening|manual]
// 讀 watchlist.json，抓 Yahoo Finance，寫 data/dashboard.json + data/predictions.json
// 無外部依賴，Node 20+ 內置 fetch。攞唔到嘅數據明示 NOT_AVAILABLE，唔扮有。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INDICES = [["^HSI", "恒生指數"], ["^HSCE", "國企指數"], ["^DJI", "道瓊斯指數"], ["^GSPC", "標普500"], ["^IXIC", "納斯達克"]];
const symbolFor = (code, market) => market === "US" ? code : `${code}.HK`;

function dateInTz(ts, tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
}
const hktDate = ts => dateInTz(ts, "Asia/Hong_Kong");
function nextWeekday(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  do { d.setUTCDate(d.getUTCDate() + 1); } while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}
function usTzAbbr(now = new Date()) {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "short" }).formatToParts(now).find(p => p.type === "timeZoneName")?.value ?? "EST";
}
function usSessionHkt(now = new Date()) {
  const abbr = usTzAbbr(now);
  return abbr === "EDT" ? { open: "21:30", close: "04:00", abbr } : { open: "22:30", close: "05:00", abbr };
}
function usMarketStatus(now = new Date()) {
  const s = usSessionHkt(now);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(now);
  const wd = parts.find(p => p.type === "weekday")?.value ?? "";
  const hh = Number(parts.find(p => p.type === "hour")?.value ?? 0) % 24;
  const mm = Number(parts.find(p => p.type === "minute")?.value ?? 0);
  const mins = hh * 60 + mm;
  const weekday = !["Sat", "Sun"].includes(wd);
  if (weekday && mins >= 570 && mins < 960) return `美股交易中（美東 09:30–16:00 ${s.abbr} = 香港 ${s.open}–${s.close}；價格可能延遲，非即時保證）`;
  if (weekday && mins >= 240 && mins < 570) return `美股盤前時段、尚未開市（今日香港時間 ${s.open} 開市，${s.abbr}；盤前價未抓取，顯示最後收市價）`;
  return `美股休市（下一個交易日香港時間 ${s.open} 開市，${s.abbr}；顯示最後收市價）`;
}

async function fetchYahoo(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2y&interval=1d&events=div%2Csplit`;
  // 每隻 15 秒 timeout + 失敗重試一次：一隻 hang 住唔可以拖死成批並行抓取令頁面等到超時
  let res, lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(15000) });
      if (res.ok) break;
      lastErr = new Error(`Yahoo Finance HTTP ${res.status}`);
      if (res.status !== 429 && res.status < 500) break;
    } catch (e) { lastErr = e; }
    if (attempt === 0) await new Promise(r => setTimeout(r, 2000));
  }
  if (!res?.ok) throw lastErr ?? new Error("Yahoo Finance 抓取失敗");
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error("Yahoo Finance 無此代號資料");
  const m = r.meta ?? {}; const ts = r.timestamp ?? [];
  const tz = m.exchangeTimezoneName || "Asia/Hong_Kong";
  const q = r.indicators?.quote?.[0] ?? {}; const adj = r.indicators?.adjclose?.[0]?.adjclose ?? [];
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const c = q.close?.[i]; if (c == null || ts[i] == null) continue;
    bars.push({ d: dateInTz(ts[i] * 1000, tz), o: q.open?.[i] ?? c, h: q.high?.[i] ?? c, l: q.low?.[i] ?? c, c, v: q.volume?.[i] ?? 0, adj: adj[i] ?? null });
  }
  if (!bars.length) throw new Error("Yahoo Finance 無歷史數據");
  const last = bars[bars.length - 1]; const prev = bars[bars.length - 2];
  // 只保留最近 260 日俾前端畫圖，減 repo 大小；預測計法用足 65 日以上已夠
  return { symbol, name: m.longName || m.shortName || symbol, longName: m.longName || null, shortName: m.shortName || null, price: m.regularMarketPrice ?? last?.c ?? null,
    prevClose: prev?.c ?? m.chartPreviousClose ?? null, currency: m.currency ?? "HKD",
    marketTime: m.regularMarketTime ? m.regularMarketTime * 1000 : null, bars: bars.slice(-260) };
}

async function fetchShortSelling() {
  try {
    const res = await fetch("https://www.hkex.com.hk/eng/stat/smstat/ssturnover/ncms/ASHTMAIN.HTM", { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!res.ok) return `沽空：港交所免費網頁報告 HTTP ${res.status}，待更新（官方結構化檔案約 23:30 派送兼收費，21:00 未有）`;
    const t = await res.text();
    if (/will be available after day close/i.test(t)) return "沽空：港交所免費網頁報告尚未公布（待更新，翌朝 07:10 補）；官方結構化檔案約 23:30 派送兼收費，21:00 唔扮已有";
    const plain = t.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return `沽空：港交所免費網頁報告已取回（${plain.slice(0, 160)}…），逐股數字請按來源連結核對`;
  } catch (e) { return `沽空：抓取失敗（${e instanceof Error ? e.message : "未知錯誤"}），待更新，翌朝補`; }
}

const sma = (vals, n) => vals.length < n ? null : vals.slice(-n).reduce((a, b) => a + b, 0) / n;

function predict(snap) {
  const bars = snap.bars; if (bars.length < 65) return null;
  const closes = bars.map(b => b.c); const last = bars[bars.length - 1]; if (!last) return null;
  const ma5 = sma(closes, 5) ?? last.c, ma20 = sma(closes, 20) ?? last.c, ma60 = sma(closes, 60) ?? last.c;
  const ret20 = closes.length > 20 ? (last.c / (closes[closes.length - 21] ?? last.c) - 1) * 100 : 0;
  const vols = bars.map(b => b.v); const v20 = sma(vols.slice(0, -1), 20);
  const volRatio = v20 && v20 > 0 ? last.v / v20 : 1;
  let atr = 0; for (let i = bars.length - 14; i < bars.length; i++) { const b = bars[i]; const p = bars[i - 1]; if (b && p) atr += Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)); }
  atr /= 14;
  let score = 50;
  score += last.c > ma20 ? 10 : -10; score += ma5 > ma20 ? 8 : -8; score += ma20 > ma60 ? 8 : -8;
  score += Math.max(-12, Math.min(12, ret20 * 1.2));
  score += volRatio >= 1.5 ? (last.c >= (bars[bars.length - 2]?.c ?? last.c) ? 5 : -5) : 0;
  score = Math.max(0, Math.min(100, Math.round(score)));
  // 看空警示保留，不降盤整
  const bearishAlert = last.c < ma20 && (ma5 < ma20 || (volRatio >= 1.5 && last.c < (bars[bars.length - 2]?.c ?? last.c)));
  let direction = score >= 60 ? "偏多" : score <= 40 ? "偏空" : "盤整";
  if (bearishAlert && direction !== "偏空") direction = "偏空";
  const outlook = `${direction}（分數 ${score}）：收市 ${last.c.toFixed(2)} vs MA20 ${ma20.toFixed(2)}、MA5 ${ma5.toFixed(2)}、20日 ${ret20 >= 0 ? "+" : ""}${ret20.toFixed(1)}%、量比 ${volRatio.toFixed(2)} 倍${bearishAlert ? "；看空警示成立，保留偏空不降盤整" : ""}`;
  return { direction, low: +(last.c - atr).toFixed(3), high: +(last.c + atr).toFixed(3), outlook, score };
}

function readJson(path, fallback) {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback; } catch { return fallback; }
}

// 數據分工（2026-12-22 用戶定）：觀察清單行情/因子/紙上交易用 Yahoo（快、穩定、延遲標明），
// AI 選股候選池掃描用 AKShare 東財/新浪（重，只定時更新）。settings.source:
//   split（預設）= 清單 Yahoo + 候選 AKShare；akshare = 清單都用 AKShare（候選照 AKShare）；
//   yahoo（舊值）= 同 split 清單 Yahoo。候選池永遠 AKShare，唔好混淆價格來源。
const SOURCE_LABELS = {
  split: "分工：觀察清單 Yahoo Finance（可能延遲）＋候選池 AKShare（定時更新）",
  yahoo: "Yahoo Finance（可能延遲，休市顯示最後收市價）",
  akshare: "AKShare（東方財富／新浪源，延遲未明示，唔係實時保證；最後交易日見每卡日期）",
};
// 錯誤清洗：tqdm 進度條/ANSI/原始例外長文唔入數據檔唔上頁面，只出簡短中文原因。
function sanitizeError(raw) {
  const text = String(raw ?? "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(/\r|\n/)
    .filter(l => !/(it\/s|s\/it|%\||█|▏|▎|▍|▌|▋|▊|▉)/.test(l))
    .join(" ");
  if (/Push2RateLimit|限流|429|Too Many Requests/i.test(text)) return "東方財富限流";
  if (/timeout|timed out/i.test(text)) return "抓取逾時";
  if (/No module named|ModuleNotFoundError/i.test(text)) return "AKShare 未安裝";
  if (/Connection|URLError|ECONNRESET|fetch failed/i.test(text)) return "連接失敗";
  const brief = text.replace(/\s+/g, " ").trim();
  return brief ? brief.slice(0, 80) : "抓取失敗";
}
function runPythonScript(script, input, timeoutMs = 120000) {
  const env = { ...process.env, TQDM_DISABLE: "1", PYTHONWARNINGS: "ignore" };
  const run = () => spawnSync("python3", [join(ROOT, "scripts", script)], { input, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env });
  let r = run();
  if (r.status !== 0 && /No module named|ModuleNotFoundError/.test(r.stderr || "")) {
    console.log("AKShare 未安裝，pip install akshare 中…");
    const pip = spawnSync("python3", ["-m", "pip", "install", "-q", "akshare"], { encoding: "utf8", timeout: 300000 });
    if (pip.status !== 0) throw new Error(`pip install akshare 失敗：${sanitizeError(pip.stderr)}`);
    r = run();
  }
  if (r.error?.code === "ETIMEDOUT") throw new Error(`${script} 抓取逾時（超過 ${Math.round(timeoutMs / 1000)} 秒上限，已中止）`);
  if (r.status !== 0) throw new Error(`${script} 抓取失敗（${sanitizeError(r.stderr || r.stdout)}）`);
  return JSON.parse(r.stdout);
}
function fetchAkshare(watch) {
  return runPythonScript("fetch_akshare.py", JSON.stringify({ watch }));
}
// AI 選股每日候選池：港股池 + 美股池（東財列表篩選，限流轉新浪等效源，script 內處理）。
// 每池獨立空池保護：開市前成交額可能係 0／未更新，合資格跌到近乎 0 嘅「成功但空池」
// 唔可以洗走舊好池；該池合資格 <20 或候選 <20 就保留該池舊數據 + lastError 明示，
// 另一池正常照更新。兩池都唔得先保留成份舊檔。
// 跌幅保護（2026-12-22 實例）：朝早 09:52 新浪按成交額早停，掃 60 合資格 44，
// 舊保護只睇 >=20 就俾佢覆寫掃 360 合資格 300 嘅舊好池。而家舊池合資格 >=80
// 而新池跌到舊池一半以下，當部分/未累積掃描保留舊池；舊池已過 3 日先接受新池
// （避免市場轉勢後永遠卡住舊池），接受時 partialScan/scanNote 照明示。
function poolOk(pool) {
  return pool && Array.isArray(pool.candidates) && pool.candidates.length >= 20 && pool.qualified >= 20;
}
function poolRejectReason(fresh, old) {
  if (!poolOk(fresh)) return `合資格只有 ${fresh?.qualified ?? 0} 隻（可能開市前成交額未更新或抓取失敗）`;
  const oldQ = old?.qualified ?? 0;
  if (oldQ >= 80 && fresh.qualified < oldQ * 0.5) {
    const ageDays = old?.date && fresh?.date
      ? Math.round((Date.parse(fresh.date) - Date.parse(old.date)) / 86400000) : 0;
    if (!(ageDays > 3)) return `新池合資格 ${fresh.qualified} 隻，跌到舊池 ${oldQ} 隻嘅一半以下（可能朝早成交額未累積／部分掃描）`;
  }
  return null;
}
function updateCandidates() {
  const candPath = join(ROOT, "data", "candidates.json");
  const old = readJson(candPath, null);
  const oldPool = (key) => old?.[key] ?? (key === "hk" && old && Array.isArray(old.candidates) ? old : null);
  try {
    const out = runPythonScript("fetch_candidates.py", "", 90000); // 候選池總逾時 90 秒：東財全市場分頁限流時可拖幾分鐘，逾時保留舊池唔拖住 commit
    const merged = {};
    for (const key of ["hk", "us"]) {
      const fresh = out[key] ?? (key === "hk" ? out : null);
      const reject = poolRejectReason(fresh, oldPool(key));
      if (!reject) {
        merged[key] = fresh;
        console.log(`候選池[${key}]更新：${fresh.date} 掃 ${fresh.scanned} 隻、合資格 ${fresh.qualified} 隻、頭 ${fresh.candidates.length} 隻（${fresh.source}）`);
      } else {
        const kept = oldPool(key);
        const msg = `候選池[${key}]${reject}，保留舊池唔覆寫` +
          (fresh?.fetchErrors?.length ? `；${fresh.fetchErrors.map(sanitizeError).join("；")}` : "");
        merged[key] = kept && Array.isArray(kept.candidates) && kept.candidates.length
          ? { ...kept, lastError: msg, lastAttemptAt: new Date().toISOString() }
          : { date: null, generatedAt: null, source: null, rulesVersion: "v1", scanned: 0, qualified: 0, candidates: [], fetchErrors: fresh?.fetchErrors ?? [], lastError: msg, lastAttemptAt: new Date().toISOString() };
        console.error(`候選池[${key}]保留舊池（${merged[key].date ?? "未有舊池"}）：${msg}`);
      }
    }
    // 頂層保留港股欄位向後兼容
    const final = { ...merged.hk, hk: merged.hk, us: merged.us };
    writeFileSync(candPath, JSON.stringify(final, null, 1));
    return final;
  } catch (e) {
    const msg = `候選池抓取失敗（${sanitizeError(e instanceof Error ? e.message : e)}），保留舊池`;
    const keptHk = oldPool("hk"), keptUs = oldPool("us");
    const empty = { date: null, generatedAt: null, source: null, rulesVersion: "v1", scanned: 0, qualified: 0, candidates: [] };
    const hk = keptHk && Array.isArray(keptHk.candidates) ? { ...keptHk, lastError: msg, lastAttemptAt: new Date().toISOString() } : { ...empty, lastError: msg, lastAttemptAt: new Date().toISOString() };
    const us = keptUs && Array.isArray(keptUs.candidates) ? { ...keptUs, lastError: msg, lastAttemptAt: new Date().toISOString() } : { ...empty, lastError: msg, lastAttemptAt: new Date().toISOString() };
    const final = { ...hk, hk, us };
    writeFileSync(candPath, JSON.stringify(final, null, 1));
    console.error(`候選池更新失敗，保留舊池（hk ${hk.date ?? "未有"}／us ${us.date ?? "未有"}）：${msg}`);
    return final;
  }
}
async function main() {
  const slot = ["morning", "close", "evening", "manual"].includes(process.argv[2]) ? process.argv[2] : "manual";
  const watch = readJson(join(ROOT, "watchlist.json"), { stocks: [] }).stocks ?? [];
  const settings = readJson(join(ROOT, "data", "settings.json"), { source: "split" });
  const source = ["split", "akshare", "yahoo"].includes(settings.source) ? settings.source : "split";
  const watchSource = source === "akshare" ? "akshare" : "yahoo"; // split/yahoo 清單都用 Yahoo
  const symbols = [...INDICES.map(i => i[0]), ...watch.map(w => symbolFor(w.code, w.market))];
  let snaps = {}; const errors = [];
  if (watchSource === "yahoo") {
    const results = await Promise.allSettled(symbols.map(s => fetchYahoo(s)));
    symbols.forEach((sym, i) => {
      const r = results[i];
      if (r.status === "fulfilled") snaps[sym] = r.value;
      else errors.push(`${sym}: ${r.reason instanceof Error ? r.reason.message : "失敗"}`);
    });
  } else {
    try { const out = fetchAkshare(watch); snaps = out.snapshots ?? {}; errors.push(...(out.errors ?? [])); }
    catch (e) { errors.push(e instanceof Error ? e.message : "AKShare 失敗"); }
  }

  // 預測記錄：存喺 repo 累積命中率（同 Muse 版同一計法）
  const predPath = join(ROOT, "data", "predictions.json");
  const predictions = readJson(predPath, []);
  const today = hktDate(Date.now());
  for (const w of watch) {
    const snap = snaps[symbolFor(w.code, w.market)]; if (!snap) continue;
    const last = snap.bars[snap.bars.length - 1]; if (!last) continue;
    const p = predict(snap);
    if (p) {
      const targetDate = nextWeekday(last.d);
      if (!predictions.some(pr => pr.code === w.code && pr.market === w.market && pr.targetDate === targetDate)) {
        predictions.push({ code: w.code, market: w.market, madeDate: today, targetDate, direction: p.direction, low: p.low, high: p.high, basePrice: last.c, outlook: p.outlook, actualClose: null, dirHit: null, rangeHit: null });
      }
    }
    for (const pr of predictions) {
      if (pr.code !== w.code || pr.market !== w.market || pr.actualClose != null) continue;
      const bar = snap.bars.find(b => b.d >= pr.targetDate);
      if (!bar || bar.d < pr.targetDate) continue;
      if (bar.d === last.d && today < pr.targetDate) continue;
      const chg = bar.c - pr.basePrice;
      pr.actualClose = bar.c;
      pr.dirHit = pr.direction === "偏多" ? (chg > 0 ? 1 : 0) : pr.direction === "偏空" ? (chg < 0 ? 1 : 0) : (Math.abs(chg / pr.basePrice) <= 0.01 ? 1 : 0);
      pr.rangeHit = bar.c >= pr.low && bar.c <= pr.high ? 1 : 0;
    }
  }

  const hsi = snaps["^HSI"]; const us = ["^DJI", "^GSPC", "^IXIC"].map(s => snaps[s]).filter(Boolean);
  const fmtIdx = s => s && s.price != null && s.prevClose ? `${s.price.toLocaleString("en-US", { maximumFractionDigits: 2 })}（${((s.price / s.prevClose - 1) * 100).toFixed(2)}%，${s.bars[s.bars.length - 1]?.d ?? ""}）` : "資料不足";
  const usWatch = watch.filter(w => w.market === "US");
  const hkWatch = watch.filter(w => w.market !== "US");
  const usCloses = usWatch.map(w => { const s = snaps[w.code]; const l = s?.bars[s.bars.length - 1]; return l ? `${w.code} US$${l.c.toFixed(2)}（${l.d} 美東收市）` : `${w.code} 資料不足`; }).join("、") || "清單未有美股";
  const sess = usSessionHkt();
  let detail = "";
  if (slot === "morning") detail = `美股收市（美東 16:00 ${sess.abbr} = 香港清晨 ${sess.close}）：三大指數 道指 ${fmtIdx(us[0])}、標普 ${fmtIdx(us[1])}、納指 ${fmtIdx(us[2])}；美股觀察 ${usCloses}。恒指上日收市 ${fmtIdx(hsi)}；恒指期貨夜盤（17:00–翌日03:00）免費來源未核實，NOT_AVAILABLE（唔用現貨扮期貨）。港股＋美股隔日預測已更新。${await fetchShortSelling()}`;
  else if (slot === "close") detail = `港股證券 16:00 收市行情已抓（恒指 ${fmtIdx(hsi)}）；恒指期貨日間時段去到 16:30，16:00 期貨未收，唔扮已有完整期貨數據。美股今日香港時間 ${sess.open} 開市（${sess.abbr}，夏令21:30／冬令22:30），16:00 未開市，美股顯示最後收市價。`;
  else if (slot === "evening") detail = `港股資金面：南向資金全日總額/逐股淨買入免費官方結構化來源未核實，NOT_AVAILABLE（港股冇三大法人，唔扮）；披露易公告自動抓取未核實，逐股連結核對。${usMarketStatus()}。${await fetchShortSelling()}`;
  else detail = `手動更新（輕量）：恒指 ${fmtIdx(hsi)}；觀察清單港股 ${hkWatch.length} 檔、美股 ${usWatch.length} 檔已重新抓取（${SOURCE_LABELS[source]}）；候選池唔喺手動更新掃描，定時 07:10／16:00／21:00 先更新，池日期見 AI 選股分頁；${usMarketStatus()}。`;
  if (errors.length) detail += ` 失敗：${errors.join("；")}`;
  if (Object.keys(snaps).length === 0) detail = `抓取失敗，保留舊數據（數據源設定：${SOURCE_LABELS[source]}）。失敗：${errors.join("；")}`;

  // 合併舊 slots，唔好洗走其他時段狀態
  const dashPath = join(ROOT, "data", "dashboard.json");
  const old = readJson(dashPath, {});
  const slots = { ...(old.slots ?? {}), [slot]: { status: errors.length && Object.keys(snaps).length === 0 ? "更新失敗" : "已更新", detail, updatedAt: new Date().toISOString() } };
  // 抓取失敗嘅股票保留舊快照並標明，唔用假 0
  // 只保留指數+目前 watchlist 快照：已刪除股票舊快照唔再留喺 dashboard（預測歷史紀錄照保留喺 predictions.json）
  const mergedSnaps = {};
  for (const sym of symbols) { const v = snaps[sym] ?? old.snapshots?.[sym]; if (v) mergedSnaps[sym] = v; }

  // 名稱自動補齊：watchlist 名稱空白或等於代號時，用 Yahoo meta 公司名（longName/shortName）
  // 補入 dashboard 嘅 watchlist；用戶自填名稱優先唔覆寫，watchlist.json 原檔唔改。
  const resolvedWatch = watch.map(w => {
    const sym = symbolFor(w.code, w.market);
    const raw = String(w.name ?? "").trim();
    if (raw && raw !== w.code && raw !== sym) return w;
    const snap = mergedSnaps[sym];
    const auto = [snap?.longName, snap?.shortName, snap?.name].map(n => String(n ?? "").trim()).find(n => n && n !== w.code && n !== sym);
    return auto ? { ...w, name: auto, nameAuto: true } : { ...w, name: raw };
  });

  mkdirSync(join(ROOT, "data"), { recursive: true });
  writeFileSync(dashPath, JSON.stringify({ watchlist: resolvedWatch, indices: INDICES, snapshots: mergedSnaps, slots, fetchedAt: new Date().toISOString(), source: SOURCE_LABELS[source], sourceKey: source, errors }, null, 1));
  writeFileSync(predPath, JSON.stringify(predictions, null, 1));
  // 簡化：manual/即刻抓取只抓觀察清單+指數（輕量，Yahoo 並行約數秒），唔掃候選池；
  // 候選池（AKShare 全市場掃描，重）只喺定時抓取更新，失敗/逾時保留舊池唔拖住 dashboard commit。
  if (slot === "manual") console.log("手動更新：跳過候選池掃描（定時 07:10／16:00／21:00 先更新）");
  else updateCandidates();
  console.log(`[${slot}] 抓到 ${Object.keys(snaps).length}/${symbols.length}，預測記錄 ${predictions.length} 條`);
  console.log(detail);
  // 全部失敗都唔 exit(1)：dashboard 已寫入錯誤+sourceKey，workflow 要 commit 到，
  // 頁面先睇到失敗原因同新數據源，唔會輪詢等到超時以為冇反應。
  if (Object.keys(snaps).length === 0) console.error("全部抓取失敗（已寫入 dashboard 錯誤狀態，照 commit）");
}
main();
