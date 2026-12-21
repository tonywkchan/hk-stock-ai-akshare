#!/usr/bin/env python3
# AKShare 抓取：stdin 收 {"watch":[{"code":"0700","market":"HK"},...]}
# stdout 出 {"snapshots":{symbol:{...同 Yahoo snapshot 格式...}},"errors":[...]}
# 東方財富源優先（有當日最新價），失敗/限流自動轉新浪源（日線，延遲未明示，唔扮實時）。
import sys, json

def bars_from(df):
    cols = {str(c).lower(): c for c in df.columns}
    def col(*names):
        for n in names:
            if n in cols: return cols[n]
            if n in df.columns: return n
        return None
    dc, oc, hc, lc, cc, vc = col("date","日期"), col("open","开盘"), col("high","最高"), col("low","最低"), col("close","收盘"), col("volume","成交量")
    bars = []
    for _, r in df.iterrows():
        try:
            c = float(r[cc])
        except Exception:
            continue
        bars.append({"d": str(r[dc])[:10], "o": float(r[oc]) if oc else c, "h": float(r[hc]) if hc else c,
                     "l": float(r[lc]) if lc else c, "c": c, "v": float(r[vc]) if vc and r[vc] == r[vc] else 0, "adj": None})
    return bars[-260:]

def snap(symbol, bars, currency, via=""):
    if not bars: raise ValueError("無歷史數據")
    last, prev = bars[-1], bars[-2] if len(bars) > 1 else None
    return {"symbol": symbol, "name": symbol, "longName": None, "shortName": None,
            "price": last["c"], "prevClose": prev["c"] if prev else None, "currency": currency,
            "marketTime": None, "bars": bars, "sourceVia": via}

def main():
    req = json.load(sys.stdin)
    import akshare as ak
    snaps, errors = {}, []
    jobs = []  # (symbol, currency, [callables 東財, 新浪])
    jobs.append(("^HSI", "HKD", [("東方財富",lambda: ak.index_hk_daily_em(symbol="HSI")), ("新浪",lambda: ak.index_hk_daily_sina(symbol="HSI"))]))
    jobs.append(("^HSCE", "HKD", [("東方財富",lambda: ak.index_hk_daily_em(symbol="HSCEI")), ("新浪",lambda: ak.index_hk_daily_sina(symbol="HSCEI"))]))
    for sym, sina in [("^DJI", ".DJI"), ("^GSPC", ".INX"), ("^IXIC", ".IXIC")]:
        jobs.append((sym, "USD", [("新浪",lambda s=sina: ak.index_us_daily_sina(symbol=s))]))
    for w in req.get("watch", []):
        code, market = w["code"], w.get("market", "HK")
        if market == "US":
            # 東財美股要市場前綴（105=NASDAQ,106=NYSE,107=AMEX），逐個試；新浪直接 ticker
            fns = [("東方財富",lambda p=p, c=code: ak.stock_us_hist_em(symbol=f"{p}.{c}", period="daily", adjust="")) for p in ("105", "106", "107")]
            fns.append(("新浪",lambda c=code: ak.stock_us_hist_sina(symbol=c, adjust="")))
            jobs.append((code, "USD", fns))
        else:
            jobs.append((f"{code}.HK", "HKD", [
                ("東方財富",lambda c=code: ak.stock_hk_hist_em(symbol=c.zfill(5), period="daily", adjust="")),
                ("新浪",lambda c=code: ak.stock_hk_hist_sina(symbol=c.zfill(5), adjust=""))]))
    for symbol, currency, fns in jobs:
        last_err = None
        for via, fn in fns:
            try:
                snaps[symbol] = snap(symbol, bars_from(fn()), currency, via)
                last_err = None
                break
            except Exception as e:
                last_err = e
        if last_err is not None:
            errors.append(f"{symbol}: AKShare 抓取失敗（{type(last_err).__name__}: {str(last_err)[:120]}）")
    json.dump({"snapshots": snaps, "errors": errors}, sys.stdout, ensure_ascii=False)

if __name__ == "__main__":
    main()
