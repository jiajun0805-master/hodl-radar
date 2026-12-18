#!/usr/bin/env python3
"""HODL 24/7 數據雷達：本機伺服器
用法：在這個資料夾打開終端機，輸入  python server.py
然後用瀏覽器打開  http://localhost:8000

它做兩件事：
1. 把網頁檔案（index.html、app.js）給瀏覽器
2. 幫網頁去跟幣安／OKX／Bybit、恐懼貪婪指數、新聞網站、交易所公告（Bybit、Bitget、KuCoin）、
   Hyperliquid（美股代幣）、證交所（台股）、CoinGecko（市值）拿資料
   （避開瀏覽器的跨網域限制）
只用 Python 內建功能，不用 pip 安裝任何東西。
"""
import http.cookiejar
import http.server
import os
import json
import re
import shutil
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
ROUTES = {
    "/fapi/": "https://fapi.binance.com/fapi/",
    "/futures/data/": "https://fapi.binance.com/futures/data/",
    "/okx/api/v5/": "https://www.okx.com/api/v5/",
    "/bybit/v5/market/": "https://api.bybit.com/v5/market/",
    "/fng/": "https://api.alternative.me/fng/",
}


FEED_HOSTS = {"www.blocktempo.com", "blocktempo.com", "abmedia.io", "blockcast.it", "tw.stock.yahoo.com", "cointelegraph.com", "www.coindesk.com",
              "www.theblock.co", "decrypt.co"}
# 交易所的上幣／下架公告（都是各交易所文件裡公開、不用金鑰的官方 API；網址固定，網頁只能選代號）
ANN = {
    "bybit_new": "https://api.bybit.com/v5/announcements/index?locale=zh-TW&type=new_crypto&limit=20",
    "bybit_del": "https://api.bybit.com/v5/announcements/index?locale=zh-TW&type=delistings&limit=20",
    "bitget_new": "https://api.bitget.com/api/v2/public/annoucements?language=zh_CN&annType=coin_listings",
    "bitget_del": "https://api.bitget.com/api/v2/public/annoucements?language=zh_CN&annType=symbol_delisting",
    "kucoin_new": "https://api.kucoin.com/api/v3/announcements?annType=new-listings&lang=zh_HK&pageSize=20",
    "kucoin_del": "https://api.kucoin.com/api/v3/announcements?annType=delistings&lang=zh_HK&pageSize=20",
}

# 證交所即時報價：每 5 秒最多 3 次，超過會被鎖 IP，所以這裡強制每次間隔 1.8 秒（開好幾個分頁也一樣）
MIS = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp?json=1&delay=0&ex_ch="
MIS_LOCK = threading.Lock()
MIS_LAST = [0.0]
MIS_OPENER = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
MIS_WARM = [False]
MIS_HOME = "https://mis.twse.com.tw/stock/index.jsp"
# Python 3.13 起的憑證檢查比較嚴格，證交所的憑證鏈缺一個欄位（Subject Key Identifier）會被擋。
# 遇到這種情況就改用系統內建的 curl 連證交所：憑證還是會完整檢查，只是改由 Windows 驗證（跟 Chrome、Edge 一樣）。
MIS_CURL = [False]
MIS_JAR = os.path.join(tempfile.gettempdir(), "hodl-radar-twse-cookies.txt")


def find_curl():
    root = os.environ.get("SystemRoot")
    if root and os.path.exists(os.path.join(root, "System32", "curl.exe")):
        return os.path.join(root, "System32", "curl.exe")   # Windows 內建的那個（用 Windows 的憑證驗證）
    return shutil.which("curl")


def curl_get(url, hdr, timeout):
    exe = find_curl()
    if not exe:
        raise RuntimeError("找不到 curl")
    cmd = [exe, "--silent", "--show-error", "--max-time", str(timeout), "-A", hdr["User-Agent"], "-H", "Referer: " + hdr["Referer"],
           "-c", MIS_JAR, "-b", MIS_JAR, "-w", "\n%{http_code}", url]
    r = subprocess.run(cmd, capture_output=True, timeout=timeout + 10, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if r.returncode != 0:
        msg = r.stderr.decode("utf-8", "replace").strip()
        raise RuntimeError("curl：" + (msg[6:] if msg.startswith("curl: ") else msg or f"結束碼 {r.returncode}"))
    body, _, code = r.stdout.rpartition(b"\n")
    return body, int(code.strip() or 0)


def mis_fetch(url, hdr, timeout):
    if MIS_CURL[0]:
        return curl_get(url, hdr, timeout)
    try:
        with MIS_OPENER.open(urllib.request.Request(url, headers=hdr), timeout=timeout) as r:
            return r.read(), r.status
    except urllib.error.HTTPError:
        raise
    except urllib.error.URLError as e:
        if isinstance(e.reason, ssl.SSLCertVerificationError) and find_curl():
            MIS_CURL[0] = True
            tw_say("Python 不接受證交所的憑證格式（" + str(e.reason.verify_message or e.reason) + "），改用系統內建的 curl 連線；憑證一樣會檢查，由 Windows 驗證")
            return curl_get(url, hdr, timeout)
        raise
TW_SAID = set()

# 台股日 K（證交所／櫃買中心的官方盤後資料，一次一個月）：
#  兩邊都會擋抓太快的人，所以各自排隊（證交所每次隔 2.2 秒、櫃買 1.2 秒）；
#  過去的月份不會再變，存在暫存資料夾裡永遠用；這個月 10 分鐘內直接給上次的結果。
TWD_LOCK = {"tse": threading.Lock(), "otc": threading.Lock()}
TWD_GAP = {"tse": 2.2, "otc": 1.2}
TWD_LAST = {"tse": 0.0, "otc": 0.0}
TWD_MEM = {}
TWD_DIR = os.path.join(tempfile.gettempdir(), "hodl-radar-twday")


def tw_num(x):
    try:
        v = float(str(x).replace(",", "").strip())
        return v if v > 0 else None
    except ValueError:
        return None


def twd_parse(j, ex):
    # 欄位用名稱找（交易所改欄位順序也不怕），找不到再用預設順序
    t = (j.get("tables") or [{}])[0] if isinstance(j.get("tables"), list) else {}
    rows = j.get("data") or j.get("aaData") or t.get("data") or []
    fields = [str(f).replace(" ", "").replace("\u3000", "") for f in (j.get("fields") or t.get("fields") or [])]

    def col(keys, dflt):
        for i, f in enumerate(fields):
            if any(k in f for k in keys):
                return i
        return dflt
    i_d, i_o, i_h, i_l, i_c = col(["日期"], 0), col(["開盤"], 3), col(["最高"], 4), col(["最低"], 5), col(["收盤"], 6)
    i_v = col(["成交股數", "成交張數", "成交仟股"], 1)
    i_a = col(["成交金額", "成交仟元"], 2)
    v_div = 1000.0 if (fields and "股數" in fields[i_v]) or (not fields and ex == "tse") else 1.0      # 統一成「張」
    a_mul = 1000.0 if (fields and "仟元" in fields[i_a]) or (not fields and ex == "otc") else 1.0     # 統一成「元」
    out = []
    for r in rows:
        try:
            y, m, d = [int(x) for x in str(r[i_d]).strip().replace("＊", "").replace("*", "").split("/")]
            o, h, l, c = tw_num(r[i_o]), tw_num(r[i_h]), tw_num(r[i_l]), tw_num(r[i_c])
            if not c:
                continue   # 那天沒成交
            o, h, l = o or c, h or c, l or c
            out.append([f"{y + 1911 if y < 1911 else y:04d}-{m:02d}-{d:02d}", o, max(h, o, c), min(l, o, c), c,
                        round((tw_num(r[i_v]) or 0) / v_div, 3), round((tw_num(r[i_a]) or 0) * a_mul)])
        except (ValueError, IndexError, TypeError):
            continue
    out.sort()
    return out


def twd_urls(ex, code, y, m):
    if ex == "tse":
        q = f"date={y:04d}{m:02d}01&stockNo={code}&response=json"
        return ["https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?" + q,
                "https://www.twse.com.tw/exchangeReport/STOCK_DAY?" + q], "https://www.twse.com.tw/zh/trading/historical/stock-day.html"
    return ["https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock?code=" + code + f"&date={y:04d}/{m:02d}/01&response=json",
            "https://www.tpex.org.tw/web/stock/aftertrading/daily_trading_info/st43_result.php?l=zh-tw" + f"&d={y - 1911}/{m:02d}&stkno=" + code], \
        "https://www.tpex.org.tw/zh-tw/mainboard/trading/info/stock-pricing.html"


def twd_get(ex, code, ym):
    y, m = int(ym[:4]), int(ym[4:])
    now = time.gmtime(time.time() + 8 * 3600)
    past = (y, m) < (now.tm_year, now.tm_mon)
    key = f"{ex}_{code}_{ym}"
    hit = TWD_MEM.get(key)
    if hit and (past or time.time() - hit[0] < 600):
        return hit[1]
    fn = os.path.join(TWD_DIR, key + ".json")
    if past and os.path.exists(fn):
        try:
            with open(fn, encoding="utf-8") as f:
                bars = json.load(f)
            TWD_MEM[key] = (time.time(), bars)
            return bars
        except (OSError, ValueError):
            pass
    urls, ref = twd_urls(ex, code, y, m)
    hdr = {"User-Agent": "Mozilla/5.0 hodl-radar/1.0", "Referer": ref, "Accept": "application/json"}
    err = None
    with TWD_LOCK[ex]:
        hit = TWD_MEM.get(key)   # 排隊時別的分頁可能已經拿到了
        if hit and (past or time.time() - hit[0] < 600):
            return hit[1]
        for url in urls:
            wait = TWD_LAST[ex] + TWD_GAP[ex] - time.time()
            if wait > 0:
                time.sleep(wait)
            try:
                body, code_ = mis_fetch(url, hdr, 15)
            except urllib.error.HTTPError as e:
                body, code_ = b"", e.code
            except Exception as e:
                err = str(e)
                continue
            finally:
                TWD_LAST[ex] = time.time()
            if code_ != 200:
                err = f"{'證交所' if ex == 'tse' else '櫃買中心'}回 {code_}"
                continue
            try:
                j = json.loads(body.decode("utf-8-sig", "replace"))
            except ValueError:
                err = "回傳的不是資料（可能被暫時擋住，等一下再試）"
                continue
            bars = twd_parse(j, ex)
            TWD_MEM[key] = (time.time(), bars)
            if past and bars:
                try:
                    os.makedirs(TWD_DIR, exist_ok=True)
                    with open(fn, "w", encoding="utf-8") as f:
                        json.dump(bars, f)
                except OSError:
                    pass
            return bars
    if hit:
        return hit[1]   # 連不上就先給舊的
    raise RuntimeError(err or "連不上")

# CoinGecko 免金鑰版：每分鐘大約 5 次（大家共用），所以這裡每次間隔 12.5 秒、同樣的查詢 10 分鐘內直接給上次的結果
CG = "https://api.coingecko.com/api/v3/"
CG_OK = ("coins/markets?", "global")
CG_LOCK = threading.Lock()
CG_LAST = [0.0]
CG_CACHE = {}


def tw_say(msg):
    # 台股連線狀況印在 start.bat 的黑色視窗裡（同樣的訊息只印一次）
    if msg not in TW_SAID:
        TW_SAID.add(msg)
        print("[台股] " + msg, flush=True)


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/rss?"):
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            url = (q.get("u") or [""])[0]
            host = urllib.parse.urlsplit(url).hostname or ""
            if url.startswith("https://") and host in FEED_HOSTS:
                return self.proxy(url, "application/xml; charset=utf-8")
            self.send_error(403)
            return
        if self.path.startswith("/ann?"):
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            url = ANN.get((q.get("x") or [""])[0])
            if not url:
                self.send_error(400)
                return
            return self.proxy(url)
        if self.path.startswith("/twse/mis?"):
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            ex = (q.get("ex_ch") or [""])[0]
            if not ex or len(ex) > 2400 or any(c not in "abcdefghijklmnopqrstuvwxyz0123456789_.|" for c in ex.lower()):
                self.send_error(400)
                return
            return self.mis(ex)
        if self.path.startswith("/twse/day?"):
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            ex, code, ym = (q.get("ex") or [""])[0], (q.get("code") or [""])[0].upper(), (q.get("ym") or [""])[0]
            if ex not in ("tse", "otc") or not re.fullmatch(r"[0-9]{4}[0-9A-Z]{0,2}", code) or not re.fullmatch(r"(20[0-9]{2})(0[1-9]|1[0-2])", ym):
                self.send_error(400)
                return
            try:
                body, st = json.dumps({"bars": twd_get(ex, code, ym)}).encode("utf-8"), 200
            except Exception as e:
                body, st = json.dumps({"error": str(e)}, ensure_ascii=False).encode("utf-8"), 502
                tw_say(f"日 K 抓不到（{code} {ym}）：{e}")
            self.send_response(st)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path.startswith("/cg/"):
            q = self.path[4:]
            if not q.startswith(CG_OK) or len(q) > 300 or any(c not in "abcdefghijklmnopqrstuvwxyz0123456789_=&?.,-/" for c in q.lower()):
                self.send_error(400)
                return
            return self.cg(q)
        for prefix, target in ROUTES.items():
            if self.path.startswith(prefix):
                return self.proxy(target + self.path[len(prefix):])
        return super().do_GET()

    def do_POST(self):
        # Hyperliquid 只收 POST（美股代幣、熱圖）
        if self.path == "/hl/info":
            n = int(self.headers.get("Content-Length") or 0)
            if n > 4096:
                self.send_error(413)
                return
            return self.proxy("https://api.hyperliquid.xyz/info", data=self.rfile.read(n))
        self.send_error(404)

    def mis(self, ex):
        with MIS_LOCK:
            wait = MIS_LAST[0] + 1.8 - time.time()
            if wait > 0:
                time.sleep(wait)
            hdr = {"User-Agent": "Mozilla/5.0 hodl-radar/1.0", "Referer": "https://mis.twse.com.tw/stock/index.jsp"}
            if not MIS_WARM[0]:   # 先開一次首頁拿 cookie（失敗也繼續查報價）
                MIS_WARM[0] = True
                try:
                    mis_fetch(MIS_HOME, hdr, 10)
                except Exception as e:
                    tw_say(f"首頁連不到：{e}")
                time.sleep(1.8)
            try:
                body, code = mis_fetch(MIS + urllib.parse.quote(ex, safe="|_."), hdr, 15)
                tw_say(("證交所連線成功" + ("（系統 curl）" if MIS_CURL[0] else "")) if code == 200 else f"證交所回 {code}")
            except urllib.error.HTTPError as e:
                body, code = e.read(), e.code
                tw_say(f"證交所回 {code}")
            except Exception as e:
                body, code = json.dumps({"error": str(e)}, ensure_ascii=False).encode("utf-8"), 502
                tw_say(f"連線失敗：{e}")
            MIS_LAST[0] = time.time()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def cg(self, q):
        hit = CG_CACHE.get(q)
        if not (hit and time.time() - hit[0] < 600):
            with CG_LOCK:
                hit = CG_CACHE.get(q)   # 排隊時別的分頁可能已經拿到了
                if not (hit and time.time() - hit[0] < 600):
                    wait = CG_LAST[0] + 12.5 - time.time()
                    if wait > 0:
                        time.sleep(wait)
                    try:
                        req = urllib.request.Request(CG + q, headers={"User-Agent": "Mozilla/5.0 hodl-radar/1.0", "Accept": "application/json"})
                        with urllib.request.urlopen(req, timeout=20) as r:
                            body, code = r.read(), r.status
                    except urllib.error.HTTPError as e:
                        body, code = e.read(), e.code
                    except Exception as e:
                        body, code = json.dumps({"error": str(e)}, ensure_ascii=False).encode("utf-8"), 502
                    CG_LAST[0] = time.time()
                    if code == 200:
                        hit = CG_CACHE[q] = (time.time(), body)
                    elif hit:   # 被擋就先給舊的
                        print(f"[市值] CoinGecko 回 {code}，先用舊資料", flush=True)
                    else:
                        print(f"[市值] CoinGecko 回 {code}", flush=True)
                        hit = None
                        self.send_response(code)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
        body = hit[1]
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def proxy(self, url, ctype="application/json", data=None):
        retry = None
        try:
            hdr = {"User-Agent": "Mozilla/5.0 hodl-radar/1.0"}
            if data is not None:
                hdr["Content-Type"] = "application/json"
            req = urllib.request.Request(url, data=data, headers=hdr)
            with urllib.request.urlopen(req, timeout=15) as r:
                body, code = r.read(), r.status
        except urllib.error.HTTPError as e:
            body, code = e.read(), e.code
            retry = e.headers.get("Retry-After")
        except Exception as e:  # 網路斷掉之類
            body, code = str(e).encode(), 502
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if retry:
            self.send_header("Retry-After", retry)
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        # 網頁檔不要讓瀏覽器快取，換新版時才不會拿到舊的 app.js
        if not self.path.startswith(("/fapi/", "/futures/", "/okx/", "/bybit/", "/fng/", "/rss", "/hl/", "/twse/", "/cg/", "/ann")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        pass  # 不要洗版


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    with Server(("0.0.0.0", PORT), Handler) as s:
        print(f"數據雷達已啟動：http://localhost:{PORT}")
        print("手機跟電腦連同一個 Wi-Fi 的話，手機打開 http://電腦的IP:" + str(PORT))
        print("要關掉就按 Ctrl+C")
        try:
            s.serve_forever()
        except KeyboardInterrupt:
            print("已關閉")
