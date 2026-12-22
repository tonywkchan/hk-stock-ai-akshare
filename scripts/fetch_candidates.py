#!/usr/bin/env python3
# AI 選股每日候選池：港股池 + 美股池全市場列表篩選排名，分開存。
# 港股主源 AKShare 東方財富 stock_hk_spot_em，限流/失敗轉新浪港股列表；
# 美股主源 AKShare 東方財富 stock_us_spot_em（東財美股延遲約15分鐘），
# 限流/失敗轉新浪美股列表（US_CategoryService.getList，按市值分頁，成交額=價×量估算）。
# 個別池兩邊都失敗：該池 candidates 空 + fetchErrors 明示，fetch.mjs 保留該池舊數據唔扮新。
# stdout 出 candidates.json：頂層保留港股欄位（向後兼容），另加 hk / us 兩區。
# 篩選規則（公開，rulesVersion=v1）：
#   港股 成交額 >= HK$5,000萬、股價 >= HK$1；美股 成交額 >= US$5,000萬、股價 >= US$5；
#   成交量 > 0、最新價 > 0（排除停牌/零成交）；美股排除代號含 ./ 同股價>US$10,000。
# 綜合分 100 = 流動性30（log成交額）+ 動能30（漲跌幅，-5%→0分、+10%→滿分）
#              + 強勢位置20（現價喺今日波幅位置）+ 波幅風險20（今日波幅越大扣越多）
# 呢個係動量篩選，唔係投資建議；升幅大嘅股追入風險高，頁面有明示。
import sys, json, math, re, socket, time, urllib.request, urllib.parse
socket.setdefaulttimeout(10)  # 東財限流時每請求快速失敗，唔好逐頁等到天荒地老
DEADLINE = time.time() + 80  # 總預算 80 秒（fetch.mjs 90 秒硬逾時兜底），超時保留舊池
from datetime import datetime, timezone, timedelta

HKT = timezone(timedelta(hours=8))
RULES_VERSION = "v1"
MIN_AMOUNT = 50_000_000   # 港股成交額門檻 HK$
MIN_PRICE = 1.0           # 港股股價門檻 HK$
US_MIN_AMOUNT = 50_000_000  # 美股成交額門檻 US$
US_MIN_PRICE = 5.0          # 美股股價門檻 US$（避 penny stock）
US_MAX_PRICE = 10_000.0
TOP_N = 20

def fnum(v):
    try:
        x = float(str(v).replace(",", "").replace("%", ""))
        return x if math.isfinite(x) else None
    except Exception:
        return None

def score_row(r, currency="HK$", min_amount=MIN_AMOUNT, min_price=MIN_PRICE):
    """r: 統一欄位 dict。回 (score, reasons) 或 None（唔合資格）。"""
    price, amount, vol, chg = r["price"], r["amount"], r["volume"], r["changePct"]
    if price is None or price < min_price: return None
    if amount is None or amount < min_amount: return None
    if not vol or vol <= 0: return None
    if chg is None: return None
    # 流動性 30：成交額 5千萬→約13分，10億→約24分，100億→30分（log 尺度）
    liq = max(0.0, min(30.0, (math.log10(amount) - 7.0) / 3.0 * 30.0))
    # 動能 30：漲跌幅 -5%→0，0%→10，+5%→20，+10%或以上→30
    mom = max(0.0, min(30.0, (chg + 5.0) / 15.0 * 30.0))
    # 強勢位置 20：現價喺今日低-高之間位置，貼近高位=強勢
    hi, lo = r.get("high"), r.get("low")
    if hi and lo and hi > lo:
        pos = max(0.0, min(1.0, (price - lo) / (hi - lo)))
    else:
        pos = 0.5
    pos_score = pos * 20.0
    # 波幅風險 20：今日波幅 (高-低)/昨收，<=2% 滿分，>=15% 零分
    prev = r.get("prevClose")
    rng = ((hi - lo) / prev * 100.0) if (hi and lo and prev) else None
    if rng is None:
        risk_score = 10.0
    else:
        risk_score = max(0.0, min(20.0, (15.0 - rng) / 13.0 * 20.0))
    total = round(liq + mom + pos_score + risk_score, 1)
    reasons = []
    reasons.append(f"成交額 {currency}{amount/1e8:.2f}億" + ("（流動性高）" if amount >= 5e8 else ""))
    if chg >= 5: reasons.append(f"今日升 {chg:.1f}%（動量強，追入風險高）")
    elif chg >= 1: reasons.append(f"今日升 {chg:.1f}%")
    elif chg <= -3: reasons.append(f"今日跌 {abs(chg):.1f}%（弱勢，靠流動性入池）")
    else: reasons.append(f"今日漲跌 {chg:+.1f}%")
    if pos >= 0.8: reasons.append("現價貼近今日高位")
    elif pos <= 0.2: reasons.append("現價貼近今日低位（弱勢）")
    if rng is not None and rng >= 10: reasons.append(f"今日波幅 {rng:.1f}%（波動大，扣風險分）")
    if r.get("turnover") is not None:
        reasons.append(f"換手率 {r['turnover']:.2f}%")
    return total, reasons, {"liquidity": round(liq, 1), "momentum": round(mom, 1),
                             "position": round(pos_score, 1), "risk": round(risk_score, 1)}

def clean_error(label, e):
    """錯誤只出簡短中文原因，原始例外長文/進度條唔入 candidates.json 唔上頁面。"""
    raw = f"{type(e).__name__}: {e}"
    if re.search(r"Push2RateLimit|限流|429|Too Many Requests", raw, re.I):
        return f"{label}限流"
    if re.search(r"timeout|timed out|Timeout", raw, re.I):
        return f"{label}抓取逾時"
    if re.search(r"Connection|URLError|RemoteDisconnected|ConnectionError", raw, re.I):
        return f"{label}連接失敗"
    if "無數據" in raw:
        return f"{label}無數據"
    return f"{label}抓取失敗"

def norm_code(sym):
    s = str(sym).strip()
    if s.isdigit():
        return s.lstrip("0").zfill(4) if len(s) <= 5 else s
    return s

def from_eastmoney():
    import akshare as ak
    df = ak.stock_hk_spot_em()
    cols = {str(c): c for c in df.columns}
    def pick(row, *names):
        for n in names:
            if n in cols: return row[cols[n]]
        return None
    rows = []
    for _, row in df.iterrows():
        rows.append({
            "code": norm_code(pick(row, "代码", "代碼", "symbol")),
            "name": str(pick(row, "名称", "名稱", "name") or ""),
            "price": fnum(pick(row, "最新价", "最新價")),
            "changePct": fnum(pick(row, "涨跌幅", "漲跌幅")),
            "volume": fnum(pick(row, "成交量")),
            "amount": fnum(pick(row, "成交额", "成交額")),
            "high": fnum(pick(row, "最高")), "low": fnum(pick(row, "最低")),
            "prevClose": fnum(pick(row, "昨收")),
            "turnover": fnum(pick(row, "换手率", "換手率")),
            "tickTime": None,
        })
    return rows, "AKShare 東方財富 stock_hk_spot_em", {"partialScan": False, "scanNote": "東財全市場列表"}

def from_sina():
    rows, tick, seen = [], None, set()
    stop_reason = "page_cap"
    # 按成交額降序分頁（每頁60），攞到成交額跌穿門檻或最多10頁（600隻）為止
    for page in range(1, 11):
        if time.time() > DEADLINE: break
        params = {"page": str(page), "num": "60", "sort": "amount", "asc": "0",
                  "node": "qbgg_hk", "_s_r_a": "page"}
        url = ("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
               "Market_Center.getHKStockData?" + urllib.parse.urlencode(params))
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0",
                                                    "Referer": "https://finance.sina.com.cn"})
        data = json.loads(urllib.request.urlopen(req, timeout=20).read().decode("utf-8", "replace"))
        if not data:
            stop_reason = "empty_page"; break
        for d in data:
            code = norm_code(d.get("symbol"))
            if code in seen: continue
            seen.add(code)
            rows.append({
                "code": code, "name": d.get("name") or "",
                "price": fnum(d.get("lasttrade")), "changePct": fnum(d.get("changepercent")),
                "volume": fnum(d.get("volume")), "amount": fnum(d.get("amount")),
                "high": fnum(d.get("high")), "low": fnum(d.get("low")),
                "prevClose": fnum(d.get("prevclose")), "turnover": None,
                "tickTime": d.get("ticktime"),
            })
            tick = d.get("ticktime") or tick
        # 按成交額降序：頁尾已跌穿門檻，之後嘅股成交額更低、唔會合資格，
        # 早停唔漏合資格股；但 scanned 只係掃到嗰度，唔係全市場隻數，要明示。
        if fnum(data[-1].get("amount")) is not None and fnum(data[-1].get("amount")) < MIN_AMOUNT:
            stop_reason = "amount_threshold"; break
    if not rows: raise ValueError("新浪港股列表無數據")
    if stop_reason == "amount_threshold":
        meta = {"partialScan": False,
                "scanNote": f"新浪按成交額降序掃到第 {len(rows)} 隻已跌穿 HK$5,000萬門檻即停（之後成交額更低唔合資格）；掃描數唔係全市場隻數，朝早成交額未累積時掃描/合資格會明顯較少"}
    elif stop_reason == "empty_page":
        meta = {"partialScan": False, "scanNote": "新浪列表掃到尾頁"}
    else:
        meta = {"partialScan": True,
                "scanNote": f"部分掃描：新浪按成交額降序只掃頭 {len(rows)} 隻（頁數上限），唔係全市場，排名可能漏股"}
    return rows, "新浪港股列表（東財限流後備，AKShare spot 同源）", meta

def us_from_eastmoney():
    import akshare as ak
    df = ak.stock_us_spot_em()
    cols = {str(c): c for c in df.columns}
    def pick(row, *names):
        for n in names:
            if n in cols: return row[cols[n]]
        return None
    rows = []
    for _, row in df.iterrows():
        raw = str(pick(row, "代码", "代碼", "symbol") or "").strip()
        code = raw.split(".")[-1] if raw[:1].isdigit() and "." in raw else raw
        rows.append({
            "code": code.upper(),
            "name": str(pick(row, "名称", "名稱", "name") or ""),
            "price": fnum(pick(row, "最新价", "最新價")),
            "changePct": fnum(pick(row, "涨跌幅", "漲跌幅")),
            "volume": fnum(pick(row, "成交量")),
            "amount": fnum(pick(row, "成交额", "成交額")),
            "high": fnum(pick(row, "最高")), "low": fnum(pick(row, "最低")),
            "prevClose": fnum(pick(row, "昨收")),
            "turnover": fnum(pick(row, "换手率", "換手率")),
            "tickTime": None,
        })
    if not rows: raise ValueError("東財美股列表無數據")
    return rows, "AKShare 東方財富 stock_us_spot_em（美股延遲約15分鐘）", {"partialScan": False, "scanNote": "東財全市場列表"}

def us_from_sina():
    rows, seen = [], set()
    # 按市值降序分頁（每頁20），掃頭15頁（300隻大市值）足夠篩流動性候選
    for page in range(1, 16):
        if time.time() > DEADLINE: break
        url = ("https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var%20t=/"
               f"US_CategoryService.getList?page={page}&num=60&sort=amount&asc=0&market=&id=")
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0",
                                                    "Referer": "https://finance.sina.com.cn"})
        text = urllib.request.urlopen(req, timeout=20).read().decode("utf-8", "replace")
        m = re.search(r"var t=\((.*)\)", text, re.S)
        if not m: break
        data = json.loads(m.group(1)).get("data") or []
        if not data: break
        for d in data:
            code = str(d.get("symbol") or "").strip().upper()
            if code in seen: continue
            seen.add(code)
            price, vol = fnum(d.get("price")), fnum(d.get("volume"))
            rows.append({
                "code": code,
                "name": d.get("cname") or d.get("name") or "",
                "price": price, "changePct": fnum(d.get("chg")),
                "volume": vol,
                "amount": (price * vol) if (price and vol) else None,
                "high": fnum(d.get("high")), "low": fnum(d.get("low")),
                "prevClose": fnum(d.get("preclose")), "turnover": None,
                "tickTime": None,
            })
    if not rows: raise ValueError("新浪美股列表無數據")
    return rows, "新浪美股列表（東財限流後備，成交額=價×量估算，延遲未明示）", {
        "partialScan": True,
        "scanNote": f"部分掃描：新浪按成交額降序只掃頭 {len(rows)} 隻，唔係全市場，排名可能漏股"}

def build_pool(market, primary, fallback, currency, min_amount, min_price, rules):
    errors = []
    try:
        rows, source, meta = primary()
    except Exception as e:
        errors.append(clean_error("東方財富", e) + "，已轉新浪後備")
        try:
            rows, source, meta = fallback()
        except Exception as e2:
            errors.append(clean_error("新浪後備", e2))
            now = datetime.now(HKT)
            return {"date": None, "generatedAt": None, "source": None,
                    "rulesVersion": RULES_VERSION, "rules": rules,
                    "scanned": 0, "qualified": 0, "partialScan": False, "scanNote": None,
                    "fetchErrors": errors, "candidates": []}
    scored = []
    for r in rows:
        code = str(r["code"] or "")
        if market == "HK":
            if not code.isdigit(): continue
        else:
            if not re.fullmatch(r"[A-Z][A-Z0-9-]{0,9}", code): continue
            if r["price"] is not None and r["price"] > US_MAX_PRICE: continue
        s = score_row(r, currency, min_amount, min_price)
        if s is None: continue
        total, reasons, parts = s
        scored.append({**r, "market": market, "score": total, "scoreParts": parts, "reasons": reasons})
    scored.sort(key=lambda x: -x["score"])
    now = datetime.now(HKT)
    return {
        "date": now.strftime("%Y-%m-%d"),
        "generatedAt": now.isoformat(),
        "source": source,
        "rulesVersion": RULES_VERSION,
        "rules": rules,
        "scanned": len(rows),
        "qualified": len(scored),
        "partialScan": bool(meta.get("partialScan")),
        "scanNote": meta.get("scanNote"),
        "fetchErrors": errors,
        "candidates": scored[:TOP_N],
    }

def main():
    hk = build_pool("HK", from_eastmoney, from_sina, "HK$", MIN_AMOUNT, MIN_PRICE,
        f"成交額≥HK${MIN_AMOUNT/1e7:.0f}千萬、股價≥HK${MIN_PRICE:g}、成交量>0（排除停牌/零成交）；綜合分=流動性30+動能30+強勢位置20+波幅風險20。動量篩選，唔係投資建議。")
    us = build_pool("US", us_from_eastmoney, us_from_sina, "US$", US_MIN_AMOUNT, US_MIN_PRICE,
        f"成交額≥US${US_MIN_AMOUNT/1e7:.0f}千萬、股價 US${US_MIN_PRICE:g}–{US_MAX_PRICE:g}、成交量>0（排除停牌/零成交/代號含./）；綜合分=流動性30+動能30+強勢位置20+波幅風險20。東財美股延遲約15分鐘。動量篩選，唔係投資建議。")
    # 頂層保留港股欄位向後兼容舊頁面；新頁面讀 hk / us 兩區
    out = {**hk, "hk": hk, "us": us}
    json.dump(out, sys.stdout, ensure_ascii=False)

if __name__ == "__main__":
    main()
