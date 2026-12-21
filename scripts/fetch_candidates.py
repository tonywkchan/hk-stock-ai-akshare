#!/usr/bin/env python3
# AI 選股每日候選池：港股全市場實時列表篩選排名。
# 主源 AKShare 東方財富 stock_hk_spot_em；限流/失敗轉新浪等效列表接口
# （vip.stock.finance.sina.com.cn Market_Center.getHKStockData，按成交額分頁）。
# 兩邊都失敗：exit 1 + stderr 明示，fetch.mjs 保留舊池唔扮新數據。
# stdout 出 candidates.json 內容：{date, generatedAt, source, rulesVersion, rules, scanned, candidates[20]}
# 篩選規則（公開，rulesVersion=v1）：
#   成交額 >= HK$5,000萬、股價 >= HK$1、成交量 > 0、最新價 > 0（排除停牌/零成交）
# 綜合分 100 = 流動性30（log成交額）+ 動能30（漲跌幅，-5%→0分、+10%→滿分）
#              + 強勢位置20（現價喺今日波幅位置）+ 波幅風險20（今日波幅越大扣越多）
# 呢個係動量篩選，唔係投資建議；升幅大嘅股追入風險高，頁面有明示。
import sys, json, math, urllib.request, urllib.parse
from datetime import datetime, timezone, timedelta

HKT = timezone(timedelta(hours=8))
RULES_VERSION = "v1"
MIN_AMOUNT = 50_000_000   # 成交額門檻 HK$
MIN_PRICE = 1.0           # 股價門檻 HK$
TOP_N = 20

def fnum(v):
    try:
        x = float(str(v).replace(",", "").replace("%", ""))
        return x if math.isfinite(x) else None
    except Exception:
        return None

def score_row(r):
    """r: 統一欄位 dict。回 (score, reasons) 或 None（唔合資格）。"""
    price, amount, vol, chg = r["price"], r["amount"], r["volume"], r["changePct"]
    if price is None or price < MIN_PRICE: return None
    if amount is None or amount < MIN_AMOUNT: return None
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
    reasons.append(f"成交額 HK${amount/1e8:.2f}億" + ("（流動性高）" if amount >= 5e8 else ""))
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
    return rows, "AKShare 東方財富 stock_hk_spot_em"

def from_sina():
    rows, tick = [], None
    # 按成交額降序分頁（每頁60），攞到成交額跌穿門檻或最多10頁（600隻）為止
    for page in range(1, 11):
        params = {"page": str(page), "num": "60", "sort": "amount", "asc": "0",
                  "node": "qbgg_hk", "_s_r_a": "page"}
        url = ("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
               "Market_Center.getHKStockData?" + urllib.parse.urlencode(params))
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0",
                                                    "Referer": "https://finance.sina.com.cn"})
        data = json.loads(urllib.request.urlopen(req, timeout=20).read().decode("utf-8", "replace"))
        if not data: break
        for d in data:
            rows.append({
                "code": norm_code(d.get("symbol")), "name": d.get("name") or "",
                "price": fnum(d.get("lasttrade")), "changePct": fnum(d.get("changepercent")),
                "volume": fnum(d.get("volume")), "amount": fnum(d.get("amount")),
                "high": fnum(d.get("high")), "low": fnum(d.get("low")),
                "prevClose": fnum(d.get("prevclose")), "turnover": None,
                "tickTime": d.get("ticktime"),
            })
            tick = d.get("ticktime") or tick
        if fnum(data[-1].get("amount")) is not None and fnum(data[-1].get("amount")) < MIN_AMOUNT:
            break
    if not rows: raise ValueError("新浪港股列表無數據")
    return rows, "新浪港股列表（東財限流後備，AKShare spot 同源）"

def main():
    errors = []
    try:
        rows, source = from_eastmoney()
    except Exception as e:
        errors.append(f"東方財富失敗（{type(e).__name__}: {str(e)[:100]}）")
        try:
            rows, source = from_sina()
        except Exception as e2:
            print(f"候選池抓取失敗：{errors[0]}；新浪後備亦失敗（{type(e2).__name__}: {str(e2)[:100]}）", file=sys.stderr)
            sys.exit(1)
    scored = []
    for r in rows:
        if not r["code"] or not str(r["code"]).isdigit(): continue
        s = score_row(r)
        if s is None: continue
        total, reasons, parts = s
        scored.append({**r, "market": "HK", "score": total, "scoreParts": parts, "reasons": reasons})
    scored.sort(key=lambda x: -x["score"])
    now = datetime.now(HKT)
    out = {
        "date": now.strftime("%Y-%m-%d"),
        "generatedAt": now.isoformat(),
        "source": source,
        "rulesVersion": RULES_VERSION,
        "rules": f"成交額≥HK${MIN_AMOUNT/1e7:.0f}千萬、股價≥HK${MIN_PRICE:g}、成交量>0（排除停牌/零成交）；綜合分=流動性30+動能30+強勢位置20+波幅風險20。動量篩選，唔係投資建議。",
        "scanned": len(rows),
        "qualified": len(scored),
        "fetchErrors": errors,
        "candidates": scored[:TOP_N],
    }
    json.dump(out, sys.stdout, ensure_ascii=False)

if __name__ == "__main__":
    main()
