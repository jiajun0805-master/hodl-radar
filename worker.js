// HODL 24/7 數據雷達：Cloudflare 轉接（免費方案就夠用，每天 10 萬次請求）
//
// 為什麼要它：手機／平板打開 GitHub 上的網站時沒有電腦的 server.py，
// 而新聞（RSS）、上幣公告、證交所／櫃買中心的台股資料都不讓網頁直接抓，所以由這裡代抓再交給網頁。
// 交易所（幣安、OKX、Bybit）網頁會先自己直連，直連被擋才走這裡。
//
// 怎麼部署：Cloudflare 後台 → Workers & Pages → 建立 → Worker（Hello World）→ 編輯程式碼 →
// 全部換成這個檔案的內容 → 部署 → 複製網址（https://hodl-proxy.你的帳號.workers.dev）貼到 config.js。
//
// 跟 server.py 一樣：只轉接下面列出的網址（不是什麼都能抓的開放轉接），憑證照常檢查，User-Agent 照實寫。

// 允許哪些網站用這個轉接：你的 GitHub Pages（*.github.io）和電腦本機。之後換成自己的網域就加在 EXTRA_ORIGINS。
const EXTRA_ORIGINS = [];
const okOrigin = o => !!o && (/^https:\/\/[a-z0-9-]+\.github\.io$/i.test(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o) || EXTRA_ORIGINS.includes(o));

const UA = 'Mozilla/5.0 hodl-radar/1.0';
const ROUTES = {
  '/fapi/': 'https://fapi.binance.com/fapi/',
  '/futures/data/': 'https://fapi.binance.com/futures/data/',
  '/okx/api/v5/': 'https://www.okx.com/api/v5/',
  '/bybit/v5/market/': 'https://api.bybit.com/v5/market/',
  '/fng/': 'https://api.alternative.me/fng/',
};
const FEED_HOSTS = new Set(['www.blocktempo.com', 'blocktempo.com', 'abmedia.io', 'blockcast.it', 'tw.stock.yahoo.com', 'cointelegraph.com', 'www.coindesk.com', 'www.theblock.co', 'decrypt.co']);
// 交易所的上幣／下架公告（各交易所文件裡公開、不用金鑰的官方 API；網址固定，網頁只能選代號）
const ANN = {
  bybit_new: 'https://api.bybit.com/v5/announcements/index?locale=zh-TW&type=new_crypto&limit=20',
  bybit_del: 'https://api.bybit.com/v5/announcements/index?locale=zh-TW&type=delistings&limit=20',
  bitget_new: 'https://api.bitget.com/api/v2/public/annoucements?language=zh_CN&annType=coin_listings',
  bitget_del: 'https://api.bitget.com/api/v2/public/annoucements?language=zh_CN&annType=symbol_delisting',
  kucoin_new: 'https://api.kucoin.com/api/v3/announcements?annType=new-listings&lang=zh_HK&pageSize=20',
  kucoin_del: 'https://api.kucoin.com/api/v3/announcements?annType=delistings&lang=zh_HK&pageSize=20',
};

// 排隊：同一個來源的請求一個接一個送，中間至少隔 gap 毫秒（證交所抓太快會鎖 IP）
const QUEUE = {}, LAST = {};
const sleep = ms => new Promise(r => setTimeout(r, ms));
function queued(key, gap, job) {
  const run = (QUEUE[key] || Promise.resolve()).catch(() => { }).then(async () => {
    const w = (LAST[key] || 0) + gap - Date.now();
    if (w > 0) await sleep(w);
    try { return await job(); } finally { LAST[key] = Date.now(); }
  });
  QUEUE[key] = run;
  return run;
}

function cors(req, h = new Headers()) {
  const o = req.headers.get('Origin');
  if (okOrigin(o)) {
    h.set('Access-Control-Allow-Origin', o);
    h.set('Vary', 'Origin');
    h.set('Access-Control-Expose-Headers', 'Retry-After');
  }
  h.set('Cache-Control', 'no-store');
  return h;
}
const json = (req, obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: cors(req, new Headers({ 'Content-Type': 'application/json; charset=utf-8' })) });

async function pass(req, url, ctype = 'application/json', init = {}) {
  let r;
  try { r = await fetch(url, { ...init, headers: { 'User-Agent': UA, ...(init.headers || {}) } }); }
  catch (e) { return new Response(String(e.message || e), { status: 502, headers: cors(req) }); }
  const h = cors(req, new Headers({ 'Content-Type': r.headers.get('Content-Type') || ctype }));
  const ra = r.headers.get('Retry-After'); if (ra) h.set('Retry-After', ra);
  return new Response(r.body, { status: r.status, headers: h });
}

// ---------- 證交所即時報價（每 5 秒最多 3 次，所以每次間隔 1.8 秒；先開一次首頁拿 cookie）----------
const MIS = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp?json=1&delay=0&ex_ch=';
const MIS_HOME = 'https://mis.twse.com.tw/stock/index.jsp';
let misCookie = null;
async function mis(req, ex) {
  return queued('mis', 1800, async () => {
    const hdr = { 'User-Agent': UA, Referer: MIS_HOME };
    if (misCookie == null) {
      misCookie = '';
      try {
        const h = await fetch(MIS_HOME, { headers: hdr });
        const sc = typeof h.headers.getSetCookie === 'function' ? h.headers.getSetCookie() : [h.headers.get('Set-Cookie')].filter(Boolean);
        misCookie = sc.map(c => c.split(';')[0]).join('; ');
        await h.arrayBuffer();
      } catch { }
      await sleep(1800);
    }
    try {
      const r = await fetch(MIS + encodeURIComponent(ex).replace(/%7C/gi, '|'), { headers: { ...hdr, ...(misCookie ? { Cookie: misCookie } : {}) } });
      return new Response(await r.arrayBuffer(), { status: r.status, headers: cors(req, new Headers({ 'Content-Type': 'application/json; charset=utf-8' })) });
    } catch (e) { return json(req, { error: String(e.message || e) }, 502); }
  });
}

// ---------- 台股日 K（證交所／櫃買中心官方盤後資料，一次一個月）----------
// 兩邊都會擋抓太快的人：證交所每次隔 2.2 秒、櫃買 1.2 秒。過去的月份不會再變，這個月 10 分鐘內給上次的結果。
const TWD_GAP = { tse: 2200, otc: 1200 }, TWD_MEM = new Map();
const twNum = x => { const v = parseFloat(String(x ?? '').replace(/,/g, '').trim()); return v > 0 ? v : null; };
const nonEmpty = a => Array.isArray(a) && a.length ? a : null;
function twdParse(j, ex) {
  // 欄位用名稱找（交易所改欄位順序也不怕），找不到再用預設順序
  const t = Array.isArray(j.tables) ? (j.tables[0] || {}) : {};
  const rows = nonEmpty(j.data) || nonEmpty(j.aaData) || nonEmpty(t.data) || [];
  const fields = (nonEmpty(j.fields) || nonEmpty(t.fields) || []).map(f => String(f).replace(/[ \u3000]/g, ''));
  const col = (keys, d) => { const i = fields.findIndex(f => keys.some(k => f.includes(k))); return i >= 0 ? i : d; };
  const iD = col(['日期'], 0), iO = col(['開盤'], 3), iH = col(['最高'], 4), iL = col(['最低'], 5), iC = col(['收盤'], 6);
  const iV = col(['成交股數', '成交張數', '成交仟股'], 1), iA = col(['成交金額', '成交仟元'], 2);
  const vDiv = (fields.length && fields[iV]?.includes('股數')) || (!fields.length && ex === 'tse') ? 1000 : 1;   // 統一成「張」
  const aMul = (fields.length && fields[iA]?.includes('仟元')) || (!fields.length && ex === 'otc') ? 1000 : 1;   // 統一成「元」
  const out = [];
  for (const r of rows) {
    try {
      const p = String(r[iD]).trim().replace(/[＊*]/g, '').split('/').map(x => parseInt(x, 10));
      if (p.length !== 3 || p.some(x => !isFinite(x))) continue;
      let [y, m, d] = p; if (y < 1911) y += 1911;
      let o = twNum(r[iO]), h = twNum(r[iH]), l = twNum(r[iL]); const c = twNum(r[iC]);
      if (!c) continue;   // 那天沒成交
      o = o || c; h = h || c; l = l || c;
      out.push([`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, o, Math.max(h, o, c), Math.min(l, o, c), c,
        Math.round((twNum(r[iV]) || 0) / vDiv * 1000) / 1000, Math.round((twNum(r[iA]) || 0) * aMul)]);
    } catch { }
  }
  return out.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
}
function twdUrls(ex, code, y, m) {
  const mm = String(m).padStart(2, '0');
  if (ex === 'tse') {
    const q = `date=${y}${mm}01&stockNo=${code}&response=json`;
    return [['https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?' + q, 'https://www.twse.com.tw/exchangeReport/STOCK_DAY?' + q], 'https://www.twse.com.tw/zh/trading/historical/stock-day.html'];
  }
  return [[`https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock?code=${code}&date=${y}/${mm}/01&response=json`,
    `https://www.tpex.org.tw/web/stock/aftertrading/daily_trading_info/st43_result.php?l=zh-tw&d=${y - 1911}/${mm}&stkno=${code}`], 'https://www.tpex.org.tw/zh-tw/mainboard/trading/info/stock-pricing.html'];
}
async function twdGet(ex, code, ym) {
  const y = +ym.slice(0, 4), m = +ym.slice(4), now = new Date(Date.now() + 8 * 3600e3);
  const past = y < now.getUTCFullYear() || (y === now.getUTCFullYear() && m < now.getUTCMonth() + 1);
  const key = `${ex}_${code}_${ym}`, fresh = h => h && (past || Date.now() - h[0] < 600e3);
  let hit = TWD_MEM.get(key);
  if (fresh(hit)) return hit[1];
  const [urls, ref] = twdUrls(ex, code, y, m), who = ex === 'tse' ? '證交所' : '櫃買中心';
  return queued('twd_' + ex, TWD_GAP[ex], async () => {
    hit = TWD_MEM.get(key);   // 排隊時可能已經有人拿到了
    if (fresh(hit)) return hit[1];
    let err = null;
    for (let i = 0; i < urls.length; i++) {
      if (i) await sleep(TWD_GAP[ex]);
      let r, txt;
      try { r = await fetch(urls[i], { headers: { 'User-Agent': UA, Referer: ref, Accept: 'application/json' } }); txt = await r.text(); }
      catch (e) { err = String(e.message || e); continue; }
      if (r.status !== 200) { err = `${who}回 ${r.status}`; continue; }
      let j; try { j = JSON.parse(txt.replace(/^\uFEFF/, '')); } catch { err = '回傳的不是資料（可能被暫時擋住，等一下再試）'; continue; }
      const bars = twdParse(j, ex);
      if (TWD_MEM.size > 500) TWD_MEM.clear();
      TWD_MEM.set(key, [Date.now(), bars]);
      return bars;
    }
    if (hit) return hit[1];   // 連不上就先給舊的
    throw new Error(err || '連不上');
  });
}

async function handle(req) {
  const u = new URL(req.url), p = u.pathname, q = u.searchParams;
  if (req.method === 'OPTIONS') {
    const h = cors(req); h.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS'); h.set('Access-Control-Allow-Headers', 'Content-Type'); h.set('Access-Control-Max-Age', '86400');
    return new Response(null, { status: 204, headers: h });
  }
  if (p === '/' || p === '/hodl') return json(req, { ok: true, name: 'hodl-radar proxy', v: 1 });
  if (req.method === 'POST') {
    // Hyperliquid 只收 POST（美股代幣、熱圖）
    if (p !== '/hl/info') return new Response('not found', { status: 404, headers: cors(req) });
    const body = await req.text();
    if (body.length > 4096) return new Response('too large', { status: 413, headers: cors(req) });
    return pass(req, 'https://api.hyperliquid.xyz/info', 'application/json', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
  }
  if (req.method !== 'GET') return new Response('method not allowed', { status: 405, headers: cors(req) });
  if (p === '/rss') {
    const url = q.get('u') || '';
    let host = ''; try { host = new URL(url).hostname; } catch { }
    if (url.startsWith('https://') && FEED_HOSTS.has(host)) return pass(req, url, 'application/xml; charset=utf-8');
    return new Response('forbidden', { status: 403, headers: cors(req) });
  }
  if (p === '/ann') {
    const url = ANN[q.get('x') || ''];
    return url ? pass(req, url) : new Response('bad request', { status: 400, headers: cors(req) });
  }
  if (p === '/twse/mis') {
    const ex = q.get('ex_ch') || '';
    if (!ex || ex.length > 2400 || /[^a-z0-9_.|]/.test(ex.toLowerCase())) return new Response('bad request', { status: 400, headers: cors(req) });
    return mis(req, ex);
  }
  if (p === '/twse/day') {
    const ex = q.get('ex') || '', code = (q.get('code') || '').toUpperCase(), ym = q.get('ym') || '';
    if (!['tse', 'otc'].includes(ex) || !/^[0-9]{4}[0-9A-Z]{0,2}$/.test(code) || !/^20[0-9]{2}(0[1-9]|1[0-2])$/.test(ym)) return new Response('bad request', { status: 400, headers: cors(req) });
    try { return json(req, { bars: await twdGet(ex, code, ym) }); }
    catch (e) { return json(req, { error: String(e.message || e) }, 502); }
  }
  for (const [pre, target] of Object.entries(ROUTES)) if (p.startsWith(pre)) return pass(req, target + p.slice(pre.length) + u.search);
  return new Response('not found', { status: 404, headers: cors(req) });
}

export default { fetch: handle };
