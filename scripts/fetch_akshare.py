#!/usr/bin/env python3
# AKShare 抓取：stdin 收 {"watch":[{"code":"0700","market":"HK"},...]}
# stdout 出 {"snapshots":{symbol:{...同 Yahoo snapshot 格式...}},"errors":[...]}
# 歷史日線：東方財富優先，失敗/限流轉新浪。
# 注意：新浪/東財歷史日線最後一根通常只到上一個交易日，唔包今日盤中
# （實測 2026-12-21：0100 新浪日線最後 2026-12-18 收 218.8，今日市價 248.8）。
# 所以抓完歷史後再用新浪實時報價（hq.sinajs.cn，AKShare spot 同一源，
# 批量一請求，唔使 AKShare 全市場分頁）覆蓋最新價同今日 OHLC。
# spot 攞唔到/日期滯後時 snapshot 標 stale，頁面當眼警告，唔扮今日價。
import sys, json, re, urllib.request
from datetime import datetime, timezone, timedelta

HKT = timezone(timedelta(hours=8))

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
            "marketTime": None, "bars": bars, "sourceVia": via,
            "priceDate": last["d"], "stale": False}

def sina_spot(codes):
    """批量新浪實時報價。codes: hq 代號 list。回 {代號: [欄位]}。"""
    url = "https://hq.sinajs.cn/list=" + ",".join(codes)
    req = urllib.request.Request(url, headers={"Referer": "https://finance.sina.com.cn",
                                                "User-Agent": "Mozilla/5.0"})
    text = urllib.request.urlopen(req, timeout=15).read().decode("gbk", "replace")
    out = {}
    for m in re.finditer(r'hq_str_(\w+)="([^"]*)"', text):
        if m.group(2):
            out[m.group(1)] = m.group(2).split(",")
    return out

def overlay_hk(s, f):
    # hk 欄位: 英文名,中文名,今開,昨收,最高,最低,最新價,漲跌,漲跌%,買一,賣一,成交額,成交量,...,日期,時間
    o, prev, h, l, price = float(f[2]), float(f[3]), float(f[4]), float(f[5]), float(f[6])
    vol, date, tm = float(f[12]), f[17].replace("/", "-"), f[18]
    if price <= 0 or not date:
        raise ValueError("spot 無價")
    apply_spot(s, date, o, h, l, price, vol, prev, tm)

def overlay_us(s, f):
    # gb_ 欄位: 中文名,最新價,漲跌%,北京時間,漲跌,今開,最高,最低,...,成交量(10),...,美東日期時間(25: Dec 18 04:00PM EST)
    price, o, h, l, vol = float(f[1]), float(f[5]), float(f[6]), float(f[7]), float(f[10])
    # 昨收 = 最新價 - 漲跌額
    prev = price - float(f[4])
    # 美東交易日由欄位25解析，唔用北京日期（跨日會錯）
    date = datetime.strptime(f[25].strip()[:6] + " " + f[29].strip(), "%b %d %Y").strftime("%Y-%m-%d")
    if price <= 0:
        raise ValueError("spot 無價")
    apply_spot(s, date, o, h, l, price, vol, prev, f[25].strip())

def apply_spot(s, date, o, h, l, price, vol, prev, tm):
    bars = s["bars"]
    if bars and bars[-1]["d"] == date:
        bars[-1].update({"o": o or bars[-1]["o"], "h": max(h, price), "l": min(l, price) if l else bars[-1]["l"],
                         "c": price, "v": vol or bars[-1]["v"]})
    elif not bars or date > bars[-1]["d"]:
        bars.append({"d": date, "o": o or price, "h": max(h, price), "l": min(l, price) if l else price,
                     "c": price, "v": vol, "adj": None})
        s["bars"] = bars[-260:]
    else:
        return  # spot 日期舊過歷史，唔覆蓋
    s["price"], s["prevClose"], s["priceDate"], s["spotTime"] = price, prev, date, tm
    if "實時" not in s["sourceVia"]:
        s["sourceVia"] = (s["sourceVia"] + "+新浪實時") if s["sourceVia"] else "新浪實時"

def mark_stale(snaps, watch):
    """開市後價格日期唔係今日 = 滯後，當眼標示。休市/未開市唔標。"""
    now_hk = datetime.now(HKT)
    hk_open = now_hk.weekday() < 5 and (now_hk.hour, now_hk.minute) >= (9, 30)
    # 美東約略：UTC-5（冬令）/UTC-4（夏令），用 UTC 時間判斷開市（14:30/13:30 UTC 起）
    now_utc = datetime.now(timezone.utc)
    us_open = now_utc.weekday() < 5 and (now_utc.hour, now_utc.minute) >= (13, 30)
    us_today = (now_utc - timedelta(hours=5)).strftime("%Y-%m-%d")
    for sym, s in snaps.items():
        is_us = not sym.endswith(".HK") and sym not in ("^HSI", "^HSCE")
        if is_us:
            s["stale"] = bool(us_open and s.get("priceDate") and s["priceDate"] < us_today)
        else:
            s["stale"] = bool(hk_open and s.get("priceDate") and s["priceDate"] < now_hk.strftime("%Y-%m-%d"))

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
    # 實時 spot 覆蓋（港股/港指/美股；美指新浪 int_ 數據唔可靠，唔覆蓋）
    spot_map = {"^HSI": ("hkHSI", overlay_hk), "^HSCE": ("hkHSCEI", overlay_hk)}
    for w in req.get("watch", []):
        code, market = w["code"], w.get("market", "HK")
        if market == "US":
            spot_map[code] = (f"gb_{code.lower()}", overlay_us)
        else:
            spot_map[f"{code}.HK"] = (f"hk{code.zfill(5)}", overlay_hk)
    try:
        quotes = sina_spot([c for c, _ in spot_map.values()])
        for sym, (hq, fn) in spot_map.items():
            if sym in snaps and hq in quotes:
                try:
                    fn(snaps[sym], quotes[hq])
                except Exception as e:
                    errors.append(f"{sym}: 實時報價覆蓋失敗（{str(e)[:80]}），顯示歷史最後價")
    except Exception as e:
        errors.append(f"新浪實時報價攞唔到（{type(e).__name__}: {str(e)[:80]}），價格可能滯後一日")
    mark_stale(snaps, req.get("watch", []))
    json.dump({"snapshots": snaps, "errors": errors}, sys.stdout, ensure_ascii=False)

if __name__ == "__main__":
    main()
