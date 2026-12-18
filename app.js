/* HODL 24/7 數據雷達
 * 資料：幣安或 OKX 的 USDT 永續公開 API（不用 API key），右上角可以切換
 * 流程：掃描 → 每檔算指標 → 多因子評分 → 推薦榜 / 異常警報 / OI 排名
 */
'use strict';
{
// ---------- 設定（可以自己改） ----------
const CFG = {
  universe: 200,          // 監控成交額前幾名的合約
  scanMs: 5 * 60e3,       // 名單、多空比、1H K 刷新（5 分鐘）；價格和 5 分 K 是即時推送
  fastMs: 10e3,           // 5 分鐘急漲急跌檢查（10 秒）
  liveMs: 5e3,            // 評分、推薦、警報重算（5 秒）
  conc: 10,               // 同時發幾個請求
  ratioN: 15,             // 多空最強/最弱各幾檔去抓多空比
  recPool: 60,            // 推薦榜只從成交額前幾名挑（警報還是掃全部）
  confirmMin: 90,         // 候選後幾分鐘內要確認，不然丟掉
  expireH: 6,             // 確認後多久沒再觸發就歸檔
  keepDays: 7,            // 歷史紀錄保留天數
};
// 各時區的門檻：n = 幾根 5 分 K，p = 價格算「有動」的 %，oi = 持倉算「有動」的 %
const TF = {
  '15m': { n: 3,  p: 0.4, oi: 0.6, label: '15 分' },
  '1h':  { n: 12, p: 1.0, oi: 1.5, label: '1 小時' },
  '4h':  { n: 48, p: 2.0, oi: 3.0, label: '4 小時' },
};

// ---------- 小工具 ----------
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { } },
};
// 資料來源：幣安 / OKX（網址加 ?src=okx 也可以），警報和事件紀錄各自分開存
const OKX = (location.search.match(/[?&]src=(binance|okx)/)?.[1] || LS.get('hh_src', 'binance')) === 'okx';
const SRC = OKX ? { id: 'okx', name: 'OKX' } : { id: 'binance', name: '幣安' };
const KEY = k => OKX ? k + '_okx' : k;
const sum = a => a.reduce((x, y) => x + y, 0);
const mean = a => a.length ? sum(a) / a.length : 0;
const median = a => { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y), h = b.length >> 1; return b.length % 2 ? b[h] : (b[h - 1] + b[h]) / 2; };
const pct = (a, b) => a ? (b / a - 1) * 100 : 0;
const sg = (x, d = 2) => (x > 0 ? '+' : '') + (+x).toFixed(d);
const cls = x => x > 0 ? 'up' : x < 0 ? 'dn' : 'mu';
const fmtP = p => {
  if (p == null || !isFinite(p)) return '—';
  const a = Math.abs(p);
  const t = a >= 1000 ? p.toLocaleString('en-US', { maximumFractionDigits: 1 }) : a >= 100 ? p.toFixed(2) : a >= 1 ? p.toFixed(4) : (+p.toPrecision(4)).toString();
  return '$' + t;
};
const fmtU = v => { const a = Math.abs(v); return '$' + (a >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : a >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : v.toFixed(0)); };
const nm = s => s.replace(/USDT$/, '');
const hm = t => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
const hms = t => { const d = new Date(t); return hm(t) + ':' + String(d.getSeconds()).padStart(2, '0'); };
const mdhm = t => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${hm(t)}`; };
const ago = t => { const m = Math.round((Date.now() - t) / 60e3); return m < 1 ? '剛剛' : m < 60 ? m + ' 分前' : Math.floor(m / 60) + ' 小時前'; };
const today = (off = 0) => { const d = new Date(Date.now() - off * 864e5); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };

function RSI(c, n = 14) {
  if (c.length <= n) return 50;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= n; l /= n;
  for (let i = n + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
function EMA(c, n) { const k = 2 / (n + 1); let e = c[0]; for (let i = 1; i < c.length; i++) e = c[i] * k + e * (1 - k); return e; }

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = null; } }
  }));
  return out;
}

// ---------- 狀態 ----------
const S = {
  okSet: null, uni: [], tick: {}, m: {}, sc: {}, rt: {}, live: {}, o24: {}, ring: {}, wsAt: 0, info: {}, fund: {},
  ev: LS.get(KEY('hh_ev'), {}), news: [], newsErr: '', stf: '1h',
  breadth: null, fng: null, alt: null, mrsi: null,
  lastScan: 0, nextScan: 0, scanning: false,
  tf: { long: '1h', short: '1h' }, mtf: '1h', tab: 'oi', view: 'dash',
  favs: LS.get('hh_favs', []), extra: [], ensAt: {},
};
let alerts = LS.get(KEY('hh_alerts'), {});
let hist = LS.get(KEY('hh_hist'), []);
const saveAlerts = () => { LS.set(KEY('hh_alerts'), alerts); LS.set(KEY('hh_hist'), hist); };

// ---------- 轉接（電腦用 server.py、手機平板用 Cloudflare）----------
// 用 start.bat 開（http://localhost 或區網 IP）：PX = ''，全部走本機的 server.py。
// 放在 GitHub Pages 這種靜態網站：交易所先直連；被瀏覽器擋（CORS）才改走 Cloudflare 轉接。
// 新聞、上幣公告、台股一定要轉接（那些網站不讓網頁直接抓）。轉接網址寫在 config.js（全部裝置共用），也可以在 ⚙ 裡單獨設定這台裝置。
const LOCAL = location.protocol === 'http:' && /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]$|[^.]+$|.+\.local$)/.test(location.hostname);
const pxClean = u => String(u || '').trim().replace(/\/+$/, '');
const PXSET = pxClean(LS.get('hh_px', '')), PXCFG = pxClean(window.HODL_PROXY);
const PX = LOCAL ? '' : (/^https:\/\/[^/\s]+/.test(PXSET) ? PXSET : /^https:\/\/[^/\s]+/.test(PXCFG) ? PXCFG : null);
const PXNEED = '要經過轉接才抓得到：電腦用 start.bat 開；手機／平板照 README「放上 GitHub」設定 Cloudflare 轉接（右上角 ⚙）。';
// 交易所：[直連網址們, 轉接路徑]；第一次成功的那條路之後就一直用
const XR = { B: [['https://fapi.binance.com'], ''], O: [['https://www.okx.com', 'https://openapi.okx.com'], '/okx'], Y: [['https://api.bybit.com', 'https://api.bytick.com'], '/bybit'] };
const XV = {}, XP = {};
const xcand = ex => { const [ds, pp] = XR[ex]; return PX === '' ? [pp, ...ds] : [...ds, ...(PX ? [PX + pp] : [])]; };
async function xfetch(ex, path, opt) {
  if (XV[ex] == null && XP[ex]) await XP[ex];
  if (XV[ex] != null) return fetch(XV[ex] + path, opt);
  let done; XP[ex] = new Promise(r => done = r);
  try {
    let err;
    for (const b of xcand(ex)) { try { const r = await fetch(b + path, opt); XV[ex] = b; return r; } catch (e) { err = e; } }   // 被 CORS 擋會丟錯，換下一條
    throw err || new Error('連不到');
  } finally { done(); XP[ex] = null; }
}
const xvia = ex => XV[ex] == null ? '—' : XV[ex] === XR[ex][1] && PX === '' ? '本機轉接' : PX && XV[ex].startsWith(PX) ? 'Cloudflare 轉接' : '直連';
// 其他公開資料：先直連，被擋才轉接
async function pfetch(direct, pxPath, opt) {
  if (PX === '') return fetch(pxPath, opt);
  try { return await fetch(direct, opt); }
  catch (e) { if (PX) return fetch(PX + pxPath, opt); throw e; }
}

// ---------- 資料來源 ----------
const FNG = 'https://api.alternative.me/fng/?limit=31';
const fngGet = n => pfetch(FNG.replace(/limit=\d+/, 'limit=' + n), '/fng/?limit=' + n);
let DEMO = /[?&]demo/.test(location.search);
const MOCKREST = /[?&]mockrest/.test(location.search);   // 測試用：REST 用假資料、即時連線照常

// 幣安回 429（太多）或 418（暫時封鎖）時，整個停手一段時間，不要越打越久
async function get(path) {
  if (DEMO || MOCKREST) return Mock.get(path);
  if (Date.now() < (S.banUntil || 0)) throw new Error(`${S.banCode} 等待中`);
  const r = await xfetch('B', path);
  if (r.status === 429 || r.status === 418) {
    S.banCode = r.status;
    S.banUntil = Date.now() + (+r.headers.get('Retry-After') || (r.status === 418 ? 300 : 60)) * 1000;
  }
  if (!r.ok) throw new Error(r.status + ' ' + path.split('?')[0]);
  return r.json();
}

// OKX：回傳 { code: '0', data: [...] }；每個端點有自己的頻率上限，這裡排隊送，被擋（429）就等一下重試
const OLIM = [[/\/market\/candles/, 15], [/\/market\/history-candles/, 8], [/taker-volume/, 2], [/open-interest-history/, 4], [/long-short/, 2], [/./, 8]];   // 每秒幾次
const OQ = {};
async function oget(path, tries = 3, prio = false) {   // prio：正在看的幣，插隊不排（頻率上限有留空間）
  const [re, per] = OLIM.find(([re]) => re.test(path)), now = Date.now();
  const t = prio ? now : Math.max(now, (OQ[re.source] || 0) + 1000 / per); if (!prio) OQ[re.source] = t;
  if (t > now) await new Promise(r => setTimeout(r, t - now));
  const r = await xfetch('O', path);
  if (r.status === 429 && tries > 1) { await new Promise(r => setTimeout(r, 1500)); return oget(path, tries - 1); }
  if (!r.ok) throw new Error(r.status + ' ' + path);
  const j = await r.json();
  if (j.code === '50011' && tries > 1) { await new Promise(r => setTimeout(r, 1500)); return oget(path, tries - 1); }
  if (j.code !== '0') throw new Error(`OKX ${j.code} ${j.msg} ${path}`);
  return j.data;
}

async function pickBase() {
  if (DEMO) return banner('示範模式：數字都是假的，只用來看畫面。');
  if (MOCKREST) return;
  try {
    if (OKX) { const r = await xfetch('O', '/api/v5/public/time'); if (r.ok && (await r.json()).code === '0') return; }
    else { const r = await xfetch('B', '/fapi/v1/ping'); if (r.ok) return; }
  } catch { }
  DEMO = true; A = XB;
  const how = LOCAL ? '請照 README 用 start.bat 開啟' : PX ? '轉接（⚙）也連不上，確認 Cloudflare 那邊有部署成功' : '這台裝置的瀏覽器被交易所擋住了，請照 README 設定 Cloudflare 轉接（右上角 ⚙）';
  banner(`連不到${OKX ? ' OKX' : '幣安'} API，現在顯示的是示範資料（數字是假的）。${how}${OKX ? '，或右上角切回幣安' : ''}。`);
}

// ⚙ 連線設定：看現在每個來源走哪條路、設定這台裝置的 Cloudflare 轉接網址
function openPx() {
  const mode = DEMO ? '示範模式（假資料）' : LOCAL ? '電腦本機（start.bat／server.py）' : PX ? 'Cloudflare 轉接＋直連' : '只有直連（沒設轉接）';
  const row = (n, v) => `<tr><td>${n}</td><td><b>${esc(v)}</b></td></tr>`;
  openModal(`<div class="pxm"><h3>連線設定</h3>
    <p>現在的方式：<b class="gd">${esc(mode)}</b></p>
    <table class="pxt">${row('幣安', xvia('B'))}${row('OKX', xvia('O'))}${row('Bybit', xvia('Y'))}${row('新聞／公告／台股', PX == null ? '沒有轉接，抓不到' : PX === '' ? '本機轉接' : 'Cloudflare 轉接')}</table>
    ${LOCAL ? '<p class="mu">用 start.bat 開的時候全部走這台電腦的 server.py，不用設定。</p>' : `
    <label class="pxl">Cloudflare 轉接網址（只存在這台裝置）<input id="pxin" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://hodl-proxy.你的帳號.workers.dev" value="${esc(PXSET)}"></label>
    <p class="mu">config.js 裡的網址（全部裝置共用）：${PXCFG ? `<code>${esc(PXCFG)}</code>` : '沒填'}。這裡有填就優先用這裡的；iPhone 加到主畫面後跟 Safari 是分開的，要各填一次，或直接填在 config.js。</p>
    <div class="pxb"><button class="chip" data-act="pxtest">測試</button><button class="chip gold" data-act="pxsave">儲存並重新載入</button>${PXSET ? '<button class="chip" data-act="pxclear">清除這台的設定</button>' : ''}</div>
    <div id="pxres"></div>`}
    <div class="pxb"><button class="chip" data-act="close">關閉</button></div></div>`);
}
async function pxTest() {
  const u = pxClean($('#pxin')?.value) || PXCFG, out = $('#pxres');
  if (!/^https:\/\/[^/\s]+$/.test(u)) { out.innerHTML = '<p class="dn">先貼上網址（https://….workers.dev）</p>'; return; }
  out.innerHTML = '<p class="mu">測試中…</p>';
  const T = [['轉接本身', '/hodl', j => j.ok], ['幣安', '/fapi/v1/ping', () => true], ['OKX', '/okx/api/v5/public/time', j => j.code === '0'], ['Bybit', '/bybit/v5/market/time', j => j.retCode === 0],
    ['新聞（區塊客）', '/rss?u=' + encodeURIComponent('https://www.blocktempo.com/feed/'), null], ['台股（證交所）', '/twse/mis?ex_ch=tse_t00.tw', j => Array.isArray(j.msgArray)]];
  const res = await Promise.all(T.map(async ([n, path, chk]) => {
    try {
      const r = await fetch(u + path, { cache: 'no-store' });
      if (!r.ok) return [n, false, 'HTTP ' + r.status];
      if (!chk) return [n, (await r.text()).includes('<item'), ''];
      return [n, !!chk(await r.json()), ''];
    } catch (e) { return [n, false, e.message || '連不到']; }
  }));
  out.innerHTML = '<table class="pxt">' + res.map(([n, ok, w]) => `<tr><td>${esc(n)}</td><td class="${ok ? 'up' : 'dn'}">${ok ? '✓ 可以' : '✗ ' + esc(w || '不行')}</td></tr>`).join('') + '</table>' +
    (res[0][1] ? '<p class="mu">OK 的話按「儲存並重新載入」。交易所那幾行打叉沒關係：手機會先直連，直連不行才用轉接。</p>' : '<p class="dn">轉接本身沒回應：確認網址對、Cloudflare 那邊有按「部署」。</p>');
}

function banner(t) { const b = $('#banner'); b.textContent = t; b.hidden = false; }
function status(t, kind = '') { $('#stt').textContent = t; $('#dot').className = 'dot ' + kind; }

// ---------- 每檔指標 ----------
// OI 時間序列 [[時間, 持倉幣數]]：取時間 t 當下（或之前最近）的值
function oiAt(ser, t) { for (let i = ser.length - 1; i >= 0; i--) if (ser[i][0] <= t) return ser[i][1]; return ser[0][1]; }
function metrics(sym, k5, k1, ser, f) {
  const c5 = k5.map(k => +k[4]), v5 = k5.map(k => +k[5]), b5 = k5.map(k => +k[9]);
  const c1 = k1.map(k => +k[4]), v1 = k1.map(k => +k[5]);
  const L = c5.length - 1, price = c5[L], now = Date.now();
  const oiN = ser && ser.length ? ser[ser.length - 1][1] : 0, oiu = oiN * price;
  const base = (median(v1.slice(-49, -1)) / 12) || mean(v5) || 1;   // 平常每根 5 分 K 的量
  const w = {};
  for (const [k, t] of Object.entries(TF)) {
    const n = Math.min(t.n, L);
    const vs = sum(v5.slice(-n)), bs = sum(b5.slice(-n));
    w[k] = {
      p: pct(c5[L - n], price),
      oi: oiN && ser.length > 1 ? pct(oiAt(ser, now - t.n * 3e5), oiN) : 0,
      cvd: vs ? (2 * bs - vs) / vs : 0,          // -1 ~ +1，正 = 主動買多
      surge: (vs / n) / base,
    };
  }
  return {
    sym, price, w, f: f || 0, oiu,
    p5: pct(c5[L - 1], price), surge5: v5[L] / base,
    rsi: RSI(c1, 14), ema: EMA(c1, 20), ema50: EMA(c1, 50), ps: structure(k1),
    spark: c5.slice(-48),
  };
}

// 最近 24 根已收盤 1H：前 12 根 vs 後 12 根的高低點
function structure(k1) {
  const d = k1.slice(-25, -1); if (d.length < 24) return null;
  const h = d.map(k => +k[2]), l = d.map(k => +k[3]);
  return { H1: Math.max(...h.slice(0, 12)), H2: Math.max(...h.slice(12)), L1: Math.min(...l.slice(0, 12)), L2: Math.min(...l.slice(12)) };
}

// ---------- 評分（-10 ~ +10）----------
function label(s) {
  return s >= 7 ? '強烈偏多' : s >= 5 ? '偏多' : s >= 3 ? '略偏多' : s <= -7 ? '強烈偏空' : s <= -5 ? '偏空' : s <= -3 ? '略偏空' : '中性';
}
function score(m, tf, rt) {
  const t = TF[tf], x = m.w[tf], P = [];
  const up = x.p >= t.p, dn = x.p <= -t.p, oU = x.oi >= t.oi, oD = x.oi <= -t.oi;
  const mo =
    up && oU ? [2, '上漲中增倉', '價格上漲、合約部位增加，新多單在進場。'] :
    up && oD ? [1, '空單回補', '價格上漲但部位減少，比較像空單平倉推上去。'] :
    up ? [1, '動能未同步', '價格上漲，合約部位變動不大。'] :
    dn && oU ? [-2, '下跌中增倉', '價格下跌、部位增加，新空單在進場。'] :
    dn && oD ? [-1, '多單平倉', '價格下跌、部位減少，多單在出場。'] :
    dn ? [-1, '動能未同步', '價格下跌，合約部位變動不大。'] :
    oU ? [0, '盤整增倉', '價格沒動但部位增加，留意往哪邊突破。'] :
    [0, '盤整', '價格和部位都沒有明顯變化。'];
  P.push({ k: '市場動能', n: mo[0], tag: mo[1], txt: `${mo[2]}（價格 ${sg(x.p)}%、OI ${sg(x.oi)}%）` });

  const c = x.cvd;
  const cv = c >= .14 ? [2, '主動買盤強'] : c >= .06 ? [1, '偏買'] : c <= -.14 ? [-2, '主動賣盤強'] : c <= -.06 ? [-1, '偏賣'] : [0, '買賣均衡'];
  P.push({ k: '主動買賣', n: cv[0], tag: cv[1], txt: `這段時間主動買入佔成交 ${((c + 1) * 50).toFixed(1)}%（50% 是平衡）。` });

  const vs = x.surge;
  const vo = vs >= 2.5 && (up || dn) ? [up ? 1 : -1, '放量'] : vs >= 2.5 ? [0, '放量無方向'] : [0, vs < .6 ? '量縮' : '量能正常'];
  P.push({ k: '成交量', n: vo[0], tag: vo[1], txt: `成交量大約是平常的 ${vs.toFixed(1)} 倍。` });

  const f = m.f * 100;
  const fu = f >= .05 ? [-1, '極度偏多'] : f <= -.05 ? [1, '極度偏空'] : f >= .015 ? [0, '偏多'] : f <= -.015 ? [0, '偏空'] : [0, '中性'];
  P.push({ k: '資金費率', n: fu[0], tag: fu[1], txt: `${f.toFixed(4)}%${fu[0] < 0 ? '，做多的人付很多錢，追多擁擠。' : fu[0] > 0 ? '，做空的人付很多錢，有軋空燃料。' : '。'}` });

  if (rt) {
    const { top, glob } = rt;
    const st =
      top >= 1.2 && glob <= 1 ? [2, '大戶多・散戶空'] :
      top <= .85 && glob >= 1.2 ? [-2, '大戶空・散戶多'] :
      glob >= 2.5 ? [-1, '散戶極度偏多'] :
      top >= 1.1 ? [1, '大戶偏多'] :
      top <= .9 ? [-1, '大戶偏空'] : [0, '中性'];
    P.push({ k: '多空結構', n: st[0], tag: st[1], txt: `大戶持倉多空比 ${top.toFixed(2)}，全體帳戶多空比 ${glob.toFixed(2)}。` });
  }

  const r = m.rsi, ab = m.price > m.ema;
  const tr = r >= 78 ? [-1, '超買'] : r <= 22 ? [1, '超賣'] : ab && r >= 55 ? [1, '趨勢偏多'] : !ab && r <= 45 ? [-1, '趨勢偏空'] : [0, '中性'];
  P.push({ k: '1H 趨勢', n: tr[0], tag: tr[1], txt: `1H RSI ${r.toFixed(1)}，價格${ab ? '站上' : '跌破'} 1H EMA20。` });

  const btc = S.m.BTCUSDT;
  if (btc && m.sym !== 'BTCUSDT') {
    const d = m.w['4h'].p - btc.w['4h'].p;
    const rs = d >= 3 ? [1, '強於 BTC'] : d <= -3 ? [-1, '弱於 BTC'] : [0, '與 BTC 同步'];
    P.push({ k: '相對強弱', n: rs[0], tag: rs[1], txt: `4H 相較 BTC ${sg(d, 1)}%${rs[0] > 0 ? '，幣種本身有相對強勢。' : rs[0] < 0 ? '，比大盤弱。' : '。'}` });
  }
  if (m.ps) {
    const { H1, H2, L1, L2 } = m.ps;
    const st = H2 > H1 && L2 > L1 ? [1, 'HH / HL'] : H2 < H1 && L2 < L1 ? [-1, 'LH / LL'] : [0, '暫無明確結構'];
    P.push({ k: '價格結構', n: st[0], tag: st[1], txt: st[0] > 0 ? '最近 24 根 1H：高點、低點都墊高，上升結構。' : st[0] < 0 ? '最近 24 根 1H：高點、低點都降低，下降結構。' : '最近 24 根 1H 沒有明確的高低點結構。' });
  }
  const eu = m.ema > m.ema50;
  P.push({ k: '長期 EMA', n: 0, tag: eu ? '多頭排列' : '空頭排列', txt: `1H EMA20 在 EMA50 ${eu ? '之上' : '之下'}，僅供參考、不計分。` });

  const s = sum(P.map(p => p.n));
  return { s, parts: P, label: label(s), partial: !rt };
}

// ---------- 掃描 ----------
// 即時資料暫存：5 分 K（WebSocket 推送）、1H K（每 15 分刷新）、OI 序列、爆倉（WebSocket）
// tb = OKX 每根 5 分 K 的主動買量 { 開盤時間: [買, 總量, 來源] }（OKX 的 K 線沒有這欄，用成交推送自己加）
const D = { k5: {}, k1: {}, k1At: {}, oi: {}, liq: {}, tb: {}, tbFrom: {}, tbH: {}, oiH: {} };
const wsStale = () => !DEMO && Date.now() - (MS.lastK || 0) > 30e3;

// 24H 行情寫進狀態（stale = 即時連線斷了，用 REST 的價格蓋過去）
function applyTk(all, stale) {
  for (const t of all) {
    S.tick[t.s] = { last: t.last, chg24: t.chg, qv: t.qv, vol: t.vol };
    if (!S.live[t.s] || stale) S.live[t.s] = t.last;
    if (!S.o24[t.s] || stale) S.o24[t.s] = t.open || t.last / (1 + t.chg / 100);
  }
}

// 慢速循環（每 5 分鐘，或按「更新」）：名單、新幣補資料、1H K、多空比、市場指標
async function scan() {
  if (S.scanning) return;
  S.scanning = true; status('更新中…', 'busy');
  let ok = false;
  try {
    if (!S.okSet) S.okSet = await A.universe();
    const tk = await A.tickers();
    if (!S.fundInit || wsStale()) { await A.funding(); S.fundInit = true; }
    const all = tk.filter(t => S.okSet.has(t.s)), stale = DEMO || wsStale();
    applyTk(all, stale);
    S.uni = all.filter(t => (S.info[t.s]?.ut || 'COIN') === 'COIN').sort((a, b) => b.qv - a.qv).slice(0, CFG.universe).map(t => t.s);
    S.pool = new Set(S.uni.slice(0, CFG.recPool));
    for (const a of [...Object.keys(alerts), ...S.extra]) if (!S.uni.includes(a) && S.okSet.has(a)) S.uni.push(a);   // 有警報的、打開過圖的一定要追

    // 新進名單的幣（或即時連線斷掉時全部）用 REST 補 5 分 K（幣安順便補 OI 歷史；OKX 的 OI 歷史在背景慢慢補）
    const need = S.uni.filter(s => !D.k5[s] || stale);
    let done = 0;
    await pool(need, CFG.conc, async sym => {
      const [k5, oi] = await Promise.all([
        A.k(sym, '5m', 60),
        (D.oi[sym] && !DEMO) || !A.inlineOI ? null : A.oiHist(sym).catch(() => []),
      ]);
      D.k5[sym] = k5;
      if (oi) D.oi[sym] = oi;
      status(`${A.name} 載入中 ${++done}/${need.length}`, 'busy');
    });
    const k1need = S.uni.filter(s => !D.k1[s] || Date.now() - (D.k1At[s] || 0) > 15 * 60e3);
    await pool(k1need, CFG.conc, async sym => { D.k1[sym] = await A.k(sym, '1h', 50); D.k1At[sym] = Date.now(); });
    A.sync();

    compute(); breadth();
    scanTriggers(); evalAlerts();
    renderAll();
    ok = true;
  } catch (e) {
    console.error(e);
    scanFail(e);
  } finally {
    S.scanning = false;
    S.nextScan = Date.now() + (ok ? CFG.scanMs : Math.max(30e3, (S.banUntil || 0) - Date.now() + 2e3));   // 失敗的話 30 秒後再試
  }
  if (!ok) return;
  if (S.failMsg) { S.failMsg = ''; $('#banner').hidden = true; }
  // 下面這些比較慢，不擋即時更新
  if (A.bg) A.bg();
  ratios().catch(() => { });
  fng().then(renderCar);
  mktRsi().then(renderCar).catch(() => { });
  altSeason().then(renderCar).catch(() => { });
}
// 打開不在名單裡的幣：馬上補資料、加進即時追蹤（最多記 8 檔）
async function ensureSym(sym) {
  if (DEMO || S.m[sym] || !S.okSet || !S.okSet.has(sym) || S.ensuring === sym || Date.now() - (S.ensAt[sym] || 0) < 120e3) return;
  S.ensuring = sym; S.ensAt[sym] = Date.now();
  S.extra = [sym, ...S.extra.filter(x => x !== sym)].slice(0, 8);
  try {
    const [k5, k1, oi] = await Promise.all([A.k(sym, '5m', 60), A.k(sym, '1h', 50), A.oiHist(sym).catch(() => [])]);
    D.k5[sym] = k5; D.k1[sym] = k1; D.k1At[sym] = Date.now();
    if (!D.oi[sym] || D.oi[sym].length < 2) D.oi[sym] = oi;
    D.oiH[sym] = 1;
    if (!S.uni.includes(sym)) S.uni.push(sym);
    A.sync(); compute();
  } catch (e) { console.warn(e); }
  S.ensuring = '';
  if (S.view === 'chart' && C.sym === sym) renderMo();
}
// 更新失敗：狀態列寫原因，上方橫幅說明怎麼辦
function scanFail(e) {
  const m = String(e && e.message || e), now = Date.now(), ban = now < (S.banUntil || 0);
  status(ban ? `${A.name}限制請求，${hm(S.banUntil)} 再試` : `更新失敗：${m.slice(0, 40)}`, 'err');
  S.failMsg = ban
    ? `${A.name}暫時限制這台電腦的請求（${S.banCode}）。通常是短時間重新整理太多次、或同時開了好幾個分頁。${hm(S.banUntil)} 後會自動重試；也可以先切到${OKX ? '幣安' : ' OKX'}。`
    : `更新失敗：${m}。30 秒後自動重試；一直失敗的話把這行截圖給我。`;
  if (!DEMO) banner(S.failMsg);
}
// 最強/最弱 + 推薦池兩端 + 有警報的去抓多空比
async function ratios() {
  if (S.rtBusy) return;
  S.rtBusy = true;
  try {
    const pre = Object.values(S.m).map(m => [m.sym, S.sc[m.sym]['1h'].s]).sort((a, b) => b[1] - a[1]);
    const pp = pre.filter(x => S.pool.has(x[0]));
    const want = new Set([...pre.slice(0, CFG.ratioN), ...pre.slice(-CFG.ratioN), ...pp].map(x => x[0]).concat(Object.keys(alerts), S.extra, S.view === 'chart' ? [C.sym] : []));
    await pool([...want].filter(s => S.m[s]), CFG.conc, async sym => {
      const r = await A.ratio(sym);
      if (r) S.rt[sym] = { ...r, at: Date.now() };
    });
    for (const sym of Object.keys(S.rt)) if (Date.now() - S.rt[sym].at > 20 * 60e3) delete S.rt[sym];
  } finally { S.rtBusy = false; }
}

// 用暫存資料重算全部指標和評分（每 5 秒）
function compute() {
  const m = {};
  for (const sym of S.uni) {
    const k5 = D.k5[sym], k1 = D.k1[sym];
    if (!(k5 && k5.length > 2 && k1 && k1.length)) continue;
    if (A.fillTb) A.fillTb(sym, k5);
    m[sym] = metrics(sym, k5, k1, D.oi[sym], S.fund[sym]);
  }
  S.m = m; S.sc = {};
  for (const x of Object.values(m)) { S.sc[x.sym] = {}; for (const tf of Object.keys(TF)) S.sc[x.sym][tf] = score(x, tf, S.rt[x.sym]); }
  S.lastScan = Date.now();
}
// 24H 漲跌家數（用即時價格）
function breadth() {
  const b = { up: 0, flat: 0, down: 0, n: 0 };
  for (const s of S.okSet || []) { const p = S.live[s], o = S.o24[s]; if (!p || !o) continue; b.n++; b[p > o ? 'up' : p < o ? 'down' : 'flat']++; }
  if (b.n) S.breadth = b;
}
// OI：幣安每分鐘一檔一檔查；OKX 一次拿全部，每 15 秒
async function pollOI() {
  if (DEMO || !S.uni.length) return;
  await A.oiPoll();
}
// OI 序列接一筆新的：30 秒內的就蓋掉最後一筆，保留 5 小時
function oiPush(sym, t, v) {
  if (!v) return;
  const L = D.oi[sym] || (D.oi[sym] = []), cut = Date.now() - 5 * 3600e3;
  if (L.length && t <= L[L.length - 1][0]) return;
  if (L.length > 1 && t - L[L.length - 2][0] < 30e3) L[L.length - 1] = [t, v]; else L.push([t, v]);
  while (L.length > 2 && L[0][0] < cut) L.shift();
}
// 即時循環：重算 → 觸發警報 → 更新畫面
let liveN = 0;
function live() {
  if (S.scanning || !S.uni.length) return;
  A.watchdog();
  if (wsStale() && Date.now() - (S.restAt || 0) > 120e3) { S.restAt = Date.now(); restK5(); }
  if (A.tickPoll && !DEMO && Date.now() - (S.tkAt || 0) > A.tickPoll) {        // OKX：全部合約的價格每 5 秒拉一次
    S.tkAt = Date.now();
    A.tickers().then(tk => applyTk(tk.filter(t => S.okSet && S.okSet.has(t.s)), true)).catch(() => { });
  }
  compute();
  scanTriggers(); evalAlerts();
  renderTfs(); renderRec('long'); renderRec('short');
  if (S.view === 'dash') { if (S.tab === 'oi') { renderAlerts(); renderOiRank(); } else if (S.tab === 'list') renderList(); else if (S.tab === 'sector') renderSector(); }
  if (S.view === 'fav') renderFav();
  if (S.view === 'chart') renderMo();
  if (S.view === 'mkt') renderMkt();
  if (++liveN % 6 === 0) { breadth(); renderCar(); }
}
// 即時連線斷掉時的備案：每 2 分鐘用 REST 補 5 分 K
async function restK5() {
  await pool(S.uni, CFG.conc, async sym => { D.k5[sym] = await A.k(sym, '5m', 60); });
}

// ---------- 幣安即時連線（WebSocket）----------
// 2026/3 起合約的 K 線、價格、資金費率、爆倉要走 /market 路徑；舊路徑當備案
const WSB = ['wss://fstream.binance.com/market', 'wss://fstream.binance.com'];
const MS = { ws: null, base: 0, subs: new Set(), q: [], timer: null, id: 1, openAt: 0, got: false, lastMsg: 0 };
function msWant() {
  const w = new Set(['!miniTicker@arr', '!markPrice@arr@1s', '!forceOrder@arr']);
  for (const s of S.uni) w.add(s.toLowerCase() + '@kline_5m');
  return w;
}
function msSync() {
  if (!MS.ws || MS.ws.readyState !== 1) return;
  const want = msWant(), add = [...want].filter(x => !MS.subs.has(x)), del = [...MS.subs].filter(x => !want.has(x));
  for (let i = 0; i < add.length; i += 100) MS.q.push({ method: 'SUBSCRIBE', params: add.slice(i, i + 100) });
  for (let i = 0; i < del.length; i += 100) MS.q.push({ method: 'UNSUBSCRIBE', params: del.slice(i, i + 100) });
  add.forEach(x => MS.subs.add(x)); del.forEach(x => MS.subs.delete(x));
  if (!MS.timer) MS.timer = setInterval(() => {      // 幣安限制每秒最多 10 則，這裡每 250ms 送一則
    const m = MS.q.shift();
    if (!m || !MS.ws || MS.ws.readyState !== 1) { clearInterval(MS.timer); MS.timer = null; return; }
    MS.ws.send(JSON.stringify({ ...m, id: MS.id++ }));
  }, 250);
}
function msConnect() {
  if (DEMO) return;
  let w;
  try { w = MS.ws = new WebSocket(WSB[MS.base] + '/stream'); } catch { return setTimeout(msConnect, 5000); }
  MS.subs = new Set(); MS.q = []; MS.got = false;
  w.onopen = () => { MS.openAt = Date.now(); msSync(); };
  w.onmessage = e => {
    const m = JSON.parse(e.data); if (!m.stream) return;
    MS.got = true; MS.lastMsg = Date.now();
    onStream(m.stream, m.data);
  };
  w.onclose = () => {
    if (MS.ws !== w) return;
    if (!MS.got) MS.base = (MS.base + 1) % WSB.length;    // 一直收不到資料就換路徑
    setTimeout(msConnect, 3000);
  };
}
function watchdog() {
  const w = MS.ws, now = Date.now();
  if (!w || w.readyState !== 1) return;
  if ((!MS.got && now - MS.openAt > 15e3) || (MS.got && now - MS.lastMsg > 30e3)) { try { w.close(); } catch { } }
}
function onStream(st, d) {
  const now = Date.now();
  if (st === '!miniTicker@arr') { S.wsAt = now; for (const t of d) { S.live[t.s] = +t.c; S.o24[t.s] = +t.o; } return; }
  if (st === '!markPrice@arr@1s') { for (const p of d) S.fund[p.s] = +p.r; return; }
  if (st === '!forceOrder@arr') {
    for (const e of Array.isArray(d) ? d : [d]) {
      const o = e.o; if (!o) continue;
      const L = D.liq[o.s] || (D.liq[o.s] = []);
      L.push({ t: +o.T || now, long: o.S === 'SELL', usd: (+o.z || +o.q) * (+o.ap || +o.p), ex: 'B' });
      liqAdd(o.s, +o.T || now, o.S === 'SELL', (+o.z || +o.q) * (+o.ap || +o.p));
      while (L.length && L[0].t < now - 3600e3) L.shift();
    }
    return;
  }
  if (st.endsWith('@kline_5m')) {
    MS.lastK = now;
    const k = d.k, R = D.k5[d.s]; if (!k || !R || !R.length) return;
    const row = [k.t, k.o, k.h, k.l, k.c, k.v, k.T, k.q, k.n, k.V, k.Q, 0], last = +R[R.length - 1][0];
    if (k.t === last) R[R.length - 1] = row;
    else if (k.t > last) { R.push(row); if (R.length > 72) R.shift(); }
  }
}

// ---------- OKX 即時連線（WebSocket）----------
// public：成交（算主動買賣、最新價）、爆倉；business：5 分 K
const OWS = {
  public: ['wss://ws.okx.com:8443/ws/v5/public', 'wss://wsaws.okx.com:8443/ws/v5/public'],
  business: ['wss://ws.okx.com:8443/ws/v5/business', 'wss://wsaws.okx.com:8443/ws/v5/business'],
};
const OX = {};
const oid = s => S.info[s]?.id || s.replace(/USDT$/, '-USDT-SWAP');
const osym = id => /-USDT-SWAP$/.test(id || '') ? id.replace('-USDT-SWAP', 'USDT') : null;
const OIV = { '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1H', '2h': '2H', '4h': '4H', '6h': '6Hutc', '12h': '12Hutc', '1d': '1Dutc', '1w': '1Wutc', '1M': '1Mutc' };
// OKX K 線 [時間, 開, 高, 低, 收, 張數, 幣數, USDT 額, 是否收盤] → 跟幣安一樣的格式（主動買量先放一半，之後補）
const okRow = (x, ms) => { const v = +x[6], q = +x[7]; return [+x[0], +x[1], +x[2], +x[3], +x[4], v, +x[0] + ms - 1, q, 0, v / 2, q / 2, 0]; };

function oxWant(kind) {
  const w = new Map();
  if (kind === 'public') {
    w.set('liq', { channel: 'liquidation-orders', instType: 'SWAP' });
    for (const s of S.uni) w.set('t|' + s, { channel: 'trades', instId: oid(s) });
  } else for (const s of S.uni) w.set('k|' + s, { channel: 'candle5m', instId: oid(s) });
  return w;
}
function oxSync() { for (const kind of Object.keys(OWS)) oxSync1(kind); }
function oxSync1(kind) {
  const st = OX[kind]; if (!st || !st.ws || st.ws.readyState !== 1) return;
  const want = oxWant(kind), add = [...want.keys()].filter(k => !st.subs.has(k)), del = [...st.subs.keys()].filter(k => !want.has(k));
  // 一則訊息最多 4096 bytes，60 個一包
  for (let i = 0; i < add.length; i += 60) st.q.push({ op: 'subscribe', args: add.slice(i, i + 60).map(k => want.get(k)) });
  for (let i = 0; i < del.length; i += 60) st.q.push({ op: 'unsubscribe', args: del.slice(i, i + 60).map(k => st.subs.get(k)) });
  add.forEach(k => st.subs.set(k, want.get(k))); del.forEach(k => st.subs.delete(k));
  if (add.length) st.syncAt = Date.now();
  if (!st.timer) st.timer = setInterval(() => {
    const m = st.q.shift();
    if (!m || !st.ws || st.ws.readyState !== 1) { clearInterval(st.timer); st.timer = null; return; }
    st.ws.send(JSON.stringify(m));
  }, 300);
}
function oxConnect(kind) {
  if (DEMO) return;
  if (!kind) return Object.keys(OWS).forEach(oxConnect);
  const st = OX[kind] || (OX[kind] = { ws: null, base: 0, subs: new Map(), q: [], timer: null, ping: null, openAt: 0, syncAt: 0, got: false, last: 0 });
  let w;
  try { w = st.ws = new WebSocket(OWS[kind][st.base]); } catch { return setTimeout(() => oxConnect(kind), 5000); }
  st.subs = new Map(); st.q = []; st.got = false;
  if (kind === 'public') { D.tbFrom = {}; D.tbH = {}; }          // 重連後主動買量從頭算，中間缺的再用歷史補
  w.onopen = () => {
    st.openAt = Date.now(); oxSync1(kind);
    if (kind === 'public' && S.uni.length) setTimeout(() => XO.bg(), 20e3);   // 重連後把斷線那段的主動買量補回來
    clearInterval(st.ping); st.ping = setInterval(() => { if (w.readyState === 1) w.send('ping'); }, 20e3);   // 30 秒沒訊息會被斷線
  };
  w.onmessage = e => {
    if (e.data === 'pong') return;
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.event) { if (m.event === 'error') console.warn('OKX WS', m.code, m.msg); return; }
    if (!m.arg || !m.data) return;
    st.got = true; st.last = MS.lastMsg = Date.now();
    onOkx(m.arg, m.data);
  };
  w.onclose = () => {
    clearInterval(st.ping);
    if (st.ws !== w) return;
    if (!st.got && st.subs.size) st.base = (st.base + 1) % OWS[kind].length;
    setTimeout(() => oxConnect(kind), 3000);
  };
}
function oxWatch() {
  const now = Date.now();
  for (const st of Object.values(OX)) {
    const w = st.ws; if (!w || w.readyState !== 1) continue;
    if ((!st.got && st.subs.size && now - Math.max(st.openAt, st.syncAt) > 15e3) || (st.got && now - st.last > 30e3)) { try { w.close(); } catch { } }
  }
}
function onOkx(arg, data) {
  const ch = arg.channel, now = Date.now();
  if (ch === 'trades') {
    for (const t of data) {
      const s = osym(t.instId); if (!s) continue;
      S.live[s] = +t.px; S.wsAt = now;
      const ts = +t.ts || now, b = ts - ts % 3e5, T = D.tb[s] || (D.tb[s] = {});
      if (!D.tbFrom[s]) D.tbFrom[s] = b + 3e5;                   // 從下一根開始才是完整的
      const e = T[b] || (T[b] = [0, 0, 't']);
      if (e[2] !== 't') continue;
      e[1] += +t.sz; if (t.side === 'buy') e[0] += +t.sz;
    }
    return;
  }
  if (ch.startsWith('candle')) {
    MS.lastK = now;
    const R = D.k5[osym(arg.instId)]; if (!R || !R.length) return;
    for (const x of [...data].reverse()) {
      const t = +x[0], last = +R[R.length - 1][0], row = okRow(x, 3e5);
      if (t === last) R[R.length - 1] = row;
      else if (t > last) { R.push(row); if (R.length > 72) R.shift(); }
    }
    return;
  }
  if (ch === 'liquidation-orders') {
    for (const o of data) {
      const s = osym(o.instId); if (!s) continue;
      const L = D.liq[s] || (D.liq[s] = []), ct = S.info[s]?.ct || 1;
      for (const d of o.details || []) {
        const x = { t: +d.ts || now, long: d.posSide === 'long' || (d.posSide !== 'short' && d.side === 'sell'), usd: +d.sz * ct * +d.bkPx, ex: 'O' };
        L.push(x); liqAdd(s, x.t, x.long, x.usd);
      }
      while (L.length && L[0].t < now - 3600e3) L.shift();
    }
  }
}

// ---------- 資料來源轉接：外面都用幣安的格式 ----------
// k 線列：[開盤時間, 開, 高, 低, 收, 量(幣), 收盤時間, 額(USDT), 筆數, 主動買量(幣), 主動買額, 0]
const XB = {
  name: '幣安', inlineOI: true,
  async universe() {
    const info = await get('/fapi/v1/exchangeInfo');
    const L = info.symbols.filter(s => s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT' && s.status === 'TRADING');
    for (const x of L) S.info[x.symbol] = { p: x.pricePrecision ?? 4, q: x.quantityPrecision ?? 0, ut: x.underlyingType || 'COIN', sub: x.underlyingSubType || [] };
    return new Set(L.map(s => s.symbol));
  },
  async tickers() {
    return (await get('/fapi/v1/ticker/24hr')).map(t => ({ s: t.symbol, last: +t.lastPrice, open: +t.openPrice, chg: +t.priceChangePercent, qv: +t.quoteVolume, vol: +t.volume }));
  },
  async funding() { (await get('/fapi/v1/premiumIndex')).forEach(p => S.fund[p.symbol] = +p.lastFundingRate); },
  k(sym, iv, limit, end) { return get(`/fapi/v1/klines?symbol=${sym}&interval=${iv}&limit=${limit}${end ? '&endTime=' + end : ''}`); },
  async oiHist(sym) { return (await get(`/futures/data/openInterestHist?symbol=${sym}&period=5m&limit=49`)).map(o => [+o.timestamp, +o.sumOpenInterest]).filter(x => x[1]); },
  async oiPoll() {
    await pool(S.uni, CFG.conc, async sym => { const r = await get(`/fapi/v1/openInterest?symbol=${sym}`); oiPush(sym, +r.time, +r.openInterest); });
  },
  async ratio(sym) {
    const [tp, gl] = await Promise.all([
      get(`/futures/data/topLongShortPositionRatio?symbol=${sym}&period=5m&limit=1`),
      get(`/futures/data/globalLongShortAccountRatio?symbol=${sym}&period=5m&limit=1`),
    ]);
    return tp[0] && gl[0] ? { top: +tp[0].longShortRatio, glob: +gl[0].longShortRatio } : null;
  },
  connect: () => msConnect(), sync: () => msSync(), watchdog: () => watchdog(),
  chartWs: g => kwsB(g),
  links: sym => `<a class="lk" href="https://www.tradingview.com/chart/?symbol=BINANCE:${sym}.P" target="_blank" rel="noopener">TV</a><a class="lk" href="https://www.coinglass.com/tv/Binance_${sym}" target="_blank" rel="noopener">CG</a>`,
  pers: ['1m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '1d', '1w', '1M'],
};
const dec = x => { const t = String(+x); return t.includes('e-') ? +t.split('e-')[1] : (t.split('.')[1] || '').length; };
function agg8(rows) {
  const out = [];
  for (const r of rows) {
    const b = r[0] - r[0] % 288e5, L = out[out.length - 1];
    if (L && L[0] === b) { L[2] = Math.max(L[2], r[2]); L[3] = Math.min(L[3], r[3]); L[4] = r[4]; L[5] += r[5]; L[7] += r[7]; L[9] += r[9]; L[10] += r[10]; }
    else if (r[0] === b || out.length) out.push([b, r[1], r[2], r[3], r[4], r[5], b + 288e5 - 1, r[7], 0, r[9], r[10], 0]);
  }
  return out;
}
const XO = {
  name: 'OKX', inlineOI: false, tickPoll: 5e3,
  async universe() {
    const L = (await oget('/api/v5/public/instruments?instType=SWAP')).filter(x => x.settleCcy === 'USDT' && x.state === 'live' && osym(x.instId));
    const CAT = { 1: 'COIN', 3: 'EQUITY', 4: 'COMMODITY', 5: 'TRADFI', 6: 'TRADFI' };
    for (const x of L) S.info[osym(x.instId)] = { p: dec(x.tickSz || '0.0001'), q: Math.min(8, dec(+(+x.ctVal * +(x.lotSz || 1)).toPrecision(10))), ut: CAT[x.instCategory] || (x.instCategory ? 'TRADFI' : 'COIN'), sub: [], ct: +x.ctVal || 1, id: x.instId };
    return new Set(L.map(x => osym(x.instId)));
  },
  async tickers() {
    return (await oget('/api/v5/market/tickers?instType=SWAP')).map(t => {
      const s = osym(t.instId), last = +t.last, open = +t.open24h;
      return s && last ? { s, last, open, chg: pct(open, last), qv: +t.volCcy24h * last, vol: +t.volCcy24h } : null;
    }).filter(Boolean);
  },
  async funding() {
    try { (await oget('/api/v5/public/funding-rate?instId=ANY')).forEach(f => { const s = osym(f.instId); if (s) S.fund[s] = +f.fundingRate; }); }
    catch {   // 不支援一次全拿的話，推薦池一檔一檔查
      await pool(S.uni.slice(0, CFG.recPool), 4, async s => { const f = (await oget(`/api/v5/public/funding-rate?instId=${oid(s)}`))[0]; if (f) S.fund[s] = +f.fundingRate; });
    }
  },
  // 最近的用 candles（一次最多 300 根），更早的用 history-candles（一次 100 根）往回翻
  async k(sym, iv, limit, end) {
    if (iv === '8h') {                                    // OKX 沒有 8 小時：抓 4 小時兩根併一根（UTC 0、8、16 點開盤）
      const r = await XO.k(sym, '4h', limit * 2 + 1, end);
      if (sym === C.sym && !end) C.h4 = Object.fromEntries(r.slice(-2).map(x => [x[0], x]));
      return agg8(r).slice(-limit);
    }
    const bar = OIV[iv] || '1H', ms = IVMS[iv] || 36e5, out = [];
    let after = end ? end + 1 : 0;
    if (!after) { const r = await oget(`/api/v5/market/candles?instId=${oid(sym)}&bar=${bar}&limit=${Math.min(300, limit)}`); out.push(...r); }
    while (out.length < limit) {
      if (out.length) after = +out[out.length - 1][0];
      const r = await oget(`/api/v5/market/history-candles?instId=${oid(sym)}&bar=${bar}&limit=100${after ? '&after=' + after : ''}`);
      if (!r.length) break;
      out.push(...r);
      if (r.length < 100) break;
    }
    return out.slice(0, limit).reverse().map(x => okRow(x, ms));
  },
  async oiHist(sym) {
    const r = await oget(`/api/v5/rubik/stat/contracts/open-interest-history?instId=${oid(sym)}&period=5m&limit=49`);
    return r.map(x => [+x[0], +x[2]]).filter(x => x[1]).sort((a, b) => a[0] - b[0]);
  },
  async oiPoll() {
    const r = await oget('/api/v5/public/open-interest?instType=SWAP'), want = new Set(S.uni);
    for (const o of r) { const s = osym(o.instId); if (s && want.has(s)) oiPush(s, +o.ts, +o.oiCcy); }
    if ((S.oiN = (S.oiN || 0) + 1) % 4 === 0) {      // 每分鐘：資金費率、清掉太舊的主動買量
      XO.funding().catch(() => { });
      const cut = Date.now() - 6 * 3600e3;
      for (const T of Object.values(D.tb)) for (const b of Object.keys(T)) if (+b < cut) delete T[b];
    }
  },
  async ratio(sym, prio) {
    const [tp, gl] = await Promise.all([
      oget(`/api/v5/rubik/stat/contracts/long-short-position-ratio-contract-top-trader?instId=${oid(sym)}&period=5m&limit=1`, 3, prio),
      oget(`/api/v5/rubik/stat/contracts/long-short-account-ratio-contract?instId=${oid(sym)}&period=5m&limit=1`, 3, prio),
    ]);
    return tp[0] && gl[0] ? { top: +tp[0][1], glob: +gl[0][1] } : null;
  },
  // 背景慢慢補：OI 歷史（接在即時 OI 前面）、還沒訂閱前的主動買量
  async bg() {
    if (XO.bgBusy) return;
    XO.bgBusy = true;
    try {
      await Promise.all([
        pool(S.uni.filter(s => !D.oiH[s]), 2, async s => {
          const h = await XO.oiHist(s), L = D.oi[s] || (D.oi[s] = []);
          if (h.length && L.length) {                    // 單位對不上就照最新一筆換算
            const k = L[0][1] / h[h.length - 1][1];
            if (k < 0.5 || k > 2) h.forEach(x => x[1] *= k);
          }
          const first = L.length ? L[0][0] : Infinity;
          D.oi[s] = [...h.filter(x => x[0] < first), ...L];
          D.oiH[s] = 1;
        }),
        pool(S.uni.filter(s => !D.tbH[s]), 1, async s => { await XO.tbHist(s); D.tbH[s] = 1; }),
      ]);
    } finally { XO.bgBusy = false; }
  },
  async tbHist(s) {
    const r = await oget(`/api/v5/rubik/stat/taker-volume-contract?instId=${oid(s)}&period=5m&unit=0&limit=60`);
    const T = D.tb[s] || (D.tb[s] = {}), from = D.tbFrom[s] || Infinity, now = Date.now();
    for (const [ts, sell, buy] of r) { const t = +ts; if (t + 3e5 <= now && t < from) T[t] = [+buy, +buy + +sell, 'r']; }
  },
  // 主動買量 = 這根的量 × 買方比例（比例來自成交推送或歷史統計，單位不同也沒關係）
  fillTb(sym, R) {
    const T = D.tb[sym];
    for (const r of R) { const e = T && T[r[0]], v = +r[5]; r[9] = e && e[1] > 0 ? v * e[0] / e[1] : v / 2; }
  },
  connect: () => oxConnect(), sync: () => oxSync(), watchdog: () => oxWatch(),
  chartWs: g => kwsO(g),
  links: sym => `<a class="lk" href="https://www.tradingview.com/chart/?symbol=OKX:${sym}.P" target="_blank" rel="noopener">TV</a><a class="lk" href="https://www.coinglass.com/tv/OKX_${oid(sym)}" target="_blank" rel="noopener">CG</a>`,
  pers: ['1m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '1d', '1w', '1M'],
};
let A = OKX ? XO : XB;

// ---------- 恐懼貪婪 / 山寨季 ----------
async function fng() {
  try {
    const r = DEMO ? Mock.fng() : await (await fngGet(31)).json();
    const d = r.data;
    S.fng = { v: +d[0].value, y: d[1] ? +d[1].value : null, w: d[7] ? +d[7].value : null, m: d[30] ? +d[30].value : null };
  } catch { S.fng = null; }
}
const STABLE = /^(USDC|FDUSD|TUSD|USDP|DAI|BUSD|USDE|XUSD)USDT$/;
// 市場 RSI：成交額前 20 檔，12H RSI(14) 平均；昨日 = 往前兩根 12H 的同一個算法
async function mktRsi() {
  const top = S.uni.filter(s => !STABLE.test(s)).slice(0, 20);
  const r = (await pool(top, CFG.conc, async s => {
    const k = await A.k(s, '12h', 80);
    const done = k.slice(0, -1), c = done.map(x => +x[4]);
    return c.length > 20 ? [RSI(c), RSI(c.slice(0, -2)), +done[done.length - 1][6] + 1] : null;
  })).filter(Boolean);
  if (!r.length) return;
  S.mrsi = { v: mean(r.map(x => x[0])), y: mean(r.map(x => x[1])), n: r.length, at: Math.max(...r.map(x => x[2])) };
}
async function altSeason() {
  const c = LS.get(KEY('hh_alt'), null);
  if (c && Date.now() - c.at < 3600e3) { S.alt = c; return; }
  const alts = S.uni.filter(s => s !== 'BTCUSDT' && !STABLE.test(s)).slice(0, 50);
  const ret = async s => { const k = await A.k(s, '1d', 91); return k.length >= 30 ? pct(+k[0][4], +k[k.length - 1][4]) : null; };
  const btc = await ret('BTCUSDT');
  const rs = (await pool(alts, CFG.conc, ret)).filter(x => x != null);
  if (!rs.length || btc == null) return;
  const days = LS.get(KEY('hh_altd'), {});
  const v = Math.round(rs.filter(r => r > btc).length / rs.length * 100);
  days[today()] = v; LS.set(KEY('hh_altd'), days);
  S.alt = { v, n: rs.length, at: Date.now(), y: days[today(1)] ?? null };
  LS.set(KEY('hh_alt'), S.alt);
}

// ---------- 異常警報 ----------
// 階段：cand 候選（剛偵測到異動）→ conf 方向確認（1H 評分同方向 ≥3）→ ok 仍確認 / weak 轉弱 / fail 失效 → 歸檔
const EV_T = { k5: '5 分鐘價格異動', p15: '15 分鐘價格異動', oi: '持倉異動', vol: '成交量異動', fast: '即時價格異動', conf: '方向確認' };
function logEv(sym, type, dir, why, price) {
  const L = S.ev[sym] || (S.ev[sym] = []), now = Date.now();
  if (L[0] && L[0].type === type && now - L[0].t < 4 * 60e3) return;
  L.unshift({ t: now, type, dir, why, price });
  if (L.length > 30) L.length = 30;
  const cut = now - CFG.keepDays * 864e5;
  for (const k of Object.keys(S.ev)) { S.ev[k] = S.ev[k].filter(e => e.t >= cut); if (!S.ev[k].length) delete S.ev[k]; }
  LS.set(KEY('hh_ev'), S.ev);
}
function trigger(sym, dir, why, price, type = 'k5') {
  const now = Date.now();
  logEv(sym, type, dir, why, price);
  let a = alerts[sym];
  if (a && a.dir !== dir) {
    if (a.stage === 'conf') { a.status = 'fail'; a.everFailed = true; archive(sym, '方向反轉'); }
    else delete alerts[sym];
    a = null;
  }
  if (!a) {
    alerts[sym] = { id: sym + now, sym, dir, firstAt: now, firstPrice: price, lastAt: now, count: 1, stage: 'cand', why: [why] };
    return;
  }
  if (now - a.lastAt >= 4 * 60e3) { a.count++; a.lastAt = now; }
  if (!a.why.includes(why)) a.why = [why, ...a.why].slice(0, 3);
}

function scanTriggers() {
  for (const m of Object.values(S.m)) {
    const w15 = m.w['15m'], d = m.p5 >= 0 ? 'up' : 'down', d15 = w15.p >= 0 ? 'up' : 'down';
    if (Math.abs(m.p5) >= 1.5) trigger(m.sym, d, `5 分 K ${sg(m.p5)}%`, m.price, 'k5');
    else if (Math.abs(w15.p) >= 2.5) trigger(m.sym, d15, `15 分內 ${sg(w15.p)}%`, m.price, 'p15');
    else if (w15.oi >= 3 && Math.abs(w15.p) >= .8) trigger(m.sym, d15, `OI 15 分 ${sg(w15.oi)}%、價格 ${sg(w15.p)}%`, m.price, 'oi');
    else if (m.surge5 >= 5 && Math.abs(m.p5) >= .8) trigger(m.sym, d, `爆量 ${m.surge5.toFixed(1)} 倍、價格 ${sg(m.p5)}%`, m.price, 'vol');
  }
}

const px = sym => S.live[sym] || S.m[sym]?.price || S.tick[sym]?.last;

function evalAlerts() {
  const now = Date.now();
  for (const a of Object.values(alerts)) {
    const p = px(a.sym); if (!p) continue;
    const sc = S.sc[a.sym]?.['1h'];
    const k = a.dir === 'up' ? 1 : -1, s = sc ? sc.s * k : 0;
    a.last = p;
    if (a.stage === 'cand') {
      if (sc && s >= 3 && (p - a.firstPrice) * k >= 0) {
        Object.assign(a, { stage: 'conf', confAt: now, confPrice: p, status: 'ok', maxFav: 0, cur: 0 });
        logEv(a.sym, 'conf', a.dir, `1H 評分 ${sg(sc.s, 0)}（${sc.label}）`, p);
        notify(a); toast(a);
      } else if (now - a.firstAt > CFG.confirmMin * 60e3) archive(a.sym, '未確認');
      continue;
    }
    const fav = (p / a.confPrice - 1) * 100 * k;
    a.cur = fav; a.maxFav = Math.max(a.maxFav || 0, fav);
    if (a.ret60 == null && now - a.confAt >= 60 * 60e3) a.ret60 = fav;
    const broke = (p - a.firstPrice) * k < 0;
    a.status = s <= -2 || broke ? 'fail' : s >= 2 ? 'ok' : 'weak';
    if (a.status === 'fail') a.everFailed = true;
    if (now - a.lastAt > CFG.expireH * 3600e3 && now - a.confAt > 4 * 3600e3) archive(a.sym, '到期');
  }
  saveAlerts();
}

function archive(sym, why) {
  const a = alerts[sym]; if (!a) return;
  let res = '未確認';
  if (a.stage === 'conf') res = a.maxFav >= 2 ? '成功' : (a.cur <= -2 || a.everFailed) ? '失敗' : '持平';
  hist.unshift({ ...a, end: Date.now(), endWhy: why, res });
  delete alerts[sym];
  const cut = Date.now() - CFG.keepDays * 864e5;
  hist = hist.filter(h => h.end >= cut).slice(0, 400);
  saveAlerts();
}

// 每 10 秒：用即時價格抓「5 分鐘內急漲急跌」
function fastLoop() {
  const now = Date.now();
  for (const sym of S.uni) {
    const p = S.live[sym]; if (!p) continue;
    const r = S.ring[sym] || (S.ring[sym] = []);
    r.push([now, p]);
    while (r.length && now - r[0][0] > 6 * 60e3) r.shift();
    const old = r.find(x => now - x[0] <= 5 * 60e3);
    if (old && now - r[0][0] >= 4 * 60e3) {
      const d = pct(old[1], p);
      if (Math.abs(d) >= 3) trigger(sym, d > 0 ? 'up' : 'down', `5 分鐘內急${d > 0 ? '漲' : '跌'} ${sg(d)}%`, p, 'fast');
    }
  }
  for (const sym of Object.keys(S.pal)) if (S.live[sym] && !(S.view === 'chart' && sym === C.sym && C.eng !== 'tv')) checkPal(sym, S.live[sym]);
}

// 桌面通知
function notify(a) {
  try {
    if (window.Notification && Notification.permission === 'granted')
      new Notification(`${nm(a.sym)} ${a.dir === 'up' ? '看漲' : '看跌'}確認`, { body: `確認價 ${fmtP(a.confPrice)} · ${a.why[0]}` });
  } catch { }
}

// ---------- 畫面 ----------
const MEDAL = ['#e6c15a', '#c9ccd3', '#c98a4b'];
const medal = i => `<svg class="md" viewBox="0 0 20 24" aria-label="第 ${i + 1} 名"><path d="M5 1h4l2 7H7zM11 1h4l-2 7H9z" fill="${['#3b82f6', '#ef4444', '#22c55e'][i]}"/><circle cx="10" cy="15" r="7" fill="${MEDAL[i]}" stroke="rgba(0,0,0,.25)"/><text x="10" y="18.5" text-anchor="middle" font-size="9" font-weight="900" fill="#111">${i + 1}</text></svg>`;
const bar = (s, short) => { const f = Math.min(10, Math.abs(Math.round(s))); return `<span class="bar ${short ? 's' : ''}">強度 ${Array.from({ length: 10 }, (_, i) => `<i class="${i < f ? 'f' : ''}"></i>`).join('')}</span>`; };

function renderTfs() {
  document.querySelectorAll('.tfs[data-side]').forEach(el => {
    const side = el.dataset.side;
    el.innerHTML = Object.entries(TF).map(([k, t]) => `<button data-act="tf" data-side="${side}" data-tf="${k}" class="${S.tf[side] === k ? 'on' : ''}">${t.label}</button>`).join('') +
      `<small style="margin-left:auto;align-self:center">${S.lastScan ? `前 ${CFG.recPool} 大 · ${DEMO ? '示範' : '即時'} ` + hms(S.lastScan) : ''}</small>`;
  });
}

function renderRec(side) {
  const tf = S.tf[side], long = side === 'long';
  const list = Object.entries(S.sc).map(([sym, v]) => ({ sym, sc: v[tf], m: S.m[sym] }))
    .filter(x => x.sc && S.pool?.has(x.sym) && (long ? x.sc.s >= 3 : x.sc.s <= -3))
    .sort((a, b) => long ? b.sc.s - a.sc.s : a.sc.s - b.sc.s).slice(0, 3);
  const el = $(long ? '#recL' : '#recS');
  if (!Object.keys(S.sc).length) return;
  el.innerHTML = list.length ? `<table class="rec"><thead><tr><th>幣種</th><th>價格</th><th>推薦指數</th><th>${TF[tf].label}漲跌</th></tr></thead><tbody>` +
    list.map((x, i) => `<tr data-act="det" data-s="${esc(x.sym)}"><td>${medal(i)}<b>${esc(nm(x.sym))}</b></td><td>${fmtP(x.m.price)}</td><td>${bar(x.sc.s, !long)}</td><td class="${cls(x.m.w[tf].p)}">${sg(x.m.w[tf].p)}%</td></tr>`).join('') +
    '</tbody></table>' : `<p class="empty">這個時區目前沒有${long ? '偏多' : '偏空'}評分 ≥ 3 的幣，先別硬做。</p>`;
}

// 半圓儀表
function gauge(v, zones) {
  const cx = 100, cy = 96, r = 76, pt = (val, rr) => { const a = Math.PI * (1 - val / 100); return [cx + rr * Math.cos(a), cy - rr * Math.sin(a)]; };
  const arcs = zones.map(([a, b, , col]) => { const [x0, y0] = pt(a, r), [x1, y1] = pt(b, r); return `<path d="M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)}" stroke="${col}" stroke-width="13" fill="none" opacity=".9"/>`; }).join('');
  const val = v == null ? 50 : Math.max(0, Math.min(100, v)), [nx, ny] = pt(val, 58);
  return `<svg viewBox="0 0 200 110" width="210" height="116" aria-hidden="true">${arcs}<line x1="${cx}" y1="${cy}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" stroke="#ece8df" stroke-width="3" stroke-linecap="round"/><circle cx="${cx}" cy="${cy}" r="6" fill="#0a0a0b" stroke="#ece8df" stroke-width="2"/></svg>`;
}
const ZR = [[0, 30, '超賣', '#22c55e'], [30, 47, '偏弱', '#84cc16'], [47, 53, '中性', '#eab308'], [53, 70, '偏強', '#f97316'], [70, 100, '超買', '#ef4444']];
const ZF = [[0, 25, '極度恐懼', '#ef4444'], [25, 45, '恐懼', '#f97316'], [45, 55, '中性', '#eab308'], [55, 75, '貪婪', '#84cc16'], [75, 100, '極度貪婪', '#22c55e']];
const ZA = [[0, 25, 'BTC 季', '#f97316'], [25, 45, '偏 BTC', '#fbbf24'], [45, 55, '中性', '#eab308'], [55, 75, '偏山寨', '#84cc16'], [75, 100, '山寨季', '#22c55e']];
const zone = (v, Z) => Z.find(z => v >= z[0] && v <= z[1]) || Z[2];
const legend = Z => `<div class="zl">${Z.map(z => `<span style="color:${z[3]}">${z[2]}</span>`).join('')}</div>`;

function renderCar() {
  const sl = [];
  if (S.mrsi) {
    const R = S.mrsi, z = zone(R.v, ZR);
    sl.push(`<h3>市場平均 RSI</h3>${gauge(R.v, ZR)}<div class="gv" style="color:${z[3]}">${R.v.toFixed(1)}</div><div style="color:${z[3]};font-weight:700">樣本 RSI｜${z[2]}</div><small>昨日 ${R.y.toFixed(1)}（${sg(R.v - R.y, 1)}）｜${A.name} 12H · ${R.n} 幣 · ${mdhm(R.at)}</small>${legend(ZR)}`);
  } else sl.push(`<h3>市場平均 RSI</h3>${gauge(null, ZR)}<p class="empty">載入中…</p>`);
  if (S.fng) {
    const z = zone(S.fng.v, ZF);
    sl.push(`<h3>恐懼貪婪指數</h3>${gauge(S.fng.v, ZF)}<div class="gv" style="color:${z[3]}">${S.fng.v}</div><div style="color:${z[3]};font-weight:700">${z[2]}</div><small>昨天 ${S.fng.y ?? '—'} · 7 天前 ${S.fng.w ?? '—'} · 30 天前 ${S.fng.m ?? '—'}</small>${legend(ZF)}`);
  } else sl.push(`<h3>恐懼貪婪指數</h3>${gauge(null, ZF)}<p class="empty">載入中…</p>`);
  if (S.alt) {
    const z = zone(S.alt.v, ZA);
    sl.push(`<h3>山寨季指數</h3>${gauge(S.alt.v, ZA)}<div class="gv" style="color:${z[3]}">${S.alt.v}</div><div style="color:${z[3]};font-weight:700">${z[2]}</div><small>前 ${S.alt.n} 檔山寨近 90 天跑贏 BTC 的比例${S.alt.y != null ? ` · 昨日 ${S.alt.y}` : ''}</small>${legend(ZA)}`);
  } else sl.push(`<h3>山寨季指數</h3>${gauge(null, ZA)}<p class="empty">計算中（每小時更新）…</p>`);
  // 整體市場（照數據獵手）：圓環＝多的那一邊佔全部幾 %，下面三條漲／平／跌
  const b = S.breadth;
  const row = (t, n, tot, col) => `<div class="br"><span style="color:${col}">${t}</span><div><i style="width:${(n / Math.max(1, tot) * 100).toFixed(1)}%;background:${col}"></i></div><b style="color:${col}">${n}</b></div>`;
  if (b) {
    const tot = Math.max(1, b.n), bal = (b.up - b.down) / Math.max(1, b.up + b.down);
    const [p, lab, col] = bal >= .1 ? [b.up / tot * 100, '偏多', '#22c55e'] : bal <= -.1 ? [b.down / tot * 100, '偏空', '#ef4444'] : [Math.max(b.up, b.down) / tot * 100, '中性', '#eab308'];
    sl.push(`<h3>整體市場</h3>${donut(p, col, lab)}${row('漲', b.up, tot, '#22c55e')}${row('平', b.flat, tot, '#eab308')}${row('跌', b.down, tot, '#ef4444')}<small class="brn">共 ${b.n} 個 USDT 永續合約 · 24H 漲跌</small>`);
  } else sl.push(`<h3>整體市場</h3>${donut(0, '#eab308', '')}<p class="empty">計算中…</p>`);
  // 只換每一頁的內容，不重建整條（不然正在滑的動畫會被打斷，連點箭頭就跳不過去）
  const car = $('#car');
  if (car.children.length !== sl.length) { car.innerHTML = sl.map(h => `<div class="slide">${h}</div>`).join(''); carGo(CAR.i, false); }
  else sl.forEach((h, k) => { if (CAR.h[k] !== h) car.children[k].innerHTML = h; });
  CAR.h = sl;
  renderDots();
}
// 甜甜圈：從 12 點鐘方向順時針畫 p%
function donut(p, col, lab) {
  const r = 54, L = 2 * Math.PI * r, d = Math.max(0, Math.min(100, p)) / 100 * L;
  return `<svg class="dnt" viewBox="0 0 140 140" width="150" height="150" aria-label="${lab} ${Math.round(p)}%"><circle cx="70" cy="70" r="${r}" fill="none" stroke="#2f2817" stroke-width="14"/>` +
    (d ? `<circle cx="70" cy="70" r="${r}" fill="none" stroke="${col}" stroke-width="14" stroke-dasharray="${d.toFixed(2)} ${L.toFixed(2)}" transform="rotate(-90 70 70)"/>` : '') +
    `<text x="70" y="${lab ? 72 : 78}" text-anchor="middle" fill="${col}" font-size="29" font-weight="500">${lab ? Math.round(p) + '%' : '—'}</text>${lab ? `<text x="70" y="94" text-anchor="middle" fill="${col}" font-size="12.5" font-weight="600">${lab}</text>` : ''}</svg>`;
}
// 輪播：用「第幾頁」記位置，箭頭頭尾相接（最後一頁按 › 回第一頁），可以一直連點
const CAR = { i: 0, busy: 0, h: [] };
function carGo(i, smooth = true) {
  const car = $('#car'), n = car.children.length;
  if (!n) return;
  CAR.i = ((i % n) + n) % n; CAR.busy = smooth ? Date.now() + 700 : 0;
  car.scrollTo({ left: CAR.i * car.clientWidth, behavior: smooth ? 'smooth' : 'instant' });
  renderDots();
}
function renderDots() {
  const n = $('#car').children.length;
  $('#dots').innerHTML = Array.from({ length: n }, (_, k) => `<button data-act="cari" data-i="${k}" class="${k === CAR.i ? 'on' : ''}" aria-label="第 ${k + 1} 頁"></button>`).join('');
}
function carSync() { // 手指滑動時跟著更新頁碼（按箭頭的動畫進行中不算）
  if (Date.now() < CAR.busy) return;
  const car = $('#car'), i = Math.round(car.scrollLeft / Math.max(1, car.clientWidth));
  if (i !== CAR.i) { CAR.i = i; renderDots(); }
}

function alertCard(a) {
  const up = a.dir === 'up', sym = esc(a.sym), p = px(a.sym);
  const fav = S.favs.includes(a.sym) ? 'on' : '';
  const links = A.links(sym);
  if (a.stage === 'cand') {
    const d = pct(a.firstPrice, p) * (up ? 1 : -1);
    return `<div class="ac ${up ? '' : 'dnc'}"><div class="ah"><b class="${up ? 'up' : 'dn'}">${esc(nm(a.sym))}</b><button class="fv ${fav}" data-act="fav" data-s="${sym}" aria-label="收藏">★</button>${links}<span class="sp"></span><small>${ago(a.firstAt)}</small></div>
      <div class="as"><span class="tag wk">觀察中</span><span>異動觸發 ${a.count} 次</span><small>首次 ${mdhm(a.firstAt)}</small></div>
      <div class="why">${a.why.map(esc).join('<br>')}</div>
      <div class="ap"><div><small>首次警報</small><b>${fmtP(a.firstPrice)}</b></div><div class="r"><small>實時價格</small><b>${fmtP(p)}</b></div></div>
      <div class="ar"><small>警報後（${up ? '看漲' : '看跌'}方向）</small><b class="${cls(d)}">${d >= 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(2)}%</b></div>
      <button class="det" data-act="det" data-s="${sym}">查看評分依據</button></div>`;
  }
  const st = a.status, word = up ? '偏多' : '偏空';
  const tag = st === 'ok' ? `<span class="tag ${up ? '' : 'dn'}">${word}確認</span>` : st === 'weak' ? `<span class="tag wk">${word}轉弱</span>` : `<span class="tag fl">${word}失效</span>`;
  const hot = st === 'ok' && a.cur >= 8 ? 'hot' : '';
  return `<div class="ac ${up ? '' : 'dnc'} ${hot} ${st === 'fail' ? 'fail' : ''}"><div class="ah"><b class="${up ? 'up' : 'dn'}">${esc(nm(a.sym))}</b><button class="fv ${fav}" data-act="fav" data-s="${sym}" aria-label="收藏">★</button>${links}${a.everFailed && st !== 'fail' ? '<span class="tag wk">曾失效</span>' : ''}<span class="sp"></span><small>${ago(a.firstAt)}</small></div>
    <div class="as">${tag}<span>異動觸發 ${a.count} 次</span><small>最後警報 ${mdhm(a.lastAt)}</small></div>
    <div class="ap"><div><small>${up ? '看漲' : '看跌'}確認</small><b>${fmtP(a.confPrice)}</b></div><div class="r"><small>實時價格</small><b>${fmtP(p)}</b></div></div>
    <div class="ar"><small>方向確認後</small><b class="${cls(a.cur)}">${a.cur >= 0 ? '▲' : '▼'} ${Math.abs(a.cur || 0).toFixed(2)}%</b></div>
    <button class="det" data-act="det" data-s="${sym}">查看詳情</button></div>`;
}

function renderAlerts() {
  const list = Object.values(alerts);
  const conf = d => list.filter(a => a.stage === 'conf' && a.dir === d).sort((a, b) => b.lastAt - a.lastAt);
  const grp = (title, d) => {
    const L = conf(d), c = k => L.filter(a => a.status === k).length, ev = L.filter(a => a.everFailed).length;
    return `<div class="grp"><b class="${d === 'up' ? 'up' : 'dn'}">${title}</b> <small>（${L.length}）評分確認方向後才會出現，卡片顯示目前階段</small>
      <div class="cnt">仍確認 <b>${c('ok')}</b>　轉弱 <b>${c('weak')}</b>　曾失效 <b>${ev}</b></div></div>` +
      (L.length ? `<div class="grid">${L.map(alertCard).join('')}</div>` : `<div class="none">目前沒有${title}</div>`);
  };
  const cand = list.filter(a => a.stage === 'cand').sort((a, b) => b.lastAt - a.lastAt);
  $('#alerts').innerHTML = grp('看漲', 'up') + grp('看跌', 'down') +
    `<div class="grp"><b class="wn">觀察中</b> <small>（${cand.length}）有異動但評分還沒確認方向，先觀察、不硬給多空</small></div>` +
    (cand.length ? `<div class="grid">${cand.map(alertCard).join('')}</div>` : `<div class="none">目前沒有候選</div>`);
  renderStat();
}

// 歷史統計：這是數據獵手沒公開的東西
function stats() {
  const done = hist.filter(h => h.stage === 'conf');
  const live = Object.values(alerts).filter(a => a.stage === 'conf');
  const all = [...done, ...live];
  const r60 = all.filter(h => h.ret60 != null).map(h => h.ret60);
  return {
    n: all.length, cand: hist.filter(h => h.stage !== 'conf').length,
    win: done.length ? done.filter(h => h.res === '成功').length / done.length * 100 : null, done: done.length,
    r60: r60.length ? mean(r60) : null, r60w: r60.length ? r60.filter(x => x > 0).length / r60.length * 100 : null, r60n: r60.length,
    mf: all.length ? mean(all.map(h => h.maxFav || 0)) : null,
  };
}
function renderStat() {
  const s = stats();
  $('#alertStat').innerHTML = `<div class="stat">
    <div><small>近 ${CFG.keepDays} 天方向確認</small><b>${s.n} 次</b></div>
    <div><small>確認後 1 小時平均</small><b class="${cls(s.r60 || 0)}">${s.r60 == null ? '—' : sg(s.r60) + '%'}</b><small>${s.r60n ? `1 小時後是賺的：${s.r60w.toFixed(0)}%（${s.r60n} 筆）` : '累積中'}</small></div>
    <div><small>確認後平均最大順向</small><b>${s.mf == null ? '—' : sg(s.mf) + '%'}</b></div>
    <div><small>已歸檔成功率（最大順向 ≥ 2%）</small><b>${s.win == null ? '—' : s.win.toFixed(0) + '%'}</b><small>${s.done} 筆已結束</small></div>
  </div>`;
}

function renderOiRank() {
  const L = Object.values(S.m).sort((a, b) => Math.abs(b.w['1h'].oi) - Math.abs(a.w['1h'].oi)).slice(0, 15);
  $('#oiRank tbody').innerHTML = L.map((m, i) => `<tr data-act="det" data-s="${esc(m.sym)}"><td>${i + 1}</td><td><b>${esc(nm(m.sym))}</b></td><td>${fmtP(m.price)}</td><td>${fmtU(m.oiu)}</td><td>${xgOiTd(m.sym)}</td><td class="${cls(m.w['1h'].oi)}">${sg(m.w['1h'].oi)}%</td><td class="${cls(m.w['1h'].p)}">${sg(m.w['1h'].p)}%</td><td><span class="mt">${esc(S.sc[m.sym]['1h'].parts[0].tag)}</span></td></tr>`).join('') ||
    '<tr><td colspan="8" class="mu">沒有資料</td></tr>';
}

function rowsFor(syms) {
  return syms.map((sym, i) => {
    const m = S.m[sym], t = S.tick[sym], sc = S.sc[sym]?.['1h'];
    if (!m) return `<tr data-act="det" data-s="${esc(sym)}"><td>${i + 1}</td><td><b>${esc(nm(sym))}</b></td><td>${fmtP(t?.last)}</td><td class="${cls(t?.chg24)}">${t ? sg(t.chg24) + '%' : '—'}</td><td colspan="6" class="mu" style="text-align:left">不在監控名單，下次掃描會補</td></tr>`;
    return `<tr data-act="det" data-s="${esc(sym)}"><td>${i + 1}</td><td><b>${esc(nm(sym))}</b></td><td>${fmtP(px(sym))}</td><td class="${cls(t.chg24)}">${sg(t.chg24)}%</td><td class="${cls(m.w['1h'].p)}">${sg(m.w['1h'].p)}%</td><td class="${cls(m.w['1h'].oi)}">${sg(m.w['1h'].oi)}%</td><td>${xgOiTd(sym)}</td><td class="${cls(m.f)}">${(m.f * 100).toFixed(4)}%</td><td class="xgfr">${xgFrTd(sym)}</td><td class="${cls(sc.s)}"><b>${sg(sc.s, 0)}</b> <small>${sc.label}</small></td></tr>`;
  }).join('');
}
function renderList() {
  const k = $('#lsort').value, L = Object.keys(S.m);
  const f = { qv: s => S.tick[s]?.qv || 0, s: s => S.sc[s]['1h'].s, '-s': s => -S.sc[s]['1h'].s, c24: s => S.tick[s]?.chg24 || 0, oi: s => Math.abs(S.m[s].w['1h'].oi), xoi: s => xgOf(s)?.oi || 0 }[k];
  L.sort((a, b) => f(b) - f(a));
  $('#list tbody').innerHTML = rowsFor(L);
  $('#listNote').textContent = `成交額前 ${L.length} 檔 USDT 永續，點一列看評分依據。三所＝幣安、OKX、Bybit 加總／並列`;
}
function renderFav() {
  $('#favT tbody').innerHTML = S.favs.length ? rowsFor(S.favs) : '<tr><td colspan="8" class="mu" style="text-align:left">還沒有收藏，在卡片或詳情按 ★</td></tr>';
}

function renderTicker() {
  for (const s of ['BTC', 'ETH']) {
    const p = S.live[s + 'USDT']; if (!p) continue;
    const c = pct(S.o24[s + 'USDT'], p);
    $('#t' + s).textContent = fmtP(p);
    $('#c' + s).innerHTML = `<span class="pill ${c >= 0 ? 'up' : 'dn'}">${sg(c)}%</span>`;
  }
  if (S.view === 'chart') { renderCbar(); tickCd(); if (Date.now() % 3000 < 1000) tickMk(); }
  if (!S.scanning && S.lastScan) {
    const ok = Date.now() - (MS.lastMsg || 0) < 15e3, n = Object.keys(S.m).length;
    const xs = xgStat();
    $('#stt').textContent = (DEMO ? `示範資料 · ${n} 檔` : ok ? `${A.name} 即時 · ${n} 檔 · ${hms(S.lastScan)}` : `即時連線中斷，重連中… · 資料 ${hm(S.lastScan)}`) + (XG.at ? ` · 三所 ${xs.n}/3` : '');
    $('#stt').title = XG.at ? '合併數據（OI、成交額、強平）：' + xs.txt : '';
    $('#dot').className = 'dot ' + (DEMO || ok ? '' : 'err');
  }

}

function renderAll() {
  renderTfs(); renderRec('long'); renderRec('short'); renderCar();
  renderAlerts(); renderOiRank();
  if (S.tab === 'list') renderList();
  if (S.tab === 'news') renderNews();
  if (S.view === 'fav') renderFav();
  if (S.view === 'chart') { renderCats(); renderMk(); renderMo(); marks(); }
}

// ---------- 行情圖頁 ----------
const PERN = { '1m': '1分', '5m': '5分', '15m': '15分', '30m': '30分', '1h': '1小時', '2h': '2小時', '4h': '4小時', '6h': '6小時', '8h': '8小時', '12h': '12小時', '1d': '1日', '1w': '1周', '1M': '1月' };
const PERLAB = { '1m': '1 分鐘', '5m': '5 分鐘', '15m': '15 分鐘', '30m': '30 分鐘', '1h': '1 小時', '2h': '2 小時', '4h': '4 小時', '6h': '6 小時', '8h': '8 小時', '12h': '12 小時', '1d': '日線', '1w': '週線', '1M': '月線' };
const PSHORT = { '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1H', '2h': '2H', '4h': '4H', '6h': '6H', '8h': '8H', '12h': '12H', '1d': '1D', '1w': '1W', '1M': '1M' };
const IVMS = { '1m': 60e3, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1h': 36e5, '2h': 72e5, '4h': 144e5, '6h': 216e5, '8h': 288e5, '12h': 432e5, '1d': 864e5, '1w': 6048e5, '1M': 2592e6 };
const IND_MAIN = { VOLO: '成交量 ( Volume )', MA: '均線 ( MA )', EMA: '指數均線 ( EMA )', BOLL: '布林通道 ( BOLL )', SAR: '拋物線 ( SAR )' };
const IND_SUB = { VOL: '成交量副圖 ( VOL )', MACD: 'MACD', RSI: 'RSI', KDJ: 'KDJ' };
const CATS = [['all', '全部'], ['COIN', '加密'], ['TRADFI', '傳統金融'], ['EQUITY', '股票'], ['COMMODITY', '大宗商品']];
const ic = d => `<svg width="20" height="20" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const I = {
  cross: '<path d="M9 2v14M2 9h14"/>', trend: '<path d="M3 15L15 3"/><circle cx="3" cy="15" r="1.5"/><circle cx="15" cy="3" r="1.5"/>', ray: '<path d="M3 15L16 2"/><circle cx="3" cy="15" r="1.5"/>', line: '<path d="M1 17L17 1"/>',
  hlines: '<path d="M2 4h14M2 9h10M2 14h14"/>', hline: '<path d="M1 9h16"/>', hray: '<path d="M4 9h13"/><circle cx="4" cy="9" r="1.5"/>', hseg: '<path d="M4 9h10"/><circle cx="4" cy="9" r="1.5"/><circle cx="14" cy="9" r="1.5"/>',
  vline: '<path d="M9 1v16"/>', vray: '<path d="M9 4v13"/><circle cx="9" cy="4" r="1.5"/>', vseg: '<path d="M9 4v10"/><circle cx="9" cy="4" r="1.5"/><circle cx="9" cy="14" r="1.5"/>', pline: '<path d="M2 11h8"/><path d="M10 8h6v6h-6z"/>',
  fork: '<path d="M2 16L9 3l7 13M5 11h8"/>', par: '<path d="M2 12L12 2M6 16L16 6"/>', chan: '<path d="M2 15L16 7M2 10L16 2"/><path d="M2 12.5L16 4.5" stroke-dasharray="2 2"/>',
  fib: '<path d="M2 3h14M2 7h14M2 11h14M2 15h14"/>', rect: '<rect x="3" y="4" width="12" height="10" rx="1"/>', text: '<path d="M4 3h10M9 3v12M7 15h4"/>',
  flag: '<path d="M4 16V2M4 3h10l-2 3.5 2 3.5H4"/>', tag: '<path d="M2 9l4-5h10v10H6z"/>', pred: '<path d="M2 14l4-4 3 3 6-7"/><path d="M12 6h3v3"/>',
  ruler: '<path d="M2 13L13 2l3 3L5 16z"/><path d="M5 10l1.5 1.5M7.5 7.5L9 9M10 5l1.5 1.5"/>', zoom: '<circle cx="8" cy="8" r="5.5"/><path d="M12.5 12.5L16 16M8 5.5v5M5.5 8h5"/>',
  eraser: '<path d="M10 3l5 5-7 7H5l-3-3z"/><path d="M8 15h8"/>', magnet: '<path d="M5 3v6a4 4 0 0 0 8 0V3M5 6h3M10 6h3"/>', pencil: '<path d="M3 15l1-4 8-8 3 3-8 8z"/><path d="M10 5l3 3"/>',
  lock: '<rect x="4" y="8" width="10" height="7" rx="1.5"/><path d="M6 8V6a3 3 0 0 1 6 0v2"/>', eye: '<path d="M1 9s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5z"/><circle cx="9" cy="9" r="2.2"/>', trash: '<path d="M3 5h12M7 5V3h4v2M5 5l1 11h6l1-11"/>',
  undo: '<path d="M6 4L2.5 7.5 6 11"/><path d="M2.5 7.5H11a4.5 4.5 0 0 1 0 9H8"/>', redo: '<path d="M12 4l3.5 3.5L12 11"/><path d="M15.5 7.5H7a4.5 4.5 0 0 0 0 9h3"/>', ind: '<path d="M2 14l4-5 3 3 6-8"/>',
  panel: '<rect x="2" y="3" width="14" height="12" rx="1.5"/><path d="M11 3v12"/>', bolt: '<path d="M10 1L4 10h5l-1 7 6-9H9z"/>', bell: '<path d="M4.5 13V8a4.5 4.5 0 0 1 9 0v5l1.5 1.5H3z"/><path d="M7.5 16.5a1.5 1.5 0 0 0 3 0"/>',
  reset: '<path d="M3 9a6 6 0 1 0 2-4.5M3 3v3h3"/>', cam: '<rect x="2" y="5" width="14" height="10" rx="2"/><circle cx="9" cy="10" r="2.6"/><path d="M6 5l1.5-2h3L12 5"/>',
  gear: '<circle cx="9" cy="9" r="2.5"/><path d="M9 1.5v2M9 14.5v2M1.5 9h2M14.5 9h2M3.7 3.7l1.4 1.4M12.9 12.9l1.4 1.4M3.7 14.3l1.4-1.4M12.9 5.1l1.4-1.4"/>', x: '<path d="M4 4l10 10M14 4L4 14"/>',
};
// 畫線工具的圖示（18×18，線條用 currentColor）
Object.assign(I, {
  dot: '<circle cx="9" cy="9" r="2.6" fill="currentColor"/>', arrowc: '<path d="M4 2l10 7.5-4.6.8L7.5 15z"/>',
  info: '<path d="M2 15L12 5"/><rect x="10" y="10" width="7" height="6" rx="1"/>', angle: '<path d="M2 15L14 4M2 15h14"/><path d="M8 15a6 6 0 0 0-1.6-4.2"/>',
  crossl: '<path d="M9 1v16M1 9h16"/><circle cx="9" cy="9" r="1.8"/>', reg: '<path d="M2 11L16 5"/><path d="M2 15L16 9M2 7L16 1" stroke-dasharray="2 2"/>',
  flat: '<path d="M2 15L16 7M2 4h14"/>', disj: '<path d="M2 13L16 5M2 5l14 8"/>',
  fibx: '<path d="M1 15l5-9 4 5"/><path d="M10 3h7M10 7h7M10 11h7M10 15h7"/>', fibc: '<path d="M2 11L11 2M5 15L16 4M3.5 13L13.5 3"/>', fibt: '<path d="M2 2v14M5 2v14M8 2v14M13 2v14"/>',
  fan: '<path d="M2 16L16 2M2 16L16 7M2 16L16 12"/>', circ: '<circle cx="9" cy="9" r="7"/><circle cx="9" cy="9" r="3.5"/>', circle: '<circle cx="9" cy="9" r="7"/>',
  arc: '<path d="M2 15a7 7 0 0 1 14 0"/><path d="M5.5 15a3.5 3.5 0 0 1 7 0"/>', spiral: '<path d="M9 9a1.5 1.5 0 1 1 1.6 1.4A3.2 3.2 0 0 1 7.4 7a5 5 0 0 1 5-4.6A6.6 6.6 0 0 1 17 9"/>',
  gbox: '<rect x="2" y="3" width="14" height="12"/><path d="M2 15L16 3M7 3v12M11.5 3v12M2 7h14M2 11h14"/>', gsq: '<rect x="2" y="2" width="14" height="14"/><path d="M2 16L16 2M2 2l14 14"/>',
  xabcd: '<path d="M1 13l4-9 3.5 7L13 4l4 9"/>', hs: '<path d="M1 14l3-5 2.5 3.5L9 3l2.5 9.5L14 9l3 5"/>', abcd: '<path d="M2 14L7 4l4 6 5-8"/>', tri: '<path d="M2 15L9 3l7 12z"/>',
  drives: '<path d="M1 15l3-4 2 2 3-6 2 2 3-6 3 3"/>', wave: '<path d="M1 15l3-6 2 3 4-9 2 4 5-5"/>',
  cyc: '<path d="M3 2v14M8 2v14M13 2v14"/>', tcyc: '<path d="M1 14a3.5 3.5 0 0 1 7 0a3.5 3.5 0 0 1 7 0"/>', sine: '<path d="M1 9c2-7 4-7 6 0s4 7 6 0 3-5 4-4"/>',
  long: '<rect x="2" y="2" width="14" height="7" fill="currentColor" opacity=".3"/><rect x="2" y="9" width="14" height="5"/><path d="M2 9h14"/>',
  short: '<rect x="2" y="4" width="14" height="5"/><rect x="2" y="9" width="14" height="7" fill="currentColor" opacity=".3"/><path d="M2 9h14"/>',
  fore: '<path d="M2 14l6-6 3 3 5-6"/><circle cx="16" cy="5" r="1.5"/>', vwap: '<path d="M2 12c3-7 5 2 8-3s5-4 6-4"/><path d="M2 16h14"/>',
  vp: '<path d="M2 3h6M2 6h10M2 9h14M2 12h8M2 15h4"/>', prange: '<path d="M2 3h14M2 15h14M9 4v10M7 6l2-2 2 2M7 12l2 2 2-2"/>', drange: '<path d="M3 2v14M15 2v14M4 9h10M6 7L4 9l2 2M12 7l2 2-2 2"/>',
  brush: '<path d="M15 2l1.5 1.5-7 7.5-2-2z"/><path d="M7.5 9c-2 0-4.5 1-4.5 5.5 2.5 0 5-1.5 4.5-5.5z"/>', hl: '<path d="M12 2l4 4-7.5 7.5H5v-3.5z"/><path d="M2 16.5h14"/>',
  amark: '<path d="M3 15l8-8" stroke-width="3"/><path d="M8 4h6v6z" fill="currentColor"/>', arrow: '<path d="M2 16L15 3M9 3h6v6"/>',
  aup: '<path d="M9 2l5.5 6.5H11V16H7V8.5H3.5z"/>', adn: '<path d="M9 16l5.5-6.5H11V2H7v7.5H3.5z"/>',
  rrect: '<path d="M5 1.5l11.5 5-4 9.5L1 11z"/>', ell: '<ellipse cx="9" cy="9" rx="7.5" ry="4.5"/>', curve: '<path d="M2 14C6 1 12 1 16 12"/>', dcurve: '<path d="M1 12C4 1 7.5 1 9 9s5 8 8-3"/>',
  note: '<rect x="2" y="2" width="14" height="11" rx="2"/><path d="M5 6h8M5 9h5M6 13l-1 4 4-4"/>', pnote: '<path d="M2 16l7-7"/><rect x="8" y="2" width="9" height="6" rx="1"/>',
  pin: '<path d="M9 17s5.5-5.5 5.5-9.5a5.5 5.5 0 0 0-11 0C3.5 11.5 9 17 9 17z"/><circle cx="9" cy="7.5" r="2"/>', callout: '<path d="M2 3h14v9H9.5L5 16v-4H2z"/>',
  sign: '<path d="M9 17V8M3 2h10l2.5 3L13 8H3z"/>', annot: '<path d="M9 17V8"/><path d="M5.5 8L9 2l3.5 6z"/>', smile: '<circle cx="9" cy="9" r="7.2"/><path d="M5.8 10.6a3.8 3.8 0 0 0 6.4 0"/><circle cx="6.5" cy="7" r=".9" fill="currentColor"/><circle cx="11.5" cy="7" r=".9" fill="currentColor"/>',
});
// 左側工具列（照 TradingView 分組）：items 裡 ['§', '標題'] 是分隔標題，第 4 欄是要點幾下
const EMOJI = ['🚀', '🔥', '💰', '💎', '🐂', '🐻', '👍', '👎', '✅', '❌', '⚠️', '⭐', '🎯', '📈', '📉', '💥', '🤔', '😱', '😎', '🙏', '⏰', '📌', '🔔', '🏁'];
const DG = [
  { k: 'cur', name: '游標', cur: 1, items: [['cross', '十字線', I.cross], ['dot', '點', I.dot], ['arrow', '箭頭', I.arrowc]] },
  {
    k: 'line', icon: I.trend, items: [
      ['§', '線條'], ['segment', '趨勢線', I.trend], ['rayLine', '射線', I.ray], ['infoLine', '資訊線', I.info], ['straightLine', '延長線', I.line], ['angleLine', '趨勢角度', I.angle],
      ['horizontalStraightLine', '水平線', I.hline], ['horizontalRayLine', '水平射線', I.hray], ['horizontalSegment', '水平線段', I.hseg], ['verticalStraightLine', '垂直線', I.vline], ['crossLine', '十字線', I.crossl], ['priceLine', '價格線', I.pline],
      ['§', '通道'], ['parallelStraightLine', '平行通道', I.par, 3], ['priceChannelLine', '價格通道', I.chan, 3], ['regTrend', '回歸趨勢', I.reg], ['flatTB', '平頂／平底', I.flat, 3], ['disjoint', '不相交通道', I.disj, 3],
      ['§', '音叉'], ['pfAndrews', '安德魯音叉', I.fork, 3], ['pfSchiff', '希夫音叉', I.fork, 3], ['pfMod', '修正希夫音叉', I.fork, 3], ['pfInside', '內部音叉', I.fork, 3],
    ],
  },
  {
    k: 'fib', icon: I.fib, items: [
      ['§', '斐波那契'], ['fibonacciLine', '斐波那契回撤', I.fib], ['fibExt', '趨勢斐波那契擴展', I.fibx, 3], ['fibChan', '斐波那契通道', I.fibc, 3], ['fibTime', '斐波那契時間週期', I.fibt],
      ['fibFan', '斐波那契速度阻力扇', I.fan], ['fibCircle', '斐波那契圓', I.circ], ['fibArc', '斐波那契速度阻力弧', I.arc], ['fibSpiral', '斐波那契螺旋', I.spiral],
      ['§', '江恩'], ['gannBox', '江恩箱', I.gbox], ['gannSquare', '江恩正方形', I.gsq], ['gannFan', '江恩扇形', I.fan],
    ],
  },
  {
    k: 'pat', icon: I.xabcd, items: [
      ['§', '形態'], ['xabcd', 'XABCD 形態', I.xabcd, 5], ['cypher', '賽福形態', I.xabcd, 5], ['hs', '頭肩', I.hs, 7], ['abcd', 'ABCD 形態', I.abcd, 4], ['triPat', '三角形態', I.tri, 4], ['threeDrives', '三推形態', I.drives, 7],
      ['§', '艾略特波浪'], ['ewImpulse', '推動浪 (1 2 3 4 5)', I.wave, 6], ['ewCorr', '修正浪 (A B C)', I.wave, 4], ['ewTri', '三角浪 (A B C D E)', I.wave, 6], ['ewDouble', '雙重組合 (W X Y)', I.wave, 4], ['ewTriple', '三重組合 (W X Y X Z)', I.wave, 6],
      ['§', '週期'], ['cycleLines', '週期線', I.cyc], ['timeCycles', '時間週期', I.tcyc], ['sineLine', '正弦線', I.sine],
    ],
  },
  {
    k: 'pred', icon: I.long, items: [
      ['§', '預測'], ['longPos', '多頭倉位', I.long, 1], ['shortPos', '空頭倉位', I.short, 1], ['posTool', '自訂倉位（進場→目標→止損）', I.pred, 3], ['forecast', '預測', I.fore],
      ['§', '成交量'], ['avwap', '錨定 VWAP', I.vwap, 1], ['vpFixed', '固定範圍成交量分佈', I.vp],
      ['§', '測量'], ['priceRange', '價格範圍', I.prange], ['dateRange', '日期範圍', I.drange], ['measure', '日期與價格範圍', I.ruler],
    ],
  },
  {
    k: 'shape', icon: I.brush, items: [
      ['§', '筆刷'], ['brush', '筆刷（按住拖曳）', I.brush], ['highlighter', '螢光筆（按住拖曳）', I.hl],
      ['§', '箭頭'], ['arrowMarker', '箭頭標記', I.amark], ['arrowLine', '箭頭', I.arrow], ['arrowUp', '向上箭頭', I.aup, 1], ['arrowDown', '向下箭頭', I.adn, 1],
      ['§', '形狀'], ['rectBox', '矩形', I.rect], ['rotRect', '旋轉矩形', I.rrect, 3], ['circle', '圓形', I.circle], ['ellipse', '橢圓', I.ell], ['triangle', '三角形', I.tri, 3], ['arcShape', '弧形', I.arc, 3], ['curve', '曲線', I.curve, 3], ['dcurve', '雙曲線', I.dcurve, 3],
    ],
  },
  {
    k: 'text', icon: I.text, items: [
      ['§', '文字與註解'], ['textNote', '文字', I.text, 1], ['noteBox', '註記', I.note, 1], ['priceNote', '價格註記', I.pnote], ['pin', '圖釘', I.pin, 1], ['callout', '標註框', I.callout],
      ['simpleTag', '價格標籤', I.tag, 1], ['signpost', '路標', I.sign, 1], ['flagMark', '旗標', I.flag, 1], ['simpleAnnotation', '註解', I.annot, 1],
    ],
  },
  { k: 'emoji', icon: I.smile, emoji: 1, items: EMOJI.map(e => ['emo:' + e, e, '']) },
  { k: 'ruler', items: [['measure', '測量（漲跌幅、K 棒數）', I.ruler]] },
  { k: 'zoom', act: 1, name: '放大', icon: I.zoom },
  { k: 'erase', act: 1, name: '橡皮擦：點一條畫線就刪掉', icon: I.eraser },
  { k: 'mag', act: 1, name: '磁吸', icon: I.magnet, items: [['weak', '弱磁吸', I.magnet], ['strong', '強磁吸', I.magnet]] },
  { k: 'stay', act: 1, name: '連續繪圖', icon: I.pencil },
  { k: 'lock', act: 1, name: '鎖定畫線', icon: I.lock },
  { k: 'hide', act: 1, name: '隱藏畫線', icon: I.eye },
  { k: 'trash', act: 1, name: '刪除', icon: I.trash, items: [['draw', '刪除全部畫線', I.trash], ['all', '刪除畫線和指標', I.trash]] },
];
const FB = [['segment', '趨勢線', I.trend], ['horizontalStraightLine', '水平線', I.hline], ['fibonacciLine', '斐波那契回撤', I.fib], ['rectBox', '矩形', I.rect], ['longPos', '多頭倉位', I.long], ['shortPos', '空頭倉位', I.short]];
const TOOLNAME = {}; for (const g of DG) for (const it of g.items || []) if (it[0] !== '§') TOOLNAME[it[0]] = it[1];
// 要輸入文字的工具
const TEXTY = { textNote: '輸入文字', noteBox: '註記內容', pin: '圖釘內容', callout: '標註文字', signpost: '路標文字', simpleAnnotation: '註解文字', simpleTag: '標籤文字（留空就顯示價格）' };
// 畫筆：顏色、粗細、線型（新畫的線用這個；選到一條線時上方會跳出編輯列）
const PENC = ['#2962ff', '#d6b25e', '#2ebd85', '#f6465d', '#f7a600', '#a855f7', '#22d3ee', '#ece8df', '#8e8a82'];
const rgba = (hex, a) => { const h = String(hex || '#2962ff').replace('#', ''); const n = parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h.slice(0, 6), 16); return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`; };
const penSty = p => ({ line: { color: p.color, size: p.size, style: p.dash === 'solid' ? 'solid' : 'dashed', dashedValue: p.dash === 'dot' ? [1, 3] : [6, 4] } });
const colOf = o => o?.styles?.line?.color || C.pen.color;
const FIBC = ['#787b86', '#f23645', '#ff9800', '#4caf50', '#089981', '#00bcd4', '#787b86', '#2962ff', '#f23645', '#9c27b0', '#e91e63', '#ff9800'];

// 註冊所有自訂畫線（在 registerCustom 裡呼叫）
const WARNED = new Set();
function registerDraw(K, base) {
  const R = (name, steps, fn, extra = {}) => K.registerOverlay({
    ...base, name, totalStep: steps, ...extra,
    createPointFigures: p => { try { return fn({ c: p.coordinates, o: p.overlay, bd: p.bounding, bs: p.barSpace, xA: p.xAxis, yA: p.yAxis, k: colOf(p.overlay) }) || []; } catch (e) { if (!WARNED.has(name)) { WARNED.add(name); console.warn('畫線出錯', name, e); } return []; } },
  });
  const ln = (pts, st) => ({ type: 'line', attrs: { coordinates: pts }, ...(st ? { styles: st } : {}) });
  const lns = (arr, st) => ({ type: 'line', attrs: arr.map(pts => ({ coordinates: pts })), ...(st ? { styles: st } : {}) });
  const pg = (pts, fill, border, ev) => ({ type: 'polygon', ignoreEvent: !ev, attrs: { coordinates: pts }, styles: { style: border ? 'stroke_fill' : 'fill', color: fill, borderColor: border || fill, borderSize: 1 } });
  const tx = (x, y, text, o = {}) => ({
    type: 'text', ignoreEvent: !o.ev, attrs: { x, y, text: String(text), align: o.align || 'left', baseline: o.base || 'bottom' },
    styles: { style: o.border ? 'stroke_fill' : 'fill', color: o.color || '#e4dfd5', size: o.size || 12, weight: o.weight || 'normal', backgroundColor: o.bg || 'transparent', borderColor: o.border || 'transparent', borderSize: o.border ? 1 : 0, borderRadius: o.r ?? 3, paddingLeft: o.bg ? (o.pad ?? 6) : 0, paddingRight: o.bg ? (o.pad ?? 6) : 0, paddingTop: o.bg ? (o.padY ?? 3) : 0, paddingBottom: o.bg ? (o.padY ?? 3) : 0 },
  });
  const dash = (k, size = 1) => ({ color: k, style: 'dashed', dashedValue: [4, 4], size });
  const far = (a, b, d = 5000) => { const dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1; return { x: a.x + dx / l * d, y: a.y + dy / l * d }; };
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const N = v => fmtL(v, C.sym);
  const bars = (a, b, bs) => Math.round(Math.abs(b.x - a.x) / (bs?.bar || 6));
  const dur = n => { const m = n * IVMS[C.iv] / 6e4; return m >= 1440 ? `${(m / 1440).toFixed(m % 1440 ? 1 : 0)} 天` : m >= 60 ? `${(m / 60).toFixed(m % 60 ? 1 : 0)} 小時` : `${m} 分`; };
  const peak = (c, i) => { const p = c[i - 1] || c[i + 1]; return p ? c[i].y <= p.y : true; };
  const data = () => C.chart.getDataList();
  const idx = (xA, x) => xA.convertFromPixel(x);

  // ---- 線條 ----
  R('infoLine', 3, ({ c, o, bs }) => {
    if (c.length < 2) return [];
    const [a, b] = c, [pa, pb] = o.points, d = pb.value - pa.value, deg = Math.atan2(a.y - b.y, b.x - a.x) * 180 / Math.PI;
    return [ln([a, b]), tx(b.x + 8, b.y, `${d >= 0 ? '+' : ''}${N(d)}（${sg(d / pa.value * 100)}%）`, { bg: 'rgba(20,20,22,.9)', base: 'middle', border: '#3a3a40' }),
      tx(b.x + 8, b.y + 22, `${bars(a, b, bs)} 根 · ${dur(bars(a, b, bs))} · ${deg.toFixed(1)}°`, { bg: 'rgba(20,20,22,.9)', base: 'middle', border: '#3a3a40', color: '#b5b0a6' })];
  });
  R('angleLine', 3, ({ c, k }) => {
    if (c.length < 2) return [];
    const [a, b] = c, ang = Math.atan2(b.y - a.y, b.x - a.x), deg = -ang * 180 / Math.PI;
    return [ln([a, b]), ln([a, { x: a.x + 70, y: a.y }], dash(k)), { type: 'arc', ignoreEvent: true, attrs: { x: a.x, y: a.y, r: 34, startAngle: Math.min(0, ang), endAngle: Math.max(0, ang) }, styles: { color: k } },
      tx(a.x + 40, a.y + (deg >= 0 ? -6 : 16), `${deg.toFixed(1)}°`, { color: k })];
  });
  R('crossLine', 2, ({ c, bd }) => c.length ? [lns([[{ x: 0, y: c[0].y }, { x: bd.width, y: c[0].y }], [{ x: c[0].x, y: 0 }, { x: c[0].x, y: bd.height }]])] : []);
  R('regTrend', 3, ({ c, k, xA, yA }) => {
    if (c.length < 2) return [];
    const L = data(), i1 = Math.max(0, Math.min(idx(xA, c[0].x), idx(xA, c[1].x))), i2 = Math.min(L.length - 1, Math.max(idx(xA, c[0].x), idx(xA, c[1].x))), n = i2 - i1 + 1;
    if (n < 3) return [ln(c)];
    let sx = 0, sy = 0, sxy = 0, sxx = 0;
    for (let i = 0; i < n; i++) { const y = L[i1 + i].close; sx += i; sy += y; sxy += i * y; sxx += i * i; }
    const sl = (n * sxy - sx * sy) / (n * sxx - sx * sx || 1), ic = (sy - sl * sx) / n;
    let ss = 0; for (let i = 0; i < n; i++) ss += (L[i1 + i].close - (ic + sl * i)) ** 2;
    const sd = Math.sqrt(ss / n) * 2, P = (i, off) => ({ x: xA.convertToPixel(i1 + i), y: yA.convertToPixel(ic + sl * i + off) });
    const up = [P(0, sd), P(n - 1, sd)], lo = [P(0, -sd), P(n - 1, -sd)];
    return [pg([up[0], up[1], lo[1], lo[0]], rgba(k, .08)), ln([P(0, 0), P(n - 1, 0)], dash(k)), ln(up), ln(lo)];
  });
  R('flatTB', 4, ({ c, k }) => {
    if (c.length < 3) return c.length > 1 ? [ln(c)] : [];
    const [a, b, d] = c, f1 = { x: a.x, y: d.y }, f2 = { x: b.x, y: d.y };
    return [pg([a, b, f2, f1], rgba(k, .1)), ln([a, b]), ln([f1, f2])];
  });
  R('disjoint', 4, ({ c, k }) => {
    if (c.length < 3) return c.length > 1 ? [ln(c)] : [];
    const [a, b, d] = c, e = { x: b.x, y: d.y - (b.y - a.y) };
    return [pg([a, b, e, d], rgba(k, .1)), ln([a, b]), ln([d, e])];
  });
  const fork = kind => ({ c, k }) => {
    if (c.length < 3) return c.length > 1 ? [ln(c)] : [];
    const [a, b, d] = c, m = mid(b, d);
    const o = kind === 'schiff' ? { x: a.x, y: (a.y + b.y) / 2 } : kind === 'mod' ? mid(a, b) : a;
    const dir = { x: m.x - o.x, y: m.y - o.y }, ex = p => far(p, { x: p.x + dir.x, y: p.y + dir.y });
    const out = [pg([b, ex(b), ex(d), d], rgba(k, .07)), ln([o, ex(m)]), ln([b, ex(b)]), ln([d, ex(d)]), ln([b, d]), ln([a, o], dash(k))];
    if (kind === 'inside') for (const p of [mid(b, m), mid(m, d)]) out.push(ln([p, ex(p)], dash(k)));
    return out;
  };
  R('pfAndrews', 4, fork('andrews')); R('pfSchiff', 4, fork('schiff')); R('pfMod', 4, fork('mod')); R('pfInside', 4, fork('inside'));

  // ---- 斐波那契、江恩 ----
  // 斐波那契回撤（照數據獵手）：只畫在兩點之間的框裡、層與層之間上色、斜虛線連兩點、數字標在框左邊
  // 第 1 點＝1、第 2 點＝0（從高點拉到低點：上面是 1）
  const FIBR = [[1, '#787b86'], [.786, '#22b8cf'], [.618, '#26a69a'], [.5, '#4caf50'], [.382, '#ff9800'], [0, '#787b86']];
  R('fibonacciLine', 3, ({ c, o, yA }) => {
    if (c.length < 2) return [];
    const [a, b] = c, [pa, pb] = o.points, xl = Math.min(a.x, b.x), xr = Math.max(a.x, b.x, xl + 8);
    const V = l => pb.value + (pa.value - pb.value) * l, Y = l => yA.convertToPixel(V(l)), out = [];
    for (let i = 0; i < FIBR.length - 1; i++) {
      const y1 = Y(FIBR[i][0]), y2 = Y(FIBR[i + 1][0]);
      out.push(pg([{ x: xl, y: y1 }, { x: xr, y: y1 }, { x: xr, y: y2 }, { x: xl, y: y2 }], rgba(FIBR[i][1], .17), null, true));
    }
    for (const [l, col] of FIBR) {
      const y = Y(l);
      out.push(ln([{ x: xl, y }, { x: xr, y }], { color: col, size: 1.5, style: 'solid' }), tx(xl - 6, y, `${l} (${N(V(l)).replace(/,/g, '')})`, { color: col, align: 'right', base: 'middle', size: 12 }));
    }
    out.push(ln([a, b], { color: 'rgba(214,214,214,.7)', size: 1.5, style: 'dashed', dashedValue: [5, 5] }));
    return out;
  });
  R('fibExt', 4, ({ c, o, k, yA }) => {
    if (c.length < 3) return c.length > 1 ? [ln(c, dash(k))] : [];
    const [pa, pb, pc] = o.points, d = pb.value - pa.value, x1 = c[2].x, x2 = x1 + Math.max(140, Math.abs(c[1].x - c[0].x));
    const LV = [0, .236, .382, .5, .618, .786, 1, 1.272, 1.618, 2, 2.618], out = [ln(c, dash(k))];
    LV.forEach((l, i) => { const v = pc.value + d * l, y = yA.convertToPixel(v); out.push(ln([{ x: x1, y }, { x: x2, y }], { color: FIBC[i], size: 1 }), tx(x1 - 4, y, `${l} (${N(v)})`, { color: FIBC[i], align: 'right', base: 'middle' })); });
    return out;
  });
  R('fibChan', 4, ({ c }) => {
    if (c.length < 3) return c.length > 1 ? [ln(c)] : [];
    const [a, b, p] = c, dy = p.y - (a.y + (b.y - a.y) * (p.x - a.x) / ((b.x - a.x) || 1)), out = [];
    [0, .382, .5, .618, 1, 1.618, 2.618].forEach((l, i) => { const s = { x: a.x, y: a.y + dy * l }, e = { x: b.x, y: b.y + dy * l }; out.push(ln([s, far(s, e)], { color: FIBC[i + 1] }), tx(s.x - 4, s.y, String(l), { color: FIBC[i + 1], align: 'right', base: 'middle' })); });
    return out;
  });
  R('fibTime', 3, ({ c, bd }) => {
    if (c.length < 2) return [];
    const d = c[1].x - c[0].x, out = [];
    [0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89].forEach((n, i) => { const x = c[0].x + d * n; if (Math.abs(d) < 1 || x < -50 || x > bd.width + 50) return; out.push(ln([{ x, y: 0 }, { x, y: bd.height }], { color: FIBC[i % FIBC.length] }), tx(x + 4, 16, String(n), { color: FIBC[i % FIBC.length] })); });
    return out;
  });
  R('fibFan', 3, ({ c, k }) => {
    if (c.length < 2) return [];
    const [a, b] = c, out = [ln([a, b], dash(k))];
    [0, .25, .382, .5, .618, .75, 1].forEach((l, i) => { const p = { x: b.x, y: b.y + (a.y - b.y) * l }; out.push(ln([a, far(a, p)], { color: FIBC[i] }), tx(b.x + 4, p.y, String(l), { color: FIBC[i], base: 'middle' })); });
    return out;
  });
  R('fibCircle', 3, ({ c, k }) => {
    if (c.length < 2) return [];
    const [a, b] = c, r0 = Math.hypot(b.x - a.x, b.y - a.y), out = [ln([a, b], dash(k))];
    [.236, .382, .5, .618, .786, 1, 1.618].forEach((l, i) => out.push({ type: 'circle', ignoreEvent: true, attrs: { x: a.x, y: a.y, r: r0 * l }, styles: { style: 'stroke', borderColor: FIBC[i + 1], borderSize: 1, color: 'transparent' } }));
    return out;
  });
  R('fibArc', 3, ({ c, k }) => {
    if (c.length < 2) return [];
    const [a, b] = c, r0 = Math.hypot(b.x - a.x, b.y - a.y), upper = b.y < a.y, out = [ln([a, b], dash(k))];
    [.382, .5, .618, 1].forEach((l, i) => out.push({ type: 'arc', ignoreEvent: true, attrs: { x: a.x, y: a.y, r: r0 * l, startAngle: upper ? Math.PI : 0, endAngle: upper ? Math.PI * 2 : Math.PI }, styles: { color: FIBC[i + 2] } }));
    return out;
  });
  R('fibSpiral', 3, ({ c }) => {
    if (c.length < 2) return [];
    const [a, b] = c, r0 = Math.hypot(b.x - a.x, b.y - a.y), a0 = Math.atan2(b.y - a.y, b.x - a.x), phi = 1.618034, pts = [];
    for (let t = -6 * Math.PI; t <= 1.2 * Math.PI; t += 0.08) { const r = r0 * Math.pow(phi, t / (Math.PI / 2)); pts.push({ x: a.x + r * Math.cos(a0 + t), y: a.y + r * Math.sin(a0 + t) }); }
    return [ln(pts), ln([a, b])];
  });
  const grid = (a, b, LV, k, labels) => {
    const out = [pg([a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }], rgba(k, .05), k)];
    LV.forEach(l => { const x = a.x + (b.x - a.x) * l, y = a.y + (b.y - a.y) * l; out.push(lns([[{ x, y: a.y }, { x, y: b.y }], [{ x: a.x, y }, { x: b.x, y }]], { color: rgba(k, .55), size: 1 })); if (labels) out.push(tx(x, Math.max(a.y, b.y) + 14, String(l), { color: '#8e8a82', align: 'center' }), tx(Math.min(a.x, b.x) - 4, y, String(l), { color: '#8e8a82', align: 'right', base: 'middle' })); });
    return out;
  };
  R('gannBox', 3, ({ c, k }) => c.length < 2 ? [] : [...grid(c[0], c[1], [.25, .382, .5, .618, .75], k, true), ln([c[0], c[1]], dash(k)), ln([{ x: c[0].x, y: c[1].y }, { x: c[1].x, y: c[0].y }], dash(k))]);
  R('gannSquare', 3, ({ c, k }) => {
    if (c.length < 2) return [];
    const [a, b0] = c, s = Math.max(Math.abs(b0.x - a.x), Math.abs(b0.y - a.y)), b = { x: a.x + Math.sign(b0.x - a.x || 1) * s, y: a.y + Math.sign(b0.y - a.y || 1) * s };
    const out = grid(a, b, [1 / 3, .5, 2 / 3], k, false);
    out.push(ln([a, b]), ln([{ x: a.x, y: b.y }, { x: b.x, y: a.y }]));
    for (const l of [1 / 3, 2 / 3]) out.push(ln([a, { x: b.x, y: a.y + (b.y - a.y) * l }], dash(k)), ln([a, { x: a.x + (b.x - a.x) * l, y: b.y }], dash(k)));
    return out;
  });
  R('gannFan', 3, ({ c }) => {
    if (c.length < 2) return [];
    const [a, b] = c, dx = b.x - a.x, dy = b.y - a.y, out = [];
    [[8, 1], [4, 1], [3, 1], [2, 1], [1, 1], [1, 2], [1, 3], [1, 4], [1, 8]].forEach(([p, t], i) => { const e = { x: a.x + dx, y: a.y + dy * p / t }; out.push(ln([a, far(a, e)], { color: FIBC[(i + 1) % FIBC.length] }), tx(e.x + 4, e.y, `${p}x${t}`, { color: FIBC[(i + 1) % FIBC.length], base: 'middle' })); });
    return out;
  });

  // ---- 形態、波浪、週期 ----
  const ratio = (P, i, j, m, n) => { const r = Math.abs(P[j].value - P[i].value) / (Math.abs(P[n].value - P[m].value) || 1e-12); return r.toFixed(3); };
  const tag = (c, i, t, k, circle) => tx(c[i].x, c[i].y + (peak(c, i) ? -8 : 8), t, { color: circle ? '#fff' : k, align: 'center', base: peak(c, i) ? 'bottom' : 'top', bg: circle ? rgba(k, .85) : '', r: circle ? 9 : 3, pad: circle ? 5 : 0, padY: circle ? 2 : 0, weight: 'bold' });
  const pat = (labels, opt = {}) => ({ c, o, k }) => {
    if (c.length < 2) return [];
    const out = [];
    for (const [i, j, m] of opt.fill || []) if (c[m]) out.push(pg([c[i], c[j], c[m]], rgba(k, .12)));
    out.push(ln(c, opt.waves ? { color: k, size: 1.5 } : undefined));
    for (const [i, j, t] of opt.dash || []) if (c[j]) { const p = mid(c[i], c[j]); out.push(ln([c[i], c[j]], dash(k)), tx(p.x, p.y, t(o.points), { color: '#e4dfd5', align: 'center', base: 'middle', bg: 'rgba(20,20,22,.85)' })); }
    if (opt.neck && c[opt.neck[1]]) { const [p, q] = [c[opt.neck[0]], c[opt.neck[1]]]; out.push(ln([far(q, p), far(p, q)], dash(k))); }
    if (opt.tri && c[3]) out.push(ln([c[0], far(c[0], c[2])], dash(k)), ln([c[1], far(c[1], c[3])], dash(k)));
    c.forEach((_, i) => labels[i] && out.push(tag(c, i, labels[i], k, opt.waves)));
    return out;
  };
  R('xabcd', 6, pat(['X', 'A', 'B', 'C', 'D'], { fill: [[0, 1, 2], [2, 3, 4]], dash: [[0, 2, P => ratio(P, 1, 2, 0, 1)], [1, 3, P => ratio(P, 2, 3, 1, 2)], [2, 4, P => ratio(P, 3, 4, 2, 3)], [0, 4, P => ratio(P, 1, 4, 0, 1)]] }));
  R('cypher', 6, pat(['X', 'A', 'B', 'C', 'D'], { fill: [[0, 1, 2], [2, 3, 4]], dash: [[0, 2, P => ratio(P, 1, 2, 0, 1)], [1, 3, P => ratio(P, 0, 3, 0, 1)], [2, 4, P => ratio(P, 3, 4, 0, 3)]] }));
  R('abcd', 5, pat(['A', 'B', 'C', 'D'], { dash: [[0, 2, P => ratio(P, 1, 2, 0, 1)], [1, 3, P => ratio(P, 2, 3, 1, 2)]] }));
  R('hs', 8, pat(['', '左肩', '', '頭', '', '右肩', ''], { fill: [[0, 1, 2], [2, 3, 4], [4, 5, 6]], neck: [2, 4] }));
  R('triPat', 5, pat(['A', 'B', 'C', 'D'], { tri: 1, fill: [[0, 1, 2], [1, 2, 3]] }));
  R('threeDrives', 8, pat(['', '1', '', '2', '', '3', ''], { fill: [[0, 1, 2], [2, 3, 4], [4, 5, 6]] }));
  R('ewImpulse', 7, pat(['0', '1', '2', '3', '4', '5'], { waves: 1 }));
  R('ewCorr', 5, pat(['0', 'A', 'B', 'C'], { waves: 1 }));
  R('ewTri', 7, pat(['0', 'A', 'B', 'C', 'D', 'E'], { waves: 1 }));
  R('ewDouble', 5, pat(['0', 'W', 'X', 'Y'], { waves: 1 }));
  R('ewTriple', 7, pat(['0', 'W', 'X', 'Y', 'X', 'Z'], { waves: 1 }));
  R('cycleLines', 3, ({ c, bd }) => {
    if (c.length < 2) return [];
    const d = Math.abs(c[1].x - c[0].x), x0 = Math.min(c[0].x, c[1].x), L = [];
    if (d < 3) return [];
    for (let x = x0; x <= bd.width + d; x += d) L.push([{ x, y: 0 }, { x, y: bd.height }]);
    return [lns(L)];
  });
  R('timeCycles', 3, ({ c, k, bd }) => {
    if (c.length < 2) return [];
    const d = Math.abs(c[1].x - c[0].x), x0 = Math.min(c[0].x, c[1].x), y = c[0].y, out = [];
    if (d < 4) return [];
    for (let x = x0; x <= bd.width; x += d) out.push({ type: 'arc', ignoreEvent: true, attrs: { x: x + d / 2, y, r: d / 2, startAngle: Math.PI, endAngle: Math.PI * 2 }, styles: { color: k } });
    out.push(ln([{ x: x0, y }, { x: bd.width, y }], dash(k)));
    return out;
  });
  R('sineLine', 3, ({ c, bd }) => {
    if (c.length < 2) return [];
    const [a, b] = c, hp = Math.abs(b.x - a.x) || 1, amp = (a.y - b.y) / 2, my = (a.y + b.y) / 2, pts = [];
    for (let x = Math.min(a.x, b.x) - hp * 2; x <= bd.width; x += 3) pts.push({ x, y: my + amp * Math.cos(Math.PI * (x - a.x) / hp) });
    return [ln(pts)];
  });

  // ---- 預測、成交量、測量 ----
  R('posSeed', 2, ({ c, o }) => c.length ? [tx(c[0].x, c[0].y, o.extendData === 'S' ? '空' : '多', { bg: o.extendData === 'S' ? '#f6465d' : '#2ebd85', align: 'center', base: 'middle' })] : []);
  R('forecast', 3, ({ c, o, bs }) => {
    if (c.length < 2) return [];
    const [a, b] = c, [pa, pb] = o.points, d = pb.value - pa.value, up = d >= 0, col = up ? '#2ebd85' : '#f6465d';
    return [ln([a, b], { color: col, size: 2 }), ln([a, { x: b.x, y: a.y }], dash('#8e8a82')), { type: 'circle', ignoreEvent: true, attrs: { x: b.x, y: b.y, r: 4 }, styles: { style: 'fill', color: col } },
      tx(b.x, b.y + (up ? -10 : 10), `${up ? '+' : ''}${N(d)}（${sg(d / pa.value * 100)}%）· ${bars(a, b, bs)} 根`, { bg: col, color: '#fff', align: 'center', base: up ? 'bottom' : 'top' })];
  });
  R('avwap', 2, ({ c, k, xA, yA }) => {
    if (!c.length) return [];
    const L = data(), i0 = Math.max(0, idx(xA, c[0].x)), pts = [];
    let pv = 0, vv = 0;
    for (let i = i0; i < L.length; i++) { const d = L[i], tp = (d.high + d.low + d.close) / 3; pv += tp * (d.volume || 0); vv += d.volume || 0; if (vv) pts.push({ x: xA.convertToPixel(i), y: yA.convertToPixel(pv / vv) }); }
    if (pts.length < 2) return [];
    const e = pts[pts.length - 1];
    return [ln(pts, { color: k, size: 2 }), tx(e.x + 6, e.y, `VWAP ${N(pv / vv)}`, { bg: k, color: '#fff', base: 'middle' })];
  });
  R('vpFixed', 3, ({ c, k, xA, yA }) => {
    if (c.length < 2) return [];
    const L = data(), i1 = Math.max(0, Math.min(idx(xA, c[0].x), idx(xA, c[1].x))), i2 = Math.min(L.length - 1, Math.max(idx(xA, c[0].x), idx(xA, c[1].x)));
    if (i2 - i1 < 1) return [];
    let hi = -Infinity, lo = Infinity;
    for (let i = i1; i <= i2; i++) { hi = Math.max(hi, L[i].high); lo = Math.min(lo, L[i].low); }
    const nb = 24, step = (hi - lo) / nb || 1, up = new Array(nb).fill(0), dn = new Array(nb).fill(0);
    for (let i = i1; i <= i2; i++) {
      const d = L[i], a = Math.max(0, Math.floor((d.low - lo) / step)), b = Math.min(nb - 1, Math.floor((d.high - lo) / step)), share = (d.volume || 0) / (b - a + 1);
      for (let j = a; j <= b; j++) (d.close >= d.open ? up : dn)[j] += share;
    }
    const tot = up.map((u, j) => u + dn[j]), mx = Math.max(...tot) || 1, poc = tot.indexOf(mx);
    const x1 = xA.convertToPixel(i1), x2 = xA.convertToPixel(i2), W = Math.max(40, (x2 - x1) * .35), out = [pg([{ x: x1, y: yA.convertToPixel(hi) }, { x: x2, y: yA.convertToPixel(hi) }, { x: x2, y: yA.convertToPixel(lo) }, { x: x1, y: yA.convertToPixel(lo) }], rgba(k, .04), rgba(k, .5))];
    for (let j = 0; j < nb; j++) {
      const y1 = yA.convertToPixel(lo + step * (j + 1)) + 1, y2 = yA.convertToPixel(lo + step * j) - 1, wu = up[j] / mx * W, wd = dn[j] / mx * W;
      if (y2 <= y1) continue;
      out.push(pg([{ x: x1, y: y1 }, { x: x1 + wu, y: y1 }, { x: x1 + wu, y: y2 }, { x: x1, y: y2 }], 'rgba(46,189,133,.45)'), pg([{ x: x1 + wu, y: y1 }, { x: x1 + wu + wd, y: y1 }, { x: x1 + wu + wd, y: y2 }, { x: x1 + wu, y: y2 }], 'rgba(246,70,93,.45)'));
    }
    const py = yA.convertToPixel(lo + step * (poc + .5));
    out.push(ln([{ x: x1, y: py }, { x: x2, y: py }], { color: '#f7a600', size: 1 }), tx(x2 + 4, py, `POC ${N(lo + step * (poc + .5))}`, { color: '#f7a600', base: 'middle' }));
    return out;
  });
  R('priceRange', 3, ({ c, o, k }) => {
    if (c.length < 2) return [];
    const [a, b] = c, [pa, pb] = o.points, d = pb.value - pa.value, up = d >= 0, mx = (a.x + b.x) / 2, col = up ? '46,189,133' : '246,70,93';
    return [pg([{ x: a.x, y: a.y }, { x: b.x, y: a.y }, { x: b.x, y: b.y }, { x: a.x, y: b.y }], `rgba(${col},.12)`), lns([[{ x: a.x, y: a.y }, { x: b.x, y: a.y }], [{ x: a.x, y: b.y }, { x: b.x, y: b.y }]], { color: `rgb(${col})` }),
      ln([{ x: mx, y: a.y }, { x: mx, y: b.y }], { color: `rgb(${col})` }), pg([{ x: mx, y: b.y }, { x: mx - 5, y: b.y + (up ? 8 : -8) }, { x: mx + 5, y: b.y + (up ? 8 : -8) }], `rgb(${col})`),
      tx(mx, b.y + (up ? -8 : 8), `${up ? '+' : ''}${N(d)}（${sg(d / pa.value * 100)}%）`, { bg: `rgba(${col},.95)`, color: '#fff', align: 'center', base: up ? 'bottom' : 'top' })];
  });
  R('dateRange', 3, ({ c, k, bs, xA }) => {
    if (c.length < 2) return [];
    const [a, b] = c, n = bars(a, b, bs), my = (a.y + b.y) / 2, L = data();
    let vol = 0; const i1 = Math.max(0, Math.min(idx(xA, a.x), idx(xA, b.x))), i2 = Math.min(L.length - 1, Math.max(idx(xA, a.x), idx(xA, b.x)));
    for (let i = i1; i <= i2; i++) vol += L[i]?.volume || 0;
    const dir = b.x >= a.x ? 1 : -1;
    return [pg([{ x: a.x, y: a.y }, { x: b.x, y: a.y }, { x: b.x, y: b.y }, { x: a.x, y: b.y }], rgba(k, .12)), lns([[{ x: a.x, y: a.y }, { x: a.x, y: b.y }], [{ x: b.x, y: a.y }, { x: b.x, y: b.y }]]),
      ln([{ x: a.x, y: my }, { x: b.x, y: my }]), pg([{ x: b.x, y: my }, { x: b.x - 8 * dir, y: my - 5 }, { x: b.x - 8 * dir, y: my + 5 }], k),
      tx((a.x + b.x) / 2, Math.max(a.y, b.y) + 8, `${n} 根 · ${dur(n)} · 量 ${fmtV(vol)}`, { bg: rgba(k, .95), color: '#fff', align: 'center', base: 'top' })];
  });

  // ---- 筆刷、箭頭、形狀 ----
  R('brush', 2, ({ c, o, k }) => c.length > 1 ? [ln(c, o.extendData === 'hl' ? { color: rgba(k, .35), size: 12 } : { color: k })] : [], { needDefaultPointFigure: false });
  const head = (a, b, s = 12) => { const ang = Math.atan2(b.y - a.y, b.x - a.x); return [b, { x: b.x - s * Math.cos(ang - .45), y: b.y - s * Math.sin(ang - .45) }, { x: b.x - s * Math.cos(ang + .45), y: b.y - s * Math.sin(ang + .45) }]; };
  R('arrowLine', 3, ({ c, k }) => c.length < 2 ? [] : [ln(c), pg(head(c[0], c[1]), k)]);
  R('arrowMarker', 3, ({ c, k }) => {
    if (c.length < 2) return [];
    const [a, b] = c, ang = Math.atan2(b.y - a.y, b.x - a.x), w = 5, h = 18, nx = -Math.sin(ang), ny = Math.cos(ang), bx = b.x - h * Math.cos(ang), by = b.y - h * Math.sin(ang);
    return [pg([{ x: a.x + nx * w, y: a.y + ny * w }, { x: bx + nx * w, y: by + ny * w }, { x: bx + nx * w * 2.4, y: by + ny * w * 2.4 }, b, { x: bx - nx * w * 2.4, y: by - ny * w * 2.4 }, { x: bx - nx * w, y: by - ny * w }, { x: a.x - nx * w, y: a.y - ny * w }], rgba(k, .85), k, true)];
  });
  const vArrow = up => ({ c }) => {
    if (!c.length) return [];
    const { x, y } = c[0], s = up ? 1 : -1, col = up ? '#2ebd85' : '#f6465d';
    return [pg([{ x, y }, { x: x + 9, y: y + 11 * s }, { x: x + 4, y: y + 11 * s }, { x: x + 4, y: y + 28 * s }, { x: x - 4, y: y + 28 * s }, { x: x - 4, y: y + 11 * s }, { x: x - 9, y: y + 11 * s }], col, col, true)];
  };
  R('arrowUp', 2, vArrow(true)); R('arrowDown', 2, vArrow(false));
  R('rotRect', 4, ({ c, k }) => {
    if (c.length < 3) return c.length > 1 ? [ln(c)] : [];
    const [a, b, p] = c, dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1, nx = -dy / l, ny = dx / l, d = (p.x - b.x) * nx + (p.y - b.y) * ny;
    return [pg([a, b, { x: b.x + nx * d, y: b.y + ny * d }, { x: a.x + nx * d, y: a.y + ny * d }], rgba(k, .12), k, true)];
  });
  R('circle', 3, ({ c, k }) => c.length < 2 ? [] : [{ type: 'circle', attrs: { x: c[0].x, y: c[0].y, r: Math.hypot(c[1].x - c[0].x, c[1].y - c[0].y) }, styles: { style: 'stroke_fill', color: rgba(k, .12), borderColor: k, borderSize: 1 } }]);
  R('ellipse', 3, ({ c, k }) => {
    if (c.length < 2) return [];
    const [a, b] = c, rx = Math.abs(b.x - a.x), ry = Math.abs(b.y - a.y), pts = [];
    for (let t = 0; t < Math.PI * 2; t += Math.PI / 36) pts.push({ x: a.x + rx * Math.cos(t), y: a.y + ry * Math.sin(t) });
    return [pg(pts, rgba(k, .12), k, true)];
  });
  R('triangle', 4, ({ c, k }) => c.length < 3 ? (c.length > 1 ? [ln(c)] : []) : [pg(c, rgba(k, .12), k, true)]);
  const bez = (a, q, b, q2) => { const pts = []; for (let t = 0; t <= 1.0001; t += 1 / 40) { const u = 1 - t; pts.push(q2 ? { x: u * u * u * a.x + 3 * u * u * t * q.x + 3 * u * t * t * q2.x + t * t * t * b.x, y: u * u * u * a.y + 3 * u * u * t * q.y + 3 * u * t * t * q2.y + t * t * t * b.y } : { x: u * u * a.x + 2 * u * t * q.x + t * t * b.x, y: u * u * a.y + 2 * u * t * q.y + t * t * b.y }); } return pts; };
  const thru = (a, p, b) => ({ x: 2 * p.x - (a.x + b.x) / 2, y: 2 * p.y - (a.y + b.y) / 2 });  // 讓曲線經過第三點
  R('arcShape', 4, ({ c, k }) => c.length < 3 ? (c.length > 1 ? [ln(c)] : []) : [pg(bez(c[0], thru(c[0], c[2], c[1]), c[1]), rgba(k, .12), k, true)]);
  R('curve', 4, ({ c }) => c.length < 3 ? (c.length > 1 ? [ln(c)] : []) : [ln(bez(c[0], thru(c[0], c[2], c[1]), c[1]))]);
  R('dcurve', 4, ({ c }) => { if (c.length < 3) return c.length > 1 ? [ln(c)] : []; const [a, b, p] = c, m = mid(a, b); return [ln(bez(a, p, b, { x: 2 * m.x - p.x, y: 2 * m.y - p.y }))]; });

  // ---- 文字、註解、圖示 ----
  const box = (x, y, t, k, base = 'bottom', align = 'left') => tx(x, y, t, { bg: 'rgba(20,20,22,.92)', border: k, color: '#ece8df', size: 13, base, align, pad: 8, padY: 5, ev: true });
  R('noteBox', 2, ({ c, o, k }) => c.length ? [{ type: 'circle', ignoreEvent: true, attrs: { x: c[0].x, y: c[0].y, r: 3 }, styles: { style: 'fill', color: k } }, box(c[0].x + 6, c[0].y - 6, o.extendData || '註記', k)] : []);
  R('pin', 2, ({ c, o, k }) => {
    if (!c.length) return [];
    const { x, y } = c[0];
    return [pg([{ x, y }, { x: x - 7, y: y - 14 }, { x: x + 7, y: y - 14 }], k), { type: 'circle', attrs: { x, y: y - 18, r: 8 }, styles: { style: 'fill', color: k } }, { type: 'circle', ignoreEvent: true, attrs: { x, y: y - 18, r: 3 }, styles: { style: 'fill', color: '#fff' } },
      ...(o.extendData ? [box(x, y - 30, o.extendData, k, 'bottom', 'center')] : [])];
  });
  R('callout', 3, ({ c, o, k }) => c.length < 2 ? [] : [ln([c[0], c[1]], { color: k }), { type: 'circle', ignoreEvent: true, attrs: { x: c[0].x, y: c[0].y, r: 3 }, styles: { style: 'fill', color: k } }, box(c[1].x, c[1].y, o.extendData || '標註', k, 'middle', c[1].x >= c[0].x ? 'left' : 'right')]);
  R('priceNote', 3, ({ c, o, k }) => c.length < 2 ? [] : [ln([c[0], c[1]], dash(k)), { type: 'circle', ignoreEvent: true, attrs: { x: c[0].x, y: c[0].y, r: 3 }, styles: { style: 'fill', color: k } }, tx(c[1].x, c[1].y, N(o.points[0].value), { bg: k, color: '#fff', base: 'middle', align: c[1].x >= c[0].x ? 'left' : 'right', ev: true })]);
  R('signpost', 2, ({ c, o, k, bd }) => {
    if (!c.length) return [];
    const { x, y } = c[0], top = Math.max(24, y - 60);
    return [ln([{ x, y }, { x, y: top }], { color: k }), { type: 'circle', ignoreEvent: true, attrs: { x, y, r: 3 }, styles: { style: 'fill', color: k } }, tx(x, top, o.extendData || '路標', { bg: k, color: '#fff', align: 'center', base: 'bottom', ev: true })];
  });
  R('flagMark', 2, ({ c, k }) => c.length ? [ln([c[0], { x: c[0].x, y: c[0].y - 26 }], { color: k, size: 2 }), pg([{ x: c[0].x, y: c[0].y - 26 }, { x: c[0].x + 16, y: c[0].y - 21 }, { x: c[0].x, y: c[0].y - 15 }], k, k, true)] : []);
  R('emoji', 2, ({ c, o }) => c.length ? [tx(c[0].x, c[0].y, o.extendData || '⭐', { size: 26, align: 'center', base: 'middle', ev: true })] : []);
  // 新聞標記（系統用，畫在 K 線區底部）
  R('newsMark', 2, ({ c, o, bd }) => c.length ? [{ type: 'circle', attrs: { x: c[0].x, y: bd.height - 26, r: 9 }, styles: { style: 'stroke_fill', color: '#5b3fa8', borderColor: '#8b6be0', borderSize: 1 } }, tx(c[0].x, bd.height - 26, '新', { size: 10, color: '#fff', align: 'center', base: 'middle' })] : [], { needDefaultPointFigure: false, needDefaultXAxisFigure: false, needDefaultYAxisFigure: false });
}

const ICONS = new Set('$pac 0xbtc 1inch 2give aave abt act actn ada add adx ae aeon aeur agi agrs aion algo amb amp ampl ankr ant ape apex appc ardr arg ark arn arnx ary ast atlas atm atom audr aury auto avax aywa bab bal band bat bay bcbc bcc bcd bch bcio bcn bco bcpt bdl beam bela bix blcn blk block blz bnb bnt bnty booty bos bpt bq brd bsd bsv btc btcd btch btcp btcz btdx btg btm bts btt btx burst bze call cc cdn cdt cenz chain chat chips chsb chz cix clam cloak cmm cmt cnd cnx cny cob colx comp coqui cred crpt crv crw cs ctr ctxc cvc d dai dash dat data dbc dcn dcr deez dent dew dgb dgd dlt dnt dock doge dot drgn drop dta dth dtr ebst eca edg edo edoge ela elec elf elix ella emb emc emc2 eng enj entrp eon eop eos eqli equa etc eth ethos etn etp eur evx exmo exp fair fct fida fil fjc fldc flo flux fsn ftc fuel fun game gas gbp gbx gbyte generic gin glxt gmr gmt gno gnt gold grc grin grs grt gsc gto gup gusd gvt gxs gzr hight hns hodl hot hpb hsr ht html huc husd hush icn icp icx ignis ilk ink ins ion iop iost iotx iq itc jnt jpy kcs kin klown kmd knc krb ksm lbc lend leo link lkk loom lpt lrc lsk ltc lun maid mana matic max mcap mco mda mds med meetone mft miota mith mkr mln mnx mnz moac mod mona msr mth mtl music mzc nano nas nav ncash ndz nebl neo neos neu nexo ngc nio nkn nlc2 nlg nmc nmr npxs ntbc nuls nxs nxt oax ok omg omni one ong ont oot ost ox oxt oxy part pasc pasl pax paxg pay payx pink pirl pivx plr poa poe polis poly pot powr ppc ppp ppt pre prl pungo pura qash qiwi qlc qnt qrl qsp qtum r rads rap ray rcn rdd rdn ren rep repv2 req rhoc ric rise rlc rpx rub rvn ryo safe safemoon sai salt san sand sbd sberbank sc ser shift sib sin skl sky slr sls smart sngls snm snt snx soc sol spacehbit spank sphtx srn stak start steem storj storm stox stq strat stx sub sumo sushi sys taas tau tbx tel ten tern tgch theta tix tkn tks tnb tnc tnt tomo tpay trig trtl trx tusd tzc ubq uma uni unity usd usdc usdt utk veri vet via vib vibe vivo vrc vrsc vtc vtho wabi wan waves wax wbtc wgr wicc wings wpr wtc x xas xbc xbp xby xcp xdn xem xin xlm xmcc xmg xmo xmr xmy xp xpa xpm xpr xrp xsg xtz xuc xvc xvg xzc yfi yoyow zcl zec zel zen zest zil zilla zrx'.split(' '));
const CSET0 = { type: 'candle_solid', grid: true, hl: true, cd: true, fbar: true };
const C = {
  chart: null, eng: LS.get('hh_ceng', 'tv'), tvKey: '', sym: LS.get('hh_csym', 'BTCUSDT'), iv: LS.get('hh_civ', '1h'), ind: LS.get('hh_ind', ['VOLO']), on: [], ws: null, wsOk: false, demo: null, gen: 0,
  mk: 'mkt', cat: 'all', mtab: 'all', sel: {}, tool: '', mag: '', magSel: 'weak', stay: false, lock: false, hide: false, erase: false, evm: false, np: false, ilg: true,
  ids: new Set(), undo: [], redo: [], pal: new Set(), lp: {}, set: { ...CSET0, ...LS.get('hh_cset', {}) },
  pen: { color: '#2962ff', size: 1, dash: 'solid', ...LS.get('hh_pen', {}) }, cursor: LS.get('hh_cur', 'cross'), selOv: '',
};
C.sel.cur = C.cursor;
S.pal = LS.get('hh_pal', {});
if (!LS.get('hh_ind_v3', false)) { C.ind = ['VOLO', ...C.ind.filter(n => n !== 'VOL' && n !== 'VOLO')]; LS.set('hh_ind', C.ind); LS.set('hh_ind_v3', true); }
const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return 'Asia/Taipei'; } })();
const prec = sym => { const i = S.info[sym]; if (i) return i.p; const p = px(sym) || 1; return p >= 1000 ? 1 : p >= 100 ? 2 : p >= 1 ? 4 : Math.min(8, 3 - Math.floor(Math.log10(p))); };
const fmtN = (v, sym) => (+v).toFixed(prec(sym));
const fmtL = (v, sym) => { const p = prec(sym); return (+v).toLocaleString('en-US', { minimumFractionDigits: p, maximumFractionDigits: p }); };
const fmtV = v => { const a = Math.abs(v); return a >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : a >= 1e3 ? (v / 1e3).toFixed(2) + 'K' : (+v).toFixed(2); };
const hue = t => { let h = 0; for (const c of t) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
const UPC = '#2ebd85', DNC = '#f6465d';
function icon(sym) {
  const b = nm(sym).replace(/^1000+|^1M(?=[A-Z])/, ''), l = b.toLowerCase();
  const img = ICONS.has(l) ? `<img src="https://cdn.jsdelivr.net/npm/cryptocurrency-icons@0.18.1/svg/color/${esc(l)}.svg" alt="" loading="lazy" onerror="this.remove()">` : '';
  return `<span class="ico" style="background:hsl(${hue(b)},55%,62%)">${esc(b[0] || '?')}${img}</span>`;
}
function spk(c, w = 74, h = 30) {
  if (!c || c.length < 2) return '';
  const lo = Math.min(...c), hi = Math.max(...c), y = v => (h - 3 - (v - lo) / ((hi - lo) || 1) * (h - 6)).toFixed(1);
  const col = c[c.length - 1] >= c[0] ? UPC : DNC;
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${c.map((v, i) => `${(i / (c.length - 1) * w).toFixed(1)},${y(v)}`).join(' ')}" fill="none" stroke="${col}" stroke-width="1.5"/></svg>`;
}

const KSTY = () => ({
  grid: { show: C.set.grid, horizontal: { color: '#18181c' }, vertical: { color: '#18181c' } },
  candle: {
    type: C.set.type,
    bar: { upColor: UPC, downColor: DNC, noChangeColor: '#8e8a82', upBorderColor: UPC, downBorderColor: DNC, noChangeBorderColor: '#8e8a82', upWickColor: UPC, downWickColor: DNC, noChangeWickColor: '#8e8a82' },
    area: { lineColor: '#d6b25e', backgroundColor: [{ offset: 0, color: 'rgba(214,178,94,.02)' }, { offset: 1, color: 'rgba(214,178,94,.25)' }] },
    priceMark: { high: { show: C.set.hl, color: '#cfcac0' }, low: { show: C.set.hl, color: '#cfcac0' }, last: { upColor: UPC, downColor: DNC, noChangeColor: '#8e8a82', line: { style: 'dashed', dashedValue: [2, 3] } } },
    tooltip: {
      showRule: 'always', showType: 'standard', text: { size: 13, color: '#e4dfd5', marginLeft: 10, marginTop: 8 },
      custom: ({ current: k }) => {
        const ch = k.close - k.open, col = ch >= 0 ? UPC : DNC, f = (t, v) => ({ title: { text: t, color: col }, value: { text: fmtL(v, C.sym), color: col } });
        const d = C.chart?.getDataList(), last = d && d[d.length - 1];
        return [
          { title: { text: `${C.sym} · ${PSHORT[C.iv]}`, color: '#ece8df' }, value: '' },
          f('開=', k.open), f('高=', k.high), f('低=', k.low), f('收=', k.close),
          { title: '', value: { text: `${ch >= 0 ? '+' : ''}${fmtL(ch, C.sym)} (${sg(ch / k.open * 100)}%)`, color: col } },
          { title: { text: '成交量 ', color: '#ece8df' }, value: { text: fmtV(k.volume), color: '#ece8df' } },
          { title: '', value: { text: last ? `最新一根 ${mdhm(last.timestamp)} · ${DEMO ? '示範資料' : C.wsOk ? '連線中' : '未連線'}` : '', color: '#8e8a82' } },
        ];
      },
    },
  },
  indicator: { tooltip: { text: { size: 12, color: '#8e8a82', marginLeft: 10 } } },
  xAxis: { axisLine: { color: '#1d1d21' }, tickLine: { color: '#1d1d21' }, tickText: { color: '#8e8a82', size: 12 } },
  yAxis: { axisLine: { color: '#1d1d21' }, tickLine: { color: '#1d1d21' }, tickText: { color: '#cfcac0', size: 12 } },
  separator: { color: '#1d1d21' },
  crosshair: {
    show: C.cursor !== 'arrow',
    horizontal: { line: { show: C.cursor === 'cross', color: '#5d5a55' }, text: { backgroundColor: '#3a3a40', borderColor: '#3a3a40' } },
    vertical: { line: { show: C.cursor === 'cross', color: '#5d5a55' }, text: { backgroundColor: '#3a3a40', borderColor: '#3a3a40' } },
  },
});

// 自訂：疊在主圖底部的成交量、矩形、測量、多空倉位、文字
let REG = false;
function registerCustom() {
  if (REG) return; REG = true;
  const K = klinecharts;
  K.registerIndicator({
    name: 'VOLO', shortName: '', series: 'normal', zLevel: -1, figures: [], calcParams: [],
    calc: list => list.map(() => ({})),
    createTooltipDataSource: () => ({ name: '', calcParamsText: '', values: [], icons: [] }),
    draw: ({ ctx, kLineDataList: L, visibleRange: { from, to }, bounding: bd, barSpace: bs, xAxis }) => {
      let mx = 0; for (let i = from; i < to; i++) if (L[i]) mx = Math.max(mx, L[i].volume || 0);
      if (!mx) return true;
      const H = bd.height * .2, w = Math.max(1, bs.gapBar);
      for (let i = from; i < to; i++) {
        const k = L[i]; if (!k) continue;
        const h = k.volume / mx * H, x = xAxis.convertToPixel(i);
        ctx.fillStyle = k.close >= k.open ? 'rgba(46,189,133,.55)' : 'rgba(246,70,93,.55)';
        ctx.fillRect(x - w / 2, bd.height - h, w, h);
      }
      return true;
    },
  });
  const lab = (x, y, t, bg, base = 'bottom', align = 'center', fg = '#fff') => ({ type: 'text', ignoreEvent: true, attrs: { x, y, text: t, align, baseline: base }, styles: { style: 'fill', color: fg, size: 12, backgroundColor: bg, borderRadius: 4, paddingLeft: 6, paddingRight: 6, paddingTop: 3, paddingBottom: 3 } });
  const box = (x1, y1, x2, y2, color, style = 'fill', borderColor) => ({ type: 'polygon', attrs: { coordinates: [{ x: x1, y: y1 }, { x: x2, y: y1 }, { x: x2, y: y2 }, { x: x1, y: y2 }] }, styles: { style, color, borderColor: borderColor || color, borderSize: 1 } });
  const base = { needDefaultPointFigure: true, needDefaultXAxisFigure: true, needDefaultYAxisFigure: true };
  K.registerOverlay({ ...base, name: 'rectBox', totalStep: 3, createPointFigures: ({ coordinates: c }) => c.length > 1 ? [box(c[0].x, c[0].y, c[1].x, c[1].y, 'rgba(214,178,94,.12)', 'stroke_fill', '#d6b25e')] : [] });
  K.registerOverlay({
    ...base, name: 'measure', totalStep: 3,
    createPointFigures: ({ coordinates: c, overlay: o }) => {
      if (c.length < 2) return [];
      const [a, b] = c, [pa, pb] = o.points, d = pb.value - pa.value, up = d >= 0, col = up ? '46,189,133' : '246,70,93';
      const n = Math.abs((pb.dataIndex ?? 0) - (pa.dataIndex ?? 0)), mx = (a.x + b.x) / 2;
      return [box(a.x, a.y, b.x, b.y, `rgba(${col},.16)`),
        { type: 'line', attrs: { coordinates: [{ x: mx, y: a.y }, { x: mx, y: b.y }] }, styles: { color: `rgb(${col})` } },
        lab(mx, up ? Math.min(a.y, b.y) - 6 : Math.max(a.y, b.y) + 6, `${up ? '+' : ''}${fmtL(d, C.sym)}（${sg(d / pa.value * 100)}%）· ${n} 根`, `rgba(${col},.95)`, up ? 'bottom' : 'top')];
    },
  });
  K.registerOverlay({
    ...base, name: 'posTool', totalStep: 4,
    createPointFigures: ({ coordinates: c, overlay: o }) => {
      if (c.length < 2) return [];
      const P = o.points, e = P[0].value, tp = P[1].value, long = tp >= e, x1 = c[0].x, x2 = Math.max(c[1].x, x1 + 80), mx = (x1 + x2) / 2;
      const out = [box(x1, c[0].y, x2, c[1].y, 'rgba(46,189,133,.2)'), lab(mx, c[1].y + (long ? -4 : 4), `目標 ${fmtL(tp, C.sym)}（${(Math.abs(tp / e - 1) * 100).toFixed(2)}%）`, 'rgba(46,189,133,.95)', long ? 'bottom' : 'top')];
      if (c[2]) {
        const sl = P[2].value, rr = Math.abs(tp - e) / (Math.abs(e - sl) || 1e-12);
        out.push(box(x1, c[0].y, x2, c[2].y, 'rgba(246,70,93,.2)'), lab(mx, c[2].y + (long ? 4 : -4), `止損 ${fmtL(sl, C.sym)}（${(Math.abs(sl / e - 1) * 100).toFixed(2)}%）`, 'rgba(246,70,93,.95)', long ? 'top' : 'bottom'),
          lab(x2 + 6, c[0].y, `${long ? '多' : '空'} · 盈虧比 ${rr.toFixed(2)}`, '#d6b25e', 'middle', 'left', '#111'));
      }
      out.push({ type: 'line', attrs: { coordinates: [{ x: x1, y: c[0].y }, { x: x2, y: c[0].y }] }, styles: { color: '#e4dfd5' } });
      return out;
    },
  });
  K.registerOverlay({
    ...base, name: 'textNote', totalStep: 2,
    createPointFigures: ({ coordinates: c, overlay: o }) => c.length ? [{ type: 'text', attrs: { x: c[0].x, y: c[0].y, text: String(o.extendData || '文字'), baseline: 'bottom' }, styles: { style: 'stroke_fill', color: '#ece8df', size: 14, backgroundColor: 'rgba(20,20,22,.88)', borderColor: colOf(o), borderSize: 1, borderRadius: 4, paddingLeft: 6, paddingRight: 6, paddingTop: 4, paddingBottom: 4 } }] : [],
  });
  registerDraw(K, base);
}

function ensureChart() {
  if (C.chart) return true;
  if (!window.klinecharts) { cmsg('圖表元件沒載入：確認 vendor 資料夾裡有 klinecharts.min.js'); return false; }
  try { klinecharts.registerLocale('zh-TW', { time: '時間：', open: '開：', high: '高：', low: '低：', close: '收：', volume: '量：', change: '漲跌：', turnover: '額：' }); } catch { }
  registerCustom();
  C.chart = klinecharts.init('kchart', { locale: 'zh-TW', timezone: tz, styles: KSTY() });
  C.chart.setLoadDataCallback(({ type, data, callback }) => {
    if (type !== 'forward' || DEMO || !data) return callback([], false);
    A.k(C.sym, C.iv, 500, data.timestamp - 1)
      .then(k => callback(k.map(kmap), k.length >= 500)).catch(() => callback([], false));
  });
  applyInd();
  addEventListener('resize', () => { if (S.view === 'chart') fitChart(); });
  return true;
}
function cmsg(t) { const m = $('#cmsg'); m.textContent = t || ''; m.hidden = !t; m.classList.remove('tip'); }
function cmsgTip(t) { const m = $('#cmsg'); if (!t && !m.classList.contains('tip')) return; m.textContent = t; m.hidden = !t; m.classList.toggle('tip', !!t); }
const kmap = x => ({ timestamp: +x[0], open: +x[1], high: +x[2], low: +x[3], close: +x[4], volume: +x[5], turnover: +x[7] });

function applyInd() {
  if (!C.chart) return;
  for (const n of C.on) { if (IND_MAIN[n]) C.chart.removeIndicator('candle_pane', n); else C.chart.removeIndicator('p_' + n); }
  C.on = [];
  for (const n of C.ind) {
    if (IND_MAIN[n]) C.chart.createIndicator(n, true, { id: 'candle_pane' });
    else if (IND_SUB[n]) C.chart.createIndicator(n, false, { id: 'p_' + n, height: n === 'VOL' ? 80 : 110 });
    else continue;
    C.on.push(n);
  }
  LS.set('hh_ind', C.ind);
  renderIlg();
}
function renderIlg() {
  const off = C.ind.filter(n => IND_MAIN[n] && n !== 'VOLO').length * 20;
  const el = $('#ilg'); el.style.top = (36 + off) + 'px';
  el.innerHTML = C.ind.length ? `<button data-act="ilg">${C.ilg ? '▾' : '▸'} 指標 ${C.ind.length}</button>` +
    (C.ilg ? C.ind.map(n => `<div class="r">${IND_MAIN[n] || IND_SUB[n] || n}<button data-act="irm" data-k="${n}" aria-label="移除 ${n}">×</button></div>`).join('') : '') : '';
}

// TradingView 官方免費嵌入圖表（畫線、指標、週期都用它自己的工具列）
const TVIV = { '1m': '1', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '2h': '120', '4h': '240', '6h': '360', '8h': '480', '12h': '720', '1d': 'D', '1w': 'W', '1M': 'M' };
const tvSym = sym => `${OKX && !DEMO ? 'OKX' : 'BINANCE'}:${sym}.P`;
function tvLoad() {
  closeKws(); cmsg('');
  const box = $('#tvbox'), key = tvSym(C.sym) + '|' + C.iv;
  if (C.tvKey === key && box.querySelector('iframe')) return;
  C.tvKey = key;
  box.innerHTML = `<div class="tradingview-widget-container"><div class="tradingview-widget-container__widget"></div><div class="tradingview-widget-copyright"><a href="https://www.tradingview.com/" rel="noopener nofollow" target="_blank">圖表由 TradingView 提供</a></div></div>`;
  const sc = document.createElement('script');
  sc.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';
  sc.async = true;
  sc.innerHTML = JSON.stringify({
    autosize: true, symbol: tvSym(C.sym), interval: TVIV[C.iv] || '60', timezone: 'Asia/Taipei', theme: 'dark', style: '1', locale: 'zh_TW',
    backgroundColor: 'rgba(11, 11, 13, 1)', gridColor: 'rgba(255, 255, 255, 0.05)', withdateranges: true, hide_side_toolbar: false,
    allow_symbol_change: false, save_image: true, calendar: false, details: false, hotlist: false, support_host: 'https://www.tradingview.com',
  });
  sc.onerror = () => { C.tvKey = ''; box.innerHTML = '<p class="tvmsg">TradingView 圖表載入失敗（網路擋住 tradingview.com？）。可以按上方「內建圖表」。</p>'; };
  box.firstChild.appendChild(sc);
}
function applyEng() {
  const tv = C.eng === 'tv';
  $('#v-chart').classList.toggle('tv', tv);
  document.querySelectorAll('[data-act="eng"]').forEach(b => b.classList.toggle('on', b.dataset.k === C.eng));
  $('#indm').hidden = $('#cset').hidden = $('#fly').hidden = true;
  if (tv) { $('#cd').hidden = true; loadChart(); }
  else { $('#tvbox').innerHTML = ''; C.tvKey = ''; renderCtool(); requestAnimationFrame(() => { if (ensureChart()) { C.chart.resize(); loadChart(); } }); }
}

async function loadChart() {
  if (C.eng === 'tv') return tvLoad();
  if (!ensureChart()) return;
  if (!A.pers.includes(C.iv)) { C.iv = '1h'; renderCtool(); }      // 例如 OKX 沒有 8 小時
  const g = ++C.gen, sym = C.sym, iv = C.iv;
  closeKws();
  $('#wmT').textContent = `${nm(sym)}/USDT · ${PERLAB[iv]}`;
  C.chart.setPriceVolumePrecision(prec(sym), 2);
  cmsg('載入中…');
  try {
    const k = await A.k(sym, iv, 500);
    if (g !== C.gen) return;
    C.chart.applyNewData(k.map(kmap), k.length >= 500);
    cmsg('');
    restoreDraw(); restorePal(); marks();
    kws(g);
  } catch (e) { if (g === C.gen) cmsg('K 線載入失敗，按上方 ↺ 重試'); }
}
function closeKws() {
  if (C.ws) { C.ws.onclose = null; try { C.ws.close(); } catch { } C.ws = null; }
  clearInterval(C.ping);
  if (C.demo) { clearInterval(C.demo); C.demo = null; }
  C.wsOk = false;
}
function kws(g) {
  if (DEMO) {
    C.demo = setInterval(() => {
      const d = C.chart.getDataList(), L = d[d.length - 1]; if (!L) return;
      const c = L.close * (1 + (Math.random() - .5) * .002);
      C.chart.updateData({ ...L, close: c, high: Math.max(L.high, c), low: Math.min(L.low, c), volume: L.volume + Math.random() * 10 });
      checkPal(C.sym, c);
    }, 1000);
    return;
  }
  A.chartWs(g);
}
function kwsB(g) {
  try {
    const w = C.ws = new WebSocket(`${WSB[MS.base]}/ws/${C.sym.toLowerCase()}@kline_${C.iv}`);
    w.onopen = () => { C.wsOk = true; };
    w.onmessage = e => {
      const k = JSON.parse(e.data).k; if (!k || g !== C.gen) return;
      C.chart.updateData({ timestamp: k.t, open: +k.o, high: +k.h, low: +k.l, close: +k.c, volume: +k.v, turnover: +k.q });
      checkPal(C.sym, +k.c);
    };
    w.onclose = () => { C.wsOk = false; setTimeout(() => { if (g === C.gen && S.view === 'chart') kws(g); }, 3000); };
  } catch { }
}
function kwsO(g) {
  try {
    const h8 = C.iv === '8h', bar = h8 ? '4H' : OIV[C.iv] || '1H', w = C.ws = new WebSocket(OWS.business[OX.business?.base || 0]);
    if (!h8) C.h4 = null;
    w.onopen = () => {
      C.wsOk = true;
      w.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'candle' + bar, instId: oid(C.sym) }] }));
      clearInterval(C.ping); C.ping = setInterval(() => { if (w.readyState === 1) w.send('ping'); }, 20e3);
    };
    w.onmessage = e => {
      if (e.data === 'pong' || g !== C.gen) return;
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (!m.data || !m.arg) return;
      for (const x of [...m.data].reverse()) {
        if (h8) {                                         // 8 小時：把同一段的 4 小時 K 合起來
          const r = okRow(x, 144e5), b = r[0] - r[0] % 288e5;
          C.h4 = C.h4 || {}; C.h4[r[0]] = r;
          for (const t of Object.keys(C.h4)) if (+t < b - 288e5) delete C.h4[t];
          const P = Object.values(C.h4).filter(q => q[0] - q[0] % 288e5 === b).sort((p, q) => p[0] - q[0]), g8 = agg8(P)[0];
          if (g8) C.chart.updateData({ timestamp: g8[0], open: g8[1], high: g8[2], low: g8[3], close: g8[4], volume: g8[5], turnover: g8[7] });
        } else C.chart.updateData({ timestamp: +x[0], open: +x[1], high: +x[2], low: +x[3], close: +x[4], volume: +x[6], turnover: +x[7] });
        checkPal(C.sym, +x[4]);
      }
    };
    w.onclose = () => { clearInterval(C.ping); C.wsOk = false; setTimeout(() => { if (g === C.gen && S.view === 'chart') kws(g); }, 3000); };
  } catch { }
}

// 畫線：建立、存檔（每個幣分開存）、復原／重做
const omode = () => C.mag === 'strong' ? 'strong_magnet' : C.mag ? 'weak_magnet' : 'normal';
function ov(name, extra = {}, key = name) {
  return {
    name, groupId: 'draw', lock: C.lock, visible: !C.hide, mode: omode(), styles: penSty(C.pen), ...extra,
    onDrawEnd: e => {
      if (name === 'posSeed') { seedPos(e.overlay, key); return false; }
      addDrawn(e.overlay.id);
      if (C.stay) startTool(key); else { C.tool = ''; renderDraw(); }
      return false;
    },
    onPressedMoveEnd: () => { saveDraw(); return false; },
    onClick: e => { if (C.erase) { removeDraw(e.overlay.id); return true; } return false; },
    onRightClick: e => { removeDraw(e.overlay.id); return true; },
    onDoubleClick: e => { if (TEXTY[e.overlay.name]) editText(e.overlay.id); return false; },
    onSelected: e => { C.selOv = e.overlay.id; renderObar(); return false; },
    onDeselected: e => { if (C.selOv === e.overlay.id) { C.selOv = ''; renderObar(); } return false; },
  };
}
function addDrawn(id) { C.ids.add(id); C.undo.push(id); C.redo = []; saveDraw(); renderCtool(); }
// 多頭／空頭倉位：點一下就放好，目標 2 倍 ATR、止損 1 倍 ATR，之後拖三個點調整
function seedPos(o, key) {
  const p = o.points[0], L = C.chart.getDataList(), long = o.extendData !== 'S';
  C.chart.removeOverlay({ id: o.id });
  let atr = 0; const n = Math.min(14, L.length - 1);
  for (let i = L.length - n; i < L.length; i++) atr += Math.max(L[i].high - L[i].low, Math.abs(L[i].high - L[i - 1].close), Math.abs(L[i].low - L[i - 1].close));
  atr = atr / Math.max(1, n) || p.value * .01;
  const di = p.dataIndex ?? (L.length - 1), x2 = { dataIndex: di + 24, timestamp: L[di + 24]?.timestamp }, s = long ? 1 : -1;
  const id = C.chart.createOverlay({ ...ov('posTool'), points: [{ timestamp: p.timestamp ?? undefined, dataIndex: di, value: p.value }, { ...x2, value: p.value + s * 2 * atr }, { ...x2, value: p.value - s * atr }] });
  if (id) addDrawn(id);
  if (C.stay) startTool(key); else { C.tool = ''; renderDraw(); }
}
function startTool(key) {
  C.tool = key || ''; C.erase = false;
  brushCap(key === 'brush' || key === 'highlighter');
  if (key && C.chart && key !== 'brush' && key !== 'highlighter') {
    let extendData, name = key;
    if (key.startsWith('emo:')) { name = 'emoji'; extendData = key.slice(4); }
    else if (key === 'longPos' || key === 'shortPos') { name = 'posSeed'; extendData = key === 'longPos' ? 'L' : 'S'; }
    else if (TEXTY[key]) {
      extendData = window.prompt(TEXTY[key], '');
      if (extendData === null) { C.tool = ''; renderDraw(); return; }
      if (key === 'simpleTag' && !extendData) extendData = undefined;
    }
    C.chart.createOverlay(ov(name, extendData !== undefined ? { extendData } : {}, key));
  }
  renderDraw();
}
function editText(id) {
  const o = C.chart.getOverlayById(id); if (!o) return;
  const t = window.prompt('修改文字', o.extendData ?? '');
  if (t === null) return;
  C.chart.overrideOverlay({ id, extendData: t }); saveDraw();
}
// 筆刷／螢光筆：在圖上按住拖曳，放開就變成一條畫線
function brushCap(on) {
  const cap = $('#bcap');
  cap.hidden = !on;
  if (!on || cap.dataset.ready) return;
  cap.dataset.ready = 1;
  let pts = null;
  const pos = e => { const r = $('#kchart').getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  cap.addEventListener('pointerdown', e => {
    pts = [pos(e)]; cap.setPointerCapture(e.pointerId);
    const hl = C.tool === 'highlighter';
    cap.innerHTML = `<svg><polyline fill="none" stroke="${hl ? rgba(C.pen.color, .35) : C.pen.color}" stroke-width="${hl ? 12 : Math.max(1, C.pen.size)}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  });
  cap.addEventListener('pointermove', e => {
    if (!pts) return;
    const p = pos(e), l = pts[pts.length - 1];
    if (Math.hypot(p.x - l.x, p.y - l.y) < 3) return;
    pts.push(p); cap.querySelector('polyline').setAttribute('points', pts.map(q => `${q.x},${q.y}`).join(' '));
  });
  const end = () => {
    if (!pts) return;
    const P = pts; pts = null; cap.innerHTML = '';
    if (P.length < 2 || !C.chart) return;
    const pp = C.chart.convertFromPixel(P, { paneId: 'candle_pane' }).map(q => ({ timestamp: q.timestamp ?? undefined, dataIndex: q.dataIndex, value: q.value }));
    const hl = C.tool === 'highlighter', id = C.chart.createOverlay({ ...ov('brush', hl ? { extendData: 'hl' } : {}), points: pp });
    if (id) addDrawn(id);
    if (!C.stay) { C.tool = ''; brushCap(false); renderDraw(); }
  };
  cap.addEventListener('pointerup', end); cap.addEventListener('pointercancel', end);
}
// 選到一條畫線：上方跳出編輯列（顏色、粗細、線型、鎖定、複製、刪除）
const penOf = o => { const st = o.styles?.line || {}; return { color: st.color || C.pen.color, size: st.size || 1, dash: st.style === 'dashed' ? (String(st.dashedValue) === '1,3' ? 'dot' : 'dash') : 'solid' }; };
function renderObar() {
  const el = $('#obar'), o = C.selOv && C.chart?.getOverlayById(C.selOv);
  if (!o || o.groupId !== 'draw') { el.hidden = true; return; }
  const p = penOf(o), nm2 = TOOLNAME[o.name] || { brush: '筆刷', emoji: '圖示', posTool: '倉位' }[o.name] || '畫線', fixed = o.name === 'fibonacciLine';
  el.innerHTML = `<b>${esc(nm2)}</b>` + (fixed ? '' :
    `<span class="sw">${PENC.map(c => `<button data-act="ob" data-k="color" data-v="${c}" class="${c === p.color ? 'on' : ''}" style="--c:${c}" aria-label="顏色 ${c}"></button>`).join('')}</span>` +
    `<span class="sz">${[1, 2, 3, 4].map(n => `<button data-act="ob" data-k="size" data-v="${n}" class="${n === p.size ? 'on' : ''}" aria-label="粗細 ${n}"><i style="height:${n}px"></i></button>`).join('')}</span>` +
    `<span class="ds">${[['solid', '實線'], ['dash', '虛線'], ['dot', '點線']].map(([k, l]) => `<button data-act="ob" data-k="dash" data-v="${k}" class="${k === p.dash ? 'on' : ''}">${l}</button>`).join('')}</span>`) +
    (TEXTY[o.name] ? '<button data-act="ob" data-k="text">改文字</button>' : '') +
    `<button data-act="ob" data-k="lock" class="${o.lock ? 'on' : ''}">${o.lock ? '已鎖定' : '鎖定'}</button><button data-act="ob" data-k="dup">複製</button><button data-act="ob" data-k="del" class="del">刪除</button>`;
  el.hidden = false;
}
function obar(k, v) {
  const id = C.selOv, o = id && C.chart?.getOverlayById(id); if (!o) return;
  if (k === 'del') { removeDraw(id); return; }
  if (k === 'text') return editText(id);
  if (k === 'lock') { C.chart.overrideOverlay({ id, lock: !o.lock }); saveDraw(); return renderObar(); }
  if (k === 'dup') {                                        // 複製一份，往右移 3 根
    const d = dumpOv(o), L = C.chart.getDataList();
    const pts = loadPts(d.points).map(q => { const i = (q.dataIndex ?? L.findIndex(x => x.timestamp === q.timestamp)) + 3; return { dataIndex: i, timestamp: L[i]?.timestamp, value: q.value }; });
    const nid = C.chart.createOverlay({ ...fromDump(d), points: pts });
    if (nid) addDrawn(nid);
    return;
  }
  const pen = { ...penOf(o), [k]: k === 'size' ? +v : v };
  C.pen = pen; LS.set('hh_pen', pen);                       // 下一條線也用這個設定
  C.chart.overrideOverlay({ id, styles: penSty(pen) });
  saveDraw(); renderObar();
}
// 存檔：畫到最新 K 棒右邊（未來）的點沒有時間，記「距離最新一根幾根」
const dumpOv = o => {
  const n = C.chart.getDataList().length;
  return { name: o.name, points: o.points.map(p => p.timestamp != null ? { timestamp: p.timestamp, value: p.value } : { fi: (p.dataIndex ?? n - 1) - (n - 1), value: p.value }), extendData: o.extendData, styles: o.styles, lock: o.lock };
};
const loadPts = P => { const n = C.chart.getDataList().length; return P.map(p => p.fi != null ? { dataIndex: n - 1 + p.fi, value: p.value } : { timestamp: p.timestamp, value: p.value }); };
const fromDump = d => ({ ...ov(d.name), points: loadPts(d.points), extendData: d.extendData, ...(d.styles && Object.keys(d.styles).length ? { styles: d.styles } : {}), ...(d.lock ? { lock: true } : {}) });
function saveDraw() {
  if (!C.chart) return;
  const all = LS.get('hh_draw', {}), L = [];
  for (const id of [...C.ids]) { const o = C.chart.getOverlayById(id); if (o) L.push(dumpOv(o)); else C.ids.delete(id); }
  if (L.length) all[C.sym] = L; else delete all[C.sym];
  LS.set('hh_draw', all);
}
function restoreDraw() {
  C.chart.removeOverlay({ groupId: 'draw' });
  C.ids = new Set(); C.undo = []; C.redo = [];
  for (const d of LS.get('hh_draw', {})[C.sym] || []) { const id = C.chart.createOverlay(fromDump(d)); if (id) C.ids.add(id); }
  C.selOv = ''; renderObar();
  renderCtool();
}
function removeDraw(id) {
  C.chart.removeOverlay({ id }); C.ids.delete(id); if (C.selOv === id) { C.selOv = ''; renderObar(); } C.undo = C.undo.filter(x => x !== id); saveDraw(); renderCtool();
}
function undo() {
  const id = C.undo.pop(); if (!id) return;
  const o = C.chart.getOverlayById(id);
  if (o) { C.redo.push(dumpOv(o)); C.chart.removeOverlay({ id }); C.ids.delete(id); saveDraw(); }
  renderCtool();
}
function redo() {
  const r = C.redo.pop(); if (!r) return;
  const id = C.chart.createOverlay(fromDump(r));
  if (id) { C.ids.add(id); C.undo.push(id); saveDraw(); }
  renderCtool();
}

// 價格提醒（上方鈴鐺）：在圖上拉一條金色虛線，價格穿過就通知
function savePal() {
  const L = [...C.pal].map(id => C.chart.getOverlayById(id)?.points[0]?.value).filter(v => v != null);
  if (L.length) S.pal[C.sym] = L; else delete S.pal[C.sym];
  LS.set('hh_pal', S.pal);
}
function palOv(value, ts) {
  return {
    name: 'horizontalStraightLine', groupId: 'pal', points: [{ timestamp: ts, value }], styles: { line: { color: '#d6b25e', style: 'dashed', dashedValue: [5, 4], size: 1 } },
    onPressedMoveEnd: () => { savePal(); return false; },
    onRightClick: e => { C.chart.removeOverlay({ id: e.overlay.id }); C.pal.delete(e.overlay.id); savePal(); return true; },
  };
}
function restorePal() {
  C.chart.removeOverlay({ groupId: 'pal' }); C.pal = new Set();
  const d = C.chart.getDataList(), ts = d.length ? d[d.length - 1].timestamp : Date.now();
  for (const v of S.pal[C.sym] || []) { const id = C.chart.createOverlay(palOv(v, ts)); if (id) C.pal.add(id); }
}
function addPal() {
  const d = C.chart?.getDataList(), L = d && d[d.length - 1]; if (!L) return;
  const id = C.chart.createOverlay(palOv(L.close, L.timestamp)); if (id) C.pal.add(id);
  savePal();
  toastMsg('價格提醒', C.sym, `已設在 ${fmtL(L.close, C.sym)}：拖動金色虛線調整，右鍵刪除`);
}
function checkPal(sym, p) {
  const prev = C.lp[sym]; C.lp[sym] = p;
  const L = S.pal[sym]; if (!L || prev == null) return;
  const hit = L.filter(a => (prev - a) * (p - a) < 0);
  if (!hit.length) return;
  S.pal[sym] = L.filter(a => !hit.includes(a)); if (!S.pal[sym].length) delete S.pal[sym];
  LS.set('hh_pal', S.pal);
  if (sym === C.sym && C.chart) restorePal();
  for (const a of hit) {
    toastMsg('價格提醒', sym, `價格${p > a ? '突破' : '跌破'} ${fmtL(a, sym)}`);
    try { if (window.Notification && Notification.permission === 'granted') new Notification(`${nm(sym)} 價格提醒`, { body: `價格${p > a ? '突破' : '跌破'} ${fmtL(a, sym)}` }); } catch { }
  }
}

// 圖上標記：警報確認點＋（閃電開啟時）異動事件
function marks() {
  try {
    if (!C.chart) return;
    C.chart.removeOverlay({ groupId: 'sys' });
    const t0 = C.chart.getDataList()[0]?.timestamp || 0, al = ts => Math.floor(ts / IVMS[C.iv]) * IVMS[C.iv];
    const put = (ts, v, txt) => { if (ts >= t0) C.chart.createOverlay({ name: 'simpleAnnotation', groupId: 'sys', lock: true, extendData: txt, points: [{ timestamp: al(ts), value: v }] }); };
    const a = alerts[C.sym];
    if (a && a.stage === 'conf') put(a.confAt, a.confPrice, `${a.dir === 'up' ? '看漲' : '看跌'}確認`);
    if (C.evm) for (const e of (S.ev[C.sym] || []).slice(0, 20)) if (e.type !== 'conf') put(e.t, e.price, `${e.dir === 'up' ? '▲' : '▼'} ${EV_T[e.type] || '異動'}`);
    // 新聞：K 線區底部的紫色圓點，點了開原文
    const d = C.chart.getDataList(), last = d[d.length - 1];
    if (last) for (const n of newsFor(C.sym).slice(0, 30)) if (n.t && n.t >= t0) C.chart.createOverlay({
      name: 'newsMark', groupId: 'sys', lock: true, extendData: n.title, points: [{ timestamp: al(n.t), value: last.close }],
      onClick: () => { if (/^https?:\/\//.test(n.link)) window.open(n.link, '_blank', 'noopener'); return true; },
      onMouseEnter: () => { cmsgTip(`${mdhm(n.t)} ${n.title}`); return false; }, onMouseLeave: () => { cmsgTip(''); return false; },
    });
  } catch { }
}

// 收盤倒數（最新價標籤下面）
function tickCd() {
  const el = $('#cd');
  const d = C.set.cd && S.view === 'chart' && C.eng !== 'tv' && C.chart && C.chart.getDataList(), L = d && d[d.length - 1];
  if (!L || innerWidth <= 1000) { el.hidden = true; return; }
  let end = L.timestamp + IVMS[C.iv];
  if (C.iv === '1M') { const t = new Date(L.timestamp); t.setUTCMonth(t.getUTCMonth() + 1); end = t.getTime(); }
  const r = Math.max(0, end - Date.now()), p2 = n => String(n).padStart(2, '0');
  const dd = Math.floor(r / 864e5), hh = Math.floor(r % 864e5 / 36e5), mm = Math.floor(r % 36e5 / 6e4), ss = Math.floor(r % 6e4 / 1e3);
  const y = C.chart.convertToPixel({ value: L.close }, { paneId: 'candle_pane' })?.y;
  const box = C.chart.getSize('candle_pane', 'yAxis'), h = C.chart.getSize('candle_pane', 'main')?.height || 0;
  if (y == null || y < 0 || y > h - 20) { el.hidden = true; return; }
  el.textContent = dd ? `${dd}天 ${p2(hh)}:${p2(mm)}` : hh ? `${p2(hh)}:${p2(mm)}:${p2(ss)}` : `${p2(mm)}:${p2(ss)}`;
  el.style.top = (y + 10) + 'px'; el.style.width = (box?.width || 64) + 'px';
  el.style.background = L.close >= L.open ? UPC : DNC;
  el.hidden = false;
}

// 正在看的幣沒有多空比就馬上補一次（評分卡才不會缺「多空結構」）
function ratioFor(sym) {
  if (DEMO || !S.okSet || (S.rt[sym] && Date.now() - S.rt[sym].at < 10 * 60e3) || S.rtAsk === sym) return;
  S.rtAsk = sym;
  A.ratio(sym, true).then(r => { if (r) { S.rt[sym] = { ...r, at: Date.now() }; compute(); if (S.view === 'chart' && C.sym === sym) renderMo(); } }).catch(() => { }).finally(() => { S.rtAsk = ''; });
}
function openChart(sym) {
  if (sym) { C.sym = sym; LS.set('hh_csym', sym); }
  if (S.view !== 'chart') S.back = S.view;
  ratioFor(C.sym);
  if (S.view === 'chart') { renderCbar(); renderMk(); renderMo(); loadChart(); return; }
  setView('chart');
}
function fitChart() {
  const v = $('#v-chart');
  v.style.height = innerWidth > 1000 ? (innerHeight - $('header.top').offsetHeight - ($('#banner').hidden ? 0 : $('#banner').offsetHeight)) + 'px' : '';
  if (C.chart && C.eng !== 'tv') C.chart.resize();
}
function showChart() {
  fitChart(); ratioFor(C.sym);
  const h = LS.get('hh_mkh', 0); if (h) $('#mk').style.height = h + 'px';
  renderCtool(); renderDraw(); renderFbar(); renderCbar(); renderCats(); renderMk(); renderMo();
  applyEng();
}

function renderCtool() {
  const b = (k, title, svg, on) => `<button class="ic ${on ? 'on' : ''}" data-act="ctl" data-k="${k}" title="${title}" aria-label="${title}">${ic(svg)}</button>`;
  $('#ctool').innerHTML = A.pers.map(k => [k, PERN[k]]).map(([k, l]) => `<button data-act="per" data-k="${k}" class="${C.iv === k ? 'on' : ''}">${l}</button>`).join('') +
    `<button class="ic" data-act="undo" title="復原畫線" aria-label="復原" ${C.undo.length ? '' : 'disabled'}>${ic(I.undo)}</button>` +
    `<button class="ic" data-act="redo" title="重做畫線" aria-label="重做" ${C.redo.length ? '' : 'disabled'}>${ic(I.redo)}</button>` +
    `<button class="ind ${$('#indm').hidden ? '' : 'on'}" data-act="indm">${ic(I.ind)}指標</button><span class="sp"></span>` +
    b('panel', C.np ? '展開右側面板' : '收合右側面板', I.panel, false) + b('evm', '在 K 線標出異動事件', I.bolt, C.evm) +
    b('pal', '在最新價設價格提醒', I.bell, false) + b('reset', '回到最新 K 線', I.reset, false) + b('hide', C.hide ? '顯示畫線' : '隱藏畫線', I.eye, !C.hide) +
    b('shot', '截圖', I.cam, false) + b('set', '圖表設定', I.gear, !$('#cset').hidden) + b('close', S.back === 'mkt' ? '回行情圖總覽' : '回儀表板', I.x, false);
}
function renderInd() {
  const box = (o, h) => `<h4>${h}</h4>` + Object.entries(o).map(([k, l]) => `<label><input type="checkbox" data-ind="${k}" ${C.ind.includes(k) ? 'checked' : ''}>${l}</label>`).join('');
  $('#indm').innerHTML = box(IND_MAIN, '主圖') + box(IND_SUB, '副圖');
}
function renderCset() {
  const r = (v, l) => `<label><input type="radio" name="ctype" data-cs="type" value="${v}" ${C.set.type === v ? 'checked' : ''}>${l}</label>`;
  const c = (k, l) => `<label><input type="checkbox" data-cs="${k}" ${C.set[k] ? 'checked' : ''}>${l}</label>`;
  $('#cset').innerHTML = `<h4>K 線樣式</h4>${r('candle_solid', '實心 K 線')}${r('candle_stroke', '空心 K 線')}${r('ohlc', '美國線')}${r('area', '面積圖')}<h4>顯示</h4>${c('grid', '格線')}${c('hl', '最高、最低價標記')}${c('cd', '收盤倒數')}${c('fbar', '底部快捷畫線列')}`;
}
function applySet() {
  LS.set('hh_cset', C.set);
  if (C.chart) C.chart.setStyles(KSTY());
  $('#fbar').hidden = !C.set.fbar;
  tickCd();
}
const first = g => g.items.find(i => i[0] !== '§');
const gic = (g, it) => it && it[0].startsWith('emo:') ? `<span class="emo">${it[1]}</span>` : ic(it ? it[2] : g.icon);
function grpOn(g) {
  if (g.act) return g.k === 'mag' ? !!C.mag : g.k === 'erase' ? C.erase : g.k === 'stay' ? C.stay : g.k === 'lock' ? C.lock : g.k === 'hide' ? C.hide : false;
  const cur = C.sel[g.k] ?? first(g)[0];
  return g.k === 'cur' ? !C.tool && !C.erase : C.tool === cur;
}
function renderDraw() {
  $('#draw').innerHTML = DG.map(g => {
    const cur = g.items ? (g.items.find(i => i[0] === (g.k === 'mag' ? C.magSel : C.sel[g.k])) || first(g)) : null;
    const title = g.act ? (g.k === 'mag' ? (cur ? cur[1] : g.name) : g.name) : g.emoji ? '圖示' : cur[1];
    const face = g.act ? ic(g.icon) : (g.icon && !C.sel[g.k] ? ic(g.icon) : gic(g, cur));
    const xp = g.items && g.items.length > 1 ? `<span class="xp" data-act="xp" data-g="${g.k}" aria-label="更多${title}">›</span>` : '';
    const sep = ['ruler', 'mag'].includes(g.k) ? '<i class="dsep"></i>' : '';
    return `${sep}<button class="dt ${grpOn(g) ? 'on' : ''}" data-act="dt" data-g="${g.k}" title="${title}" aria-label="${title}">${face}${xp}</button>`;
  }).join('');
  renderFbar();
}
function renderFbar() {
  $('#fbar').hidden = !C.set.fbar;
  $('#fbar').innerHTML = '<span aria-hidden="true">⠿</span>' + FB.map(([k, t, svg]) => `<button data-act="fb" data-k="${k}" title="${t}" aria-label="${t}" class="${C.tool === k ? 'on' : ''}">${ic(svg)}</button>`).join('');
}
function openFly(gk, btn) {
  const g = DG.find(x => x.k === gk), f = $('#fly');
  if (!f.hidden && f.dataset.g === gk) { f.hidden = true; return; }
  const cur = gk === 'mag' ? C.magSel : C.sel[gk] ?? first(g)[0];
  f.classList.toggle('emog', !!g.emoji);
  f.innerHTML = g.emoji ? g.items.map(([k, l]) => `<button data-act="fi" data-g="${gk}" data-k="${k}" class="${k === cur ? 'on' : ''}" aria-label="${l}">${l}</button>`).join('')
    : g.items.map(([k, l, svg, n]) => k === '§' ? `<h5>${l}</h5>` : `<button data-act="fi" data-g="${gk}" data-k="${k}" class="${k === cur ? 'on' : ''}">${ic(svg)}<span>${l}</span>${n > 2 ? `<small>${n} 點</small>` : ''}</button>`).join('');
  f.dataset.g = gk; f.hidden = false;
  const H = $('.cbody').clientHeight, top = Math.max(4, btn.offsetTop - $('#draw').scrollTop);
  f.style.top = Math.max(4, Math.min(top, H - f.offsetHeight - 4)) + 'px';
}
function drawGroup(gk, item) {
  const g = DG.find(x => x.k === gk); if (!C.chart && !ensureChart()) return;
  $('#fly').hidden = true;
  if (g.cur) {                                              // 游標：十字線／點／箭頭
    if (item) { C.cursor = C.sel.cur = item; LS.set('hh_cur', item); C.chart.setStyles(KSTY()); }
    startTool(''); return renderDraw();
  }
  if (!g.act) { if (item !== undefined) C.sel[gk] = item; const t = C.sel[gk] ?? first(g)[0]; return startTool(t === C.tool && t ? '' : t); }
  if (gk === 'zoom') C.chart.zoomAtCoordinate(1.3);
  else if (gk === 'erase') { C.erase = !C.erase; C.tool = ''; }
  else if (gk === 'mag') { if (item) { C.magSel = item; C.mag = item; } else C.mag = C.mag ? '' : C.magSel; }
  else if (gk === 'stay') C.stay = !C.stay;
  else if (gk === 'lock') { C.lock = !C.lock; C.chart.overrideOverlay({ groupId: 'draw', lock: C.lock }); }
  else if (gk === 'hide') { C.hide = !C.hide; C.chart.overrideOverlay({ groupId: 'draw', visible: !C.hide }); }
  else if (gk === 'trash') {
    C.chart.removeOverlay({ groupId: 'draw' }); C.ids = new Set(); C.undo = []; C.redo = []; C.selOv = ''; renderObar(); saveDraw();
    if (item === 'all') { C.ind = []; applyInd(); }
  }
  renderDraw(); renderCtool();
}
function ctl(k) {
  if (k === 'close') return setView(S.back && S.back !== 'chart' ? S.back : 'dash');
  if (k === 'reset') { C.chart?.scrollToRealTime(); return; }
  if (k === 'panel') { C.np = !C.np; $('#cwrap').classList.toggle('np', C.np); $('#pcol').textContent = C.np ? '‹' : '›'; requestAnimationFrame(() => C.chart?.resize()); }
  else if (k === 'evm') { C.evm = !C.evm; marks(); }
  else if (k === 'pal') addPal();
  else if (k === 'hide') return drawGroup('hide');
  else if (k === 'set') { $('#cset').hidden = !$('#cset').hidden; renderCset(); }
  else if (k === 'shot' && C.chart) {
    try { const a = document.createElement('a'); a.href = C.chart.getConvertPictureUrl(true, 'png', '#0b0b0d'); a.download = `${C.sym}-${C.iv}.png`; a.click(); } catch { }
  }
  renderCtool();
}

function renderCbar() {
  const sym = C.sym, t = S.tick[sym], p = px(sym), o = S.o24[sym];
  const c = o && p ? pct(o, p) : t?.chg24;
  $('#cSym').textContent = `${nm(sym)}/USDT`;
  $('#cLast').textContent = p ? fmtL(p, sym) : '—';
  $('#cLast').className = cls(c);
  $('#cChg').textContent = c != null ? sg(c) + '%' : '—';
  $('#cChg').className = cls(c);
  $('#cVol').textContent = t ? `${fmtV(t.vol)} ${nm(sym)}` : '—';
  const f = S.fund[sym];
  $('#cFund').textContent = f != null ? sg(f * 100, 4) + '%' : '—';
  document.title = p ? `${nm(sym)}/USDT ${fmtN(p, sym)} · HODL 24/7` : 'HODL 24/7 數據雷達';
}

function inCat(s) {
  const u = S.info[s]?.ut || 'COIN';
  return C.cat === 'all' || (C.cat === 'COIN' ? u === 'COIN' : C.cat === 'TRADFI' ? !['COIN', 'PREMARKET'].includes(u) : u === C.cat);
}
function renderCats() {
  $('#cats').innerHTML = CATS.map(([k, l]) => `<button data-act="cat" data-k="${k}" class="${C.cat === k ? 'on' : ''}">${l}</button>`).join('');
}
function mkRows() {
  let L = (C.mk === 'fav' ? S.favs : Object.keys(S.tick)).filter(s => S.tick[s] && inCat(s));
  const q = $('#mkQ').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (q) L = L.filter(s => s.includes(q));
  L.sort((a, b) => (S.tick[b]?.qv || 0) - (S.tick[a]?.qv || 0));
  return L.slice(0, 150);
}
function renderMk() {
  const L = mkRows(), lab = CATS.find(c => c[0] === C.cat)?.[1];
  $('#mkList').innerHTML = L.length ? L.map(s => {
    const t = S.tick[s], m = S.m[s], fav = S.favs.includes(s), p = px(s), c = S.o24[s] && p ? pct(S.o24[s], p) : t.chg24;
    return `<div class="mr ${s === C.sym ? 'on' : ''}" data-act="chart" data-s="${esc(s)}">${icon(s)}
      <div><b>${esc(nm(s))}</b> <button class="fv ${fav ? 'on' : ''}" data-act="fav" data-s="${esc(s)}" aria-label="自選">${fav ? '★' : '☆'}</button><small>估算成交額 ${fmtU(t.qv)}</small></div>
      <div>${spk(m?.spark)}</div>
      <div class="r"><b class="pp">${p ? fmtL(p, s) : '—'}</b><small class="pc ${cls(c)}">${sg(c)}%</small><small>${m ? 'OI ' + fmtU(m.oiu) : ''}</small></div></div>`;
  }).join('') : `<p class="empty" style="padding:16px 18px">${C.mk === 'fav' ? '還沒有自選，按 ☆ 加入' : $('#mkQ').value ? '沒有符合的幣種' : `${A.name}目前沒有「${lab}」類的 USDT 永續合約`}</p>`;
}
function tickMk() {
  document.querySelectorAll('#mkList .mr').forEach(r => {
    const s = r.dataset.s, p = px(s); if (!p) return;
    const c = S.o24[s] ? pct(S.o24[s], p) : S.tick[s]?.chg24 || 0;
    r.querySelector('.pp').textContent = fmtL(p, s);
    const e = r.querySelector('.pc'); e.textContent = sg(c) + '%'; e.className = 'pc ' + cls(c);
  });
}

function liqTxt(sym) {
  const L = (D.liq[sym] || []).filter(x => x.t > Date.now() - 3600e3);
  if (!L.length) return DEMO ? '示範模式沒有爆倉資料' : '還沒收到爆倉單（頁面開著才會累積）';
  const lo = sum(L.filter(x => x.long).map(x => x.usd)), sh = sum(L.filter(x => !x.long).map(x => x.usd));
  return `多頭爆 ${fmtU(lo)} / 空頭爆 ${fmtU(sh)}（${[...new Set(L.map(x => XGN[x.ex] || A.name))].join('＋')}），僅供參考`;
}
// 綜合評分（-100 ~ +100）：市場結構 40、價格結構 15、動能 1H 10、背景動能 4H 10、相對強弱 10、資金費率 5、多空帳戶 10
function comp(sym) {
  const m = S.m[sym], sc = S.sc[sym]?.['1h']; if (!m || !sc) return null;
  const P = k => sc.parts.find(p => p.k === k), cl = (x, a) => Math.max(-1, Math.min(1, x / a));
  const mo = P('市場動能'), cv = P('主動買賣'), ps = P('價格結構'), fu = P('資金費率'), st = P('多空結構'), eb = P('長期 EMA');
  const btc = S.m.BTCUSDT, rs = btc && sym !== 'BTCUSDT' ? m.w['4h'].p - btc.w['4h'].p : null;
  const R = [
    ['市場結構', Math.round((mo.n + cv.n) / 4 * 40), `${mo.tag}・${cv.tag}（OI 1H ${sg(m.w['1h'].oi)}% / CVD 1H ${sg(m.w['1h'].cvd * 100, 1)}%）｜${A.name}`],
    ['價格結構（最近 24 根）', ps ? ps.n * 15 : null, ps ? (ps.n ? ps.tag : '暫無明確 HH/HL/CHoCH') : '資料不足，此項未納入評分'],
    ['動能 1H', Math.round(cl(m.w['1h'].p, 5) * 10), sg(m.w['1h'].p) + '%'],
    ['背景動能 4H', Math.round(cl(m.w['4h'].p, 10) * 10), sg(m.w['4h'].p) + '%'],
    ['相對強弱', rs == null ? null : Math.round(cl(rs, 10) * 10), rs == null ? 'BTC 本身，此項不計' : `vs BTC 4H：${sg(rs, 1)}%`],
    ['資金費率', fu.n * 5, `${fu.tag}（${sg(m.f * 100, 4)}%）`],
    ['多空帳戶', st ? st.n * 5 : null, st ? st.txt.replace(/。$/, '') : '暫無資料，此項未納入評分'],
    ['長期 EMA 背景', null, eb ? eb.txt.replace(/。$/, '') : '—'],
    ['爆倉方向（近 1 小時）', null, liqTxt(sym)],
  ];
  return { total: R.reduce((a, r) => a + (r[1] || 0), 0), rows: R };
}

// 市場動態：全部 / 新聞 / 異動 / 評分
function scoreCard(sym) {
  const sc = S.sc[sym]?.['1h'];
  if (!sc) {
    if (S.okSet && S.okSet.has(sym) && !DEMO) { ensureSym(sym); return `<div class="scard nt"><div class="hd"><h4>${esc(nm(sym))} 評分計算中…</h4></div><p class="snap">${S.ensuring === sym ? '正在抓這檔的 K 線和持倉資料，幾秒後就會出現。' : S.lastScan ? '這檔資料不足（剛上架或成交太少），暫時算不出評分。' : '整體資料還在載入，載完就會出現。'}</p></div>`; }
    return `<div class="scard nt"><div class="hd"><h4>${esc(nm(sym))} 沒有評分</h4></div><p class="snap">${S.okSet ? `${A.name}沒有這檔的 USDT 永續合約。` : '整體資料還在載入，載完就會出現。'}</p></div>`;
  }
  const k = sc.s >= 3 ? '' : sc.s <= -3 ? 'dn' : 'nt';
  const top = [...sc.parts].filter(p => p.n).sort((a, b) => Math.abs(b.n) - Math.abs(a.n)).slice(0, 3);
  const when = new Date(S.lastScan).toLocaleString('zh-TW', { hour12: true });
  return `<div class="scard ${k}"><div class="hd"><h4>${sc.label}依據</h4><div class="bdg ${k}"><b>${sg(sc.s, 0)}</b><small>${sc.label}</small></div></div>
    <p class="snap">評分快照 1H · ${when}${sc.partial ? ' · 部分資料尚未齊全' : ''}</p>
    ${(top.length ? top : sc.parts.slice(0, 2)).map(p => `<div class="fx"><span class="l">${p.k}</span><span class="pill">${esc(p.tag)}</span><p>${esc(p.txt)}</p></div>`).join('')}</div>`;
}
function boxes(sym) {
  const m = S.m[sym], t = S.tick[sym], f = S.fund[sym], cp = comp(sym);
  if (!t) return '';
  const fl = f == null ? '—' : Math.abs(f * 100) <= .01 ? '正常' : f > 0 ? (f * 100 >= .05 ? '極度偏多' : '偏多') : (f * 100 <= -.05 ? '極度偏空' : '偏空');
  return `<div class="boxes">
    <div><small>24H 漲跌</small><b>${sg(t.chg24)}%</b></div>
    <div><small>資金費率</small><b>${fl}${f != null ? ` (${sg(f * 100, 4)}%)` : ''}</b></div>
    <div><small>未平倉量</small><b>${m ? fmtU(m.oiu).replace('$', '') + ' USDT' : '—'}</b></div>
    <div><small>24H 成交額</small><b>${fmtU(t.qv).replace('$', '')}</b></div>
    <div><small>OI / 成交額比（${A.name}）</small><b>${m && t.qv ? (m.oiu / t.qv * 100).toFixed(1) + '%' : '—'}</b></div>
    <div><small>三所持倉 OI</small><b>${(g => g && g.oi ? fmtU(g.oi).replace('$', '') + ' USDT' : '—')(xgOf(sym))}</b></div>
    <div><small>三所 24H 成交額</small><b>${(g => g && g.qv ? fmtU(g.qv).replace('$', '') : '—')(xgOf(sym))}</b></div>
    <div><small>綜合評分</small><b>${cp ? `${sg(cp.total, 0)} / 100` : '—'}</b></div></div>`;
}
function detailCard(sym) {
  const cp = comp(sym); if (!cp) return '';
  return `<div class="dlc"><h4>評分依據</h4>${cp.rows.map(([n, v, t]) => `<div class="dr"><div><span>${n}</span><small>${esc(t)}</small></div><b>${v == null ? '—' : sg(v, 0) + ' 分'}</b></div>`).join('')}</div>`;
}
function evList(sym, n) {
  const L = (S.ev[sym] || []).slice(0, n);
  return L.length ? L.map(e => `<div class="ev"><span class="k">異動</span><small>${mdhm(e.t)}</small><b>${EV_T[e.type] || '異動'}</b>
    <p>${e.dir === 'up' ? '偏多' : '偏空'} · 觸發價格 ${fmtN(e.price, sym)}</p><small>${esc(e.why)} · 網站異常監控</small><br><button class="lk2" data-act="mtab" data-k="ev">查看相關事件</button></div>`).join('')
    : '<p class="empty">最近 7 天這檔沒有異動紀錄（頁面要開著才會累積）。</p>';
}
const ALIAS = { BTC: ['比特幣'], ETH: ['以太坊', '以太幣'], SOL: ['Solana'], BNB: ['幣安幣'], XRP: ['瑞波', 'Ripple'], DOGE: ['狗狗幣', 'Dogecoin'], ADA: ['Cardano'], TRX: ['波場', 'TRON'], TON: ['Toncoin'], LINK: ['Chainlink'] };
function newsFor(sym) {
  const b = nm(sym).replace(/^1000+/, '');
  const re = new RegExp(`(^|[^A-Za-z0-9])${b.replace(/[^A-Z0-9]/g, '')}([^A-Za-z0-9]|$)`);
  const al = ALIAS[b] || [];
  return S.news.filter(n => re.test(n.title) || re.test(n.desc) || al.some(a => n.title.includes(a)));
}
function newsItem(n) {
  const ok = /^https?:\/\//.test(n.link);
  return `<div class="ev"><span class="k">新聞</span><small>收錄 ${n.t ? mdhm(n.t) : ''}</small><button class="evnw" data-act="nw" data-i="${S.news.indexOf(n)}">${esc(n.title)}</button><small>${esc(n.src)}</small><br>${ok ? `<a href="${esc(n.link)}" target="_blank" rel="noopener">閱讀原文 ↗</a>` : ''}</div>`;
}
function newsList(sym, n) {
  if (S.newsErr) return `<p class="empty">${esc(S.newsErr)}</p>`;
  const L = newsFor(sym).slice(0, n);
  return L.length ? L.map(newsItem).join('') : `<p class="empty">最近的新聞沒有提到 ${esc(nm(sym))}。</p>`;
}
function renderMo() {
  const sym = C.sym, k = C.mtab;
  document.querySelectorAll('#moTabs button').forEach(b => b.classList.toggle('on', b.dataset.k === k));
  let h = '';
  if (k === 'all') h = scoreCard(sym) + boxes(sym) + xgCard(sym) + detailCard(sym) + `<div class="sub">最近異動</div>` + evList(sym, 5) + `<div class="sub">相關新聞</div>` + newsList(sym, 5);
  else if (k === 'score') h = scoreCard(sym) + boxes(sym) + xgCard(sym) + detailCard(sym);
  else if (k === 'ev') h = evList(sym, 30);
  else h = newsList(sym, 40);
  const b = $('#moBody'), top = b.scrollTop;
  b.innerHTML = h; b.scrollTop = top;
}

// 右側清單和市場動態之間的拖曳把手
{
  const r = $('#rsz'); let y0 = 0, h0 = 0;
  r.addEventListener('pointerdown', e => { y0 = e.clientY; h0 = $('#mk').offsetHeight; r.setPointerCapture(e.pointerId); });
  r.addEventListener('pointermove', e => {
    if (!r.hasPointerCapture(e.pointerId)) return;
    const h = Math.max(90, Math.min($('#cside').clientHeight - 200, h0 + e.clientY - y0));
    $('#mk').style.height = h + 'px';
  });
  r.addEventListener('pointerup', () => LS.set('hh_mkh', $('#mk').offsetHeight));
}

// ---------- 新聞（要用 server.py 開才抓得到）----------
// 新聞來源：中文媒體＋美股＋英文大站（RSS）、交易所上幣／下架公告（官方公開 API）
const FEEDS = [['動區', 'https://www.blocktempo.com/feed/'], ['鏈新聞', 'https://abmedia.io/feed'], ['區塊客', 'https://blockcast.it/feed/'],
  ['Yahoo 股市', 'https://tw.stock.yahoo.com/rss?category=intl-markets'], ['Cointelegraph', 'https://cointelegraph.com/rss'], ['CoinDesk', 'https://www.coindesk.com/arc/outboundfeeds/rss/?outputType=xml'],
  ['The Block', 'https://www.theblock.co/rss.xml'], ['Decrypt', 'https://decrypt.co/feed']];
const ANNS = [['Bybit 公告', ['bybit_new', 'bybit_del']], ['Bitget 公告', ['bitget_new', 'bitget_del']], ['KuCoin 公告', ['kucoin_new', 'kucoin_del']]];
const NW_SRCS = [...FEEDS.map(f => f[0]), ...ANNS.map(a => a[0])];
function annParse(k, j) {
  if (k.startsWith('bybit')) return (j?.result?.list || []).map(a => ({ title: a.title, link: a.url, t: +(a.publishTime || a.dateTimestamp) || 0, desc: a.description }));
  if (k.startsWith('bitget')) return (Array.isArray(j?.data) ? j.data : []).map(a => ({ title: a.annTitle, link: a.annUrl, t: +a.cTime || 0, desc: a.annDesc }));
  if (k.startsWith('kucoin')) return (j?.data?.items || []).map(a => ({ title: a.annTitle, link: a.annUrl, t: +a.cTime || 0, desc: a.annDesc }));
  return [];
}
async function loadNews() {
  if (DEMO) { S.news = Mock.news(); S.newsErr = ''; S.newsBad = []; return; }
  if (PX == null) { S.newsErr = '新聞' + PXNEED; return; }
  const out = [], bad = [];
  await Promise.all([
    ...FEEDS.map(async ([src, u]) => {
      try {
        const r = await fetch(PX + '/rss?u=' + encodeURIComponent(u)); if (!r.ok) throw new Error(r.status);
        const it = new DOMParser().parseFromString(await r.text(), 'text/xml').querySelectorAll('item');
        if (!it.length) throw new Error('empty');
        it.forEach(x => {
          const g = t => x.querySelector(t)?.textContent?.trim() || '';
          out.push({ src, kind: 'news', title: nwTxt(g('title')), link: g('link'), t: Date.parse(g('pubDate')) || 0, desc: nwTxt(g('description')).replace(/\s*(The post |本文(最早)?(發佈|發表)於|文章來源|閱讀更多|Continue reading|\[…\]|\[\.\.\.\]).*$/i, '').slice(0, 600) });
        });
      } catch { bad.push(src); }
    }),
    ...ANNS.map(async ([src, ks]) => {
      let n = 0;
      for (const k of ks) {
        try {
          const r = await fetch(PX + '/ann?x=' + k); if (!r.ok) continue;
          for (const a of annParse(k, await r.json())) if (a.title) { out.push({ src, kind: 'ann', title: nwTxt(a.title), link: /^https?:\/\//.test(a.link || '') ? a.link : '', t: a.t, desc: nwTxt(a.desc || '').slice(0, 600) }); n++; }
        } catch { }
      }
      if (!n) bad.push(src);
    }),
  ]);
  S.newsBad = bad;
  const seen = new Set(), L = out.filter(n => n.title && !seen.has(n.title) && seen.add(n.title)).sort((a, b) => b.t - a.t).slice(0, 300);
  if (L.length) { S.news = L; S.newsErr = ''; }
  else S.newsErr = '新聞來源暫時抓不到，5 分鐘後會再試。';
}
// 照數據獵手：一則一行（標籤＋分類＋標題＋重要性＋時間），點開看摘要
const nwTxt = h => { if (!h) return ''; const d = new DOMParser().parseFromString(h, 'text/html'); return (d.body.textContent || '').replace(/\s+/g, ' ').trim(); };
const NW_MKT = /上幣|上架|下架|新增.{0,10}(交易|合約|市場|支援)|永續合約|交易對|Binance|幣安|OKX|Bybit|Upbit|Bithumb|Coinbase|交易所|\b(de)?list(s|ing|ed)?\b/i;
const NW_US = /美股|股價|股市|S&P|標普|納斯達克|那斯達克|道瓊|聯準會|\bFed\b|FOMC|財報|輝達|NVIDIA|特斯拉|微軟|原油|油價|黃金|美債|殖利率|CPI|非農|關稅|\bstocks?\b|Nasdaq|\bDow\b|Treasury|yields?\b|tariff|Tesla/i;
const NW_RISK = /駭|被盜|盜取|漏洞|攻擊|詐騙|凍結|跑路|爆雷|破產|起訴|訴訟|罰款|洗錢|\bhack|exploit|stolen|drain|scam|fraud|lawsuit|\bsued\b|charged|seiz/i;
const NW_HI = /ETF|降息|升息|聯準會|FOMC|下架|暴跌|暴漲|崩跌|崩盤|大漲|大跌|歷史新高|創新高|爆倉|清算|SEC|戰略儲備|rate cut|rate hike|all-time high|record high|crash|plunge|soar|surge|liquidat|delist/i;
const NW_STOP = new Set(['USD', 'USDT', 'USDC', 'ETF', 'SEC', 'CEO', 'NFT', 'DEFI', 'CPI', 'FED', 'IPO', 'GDP', 'THE', 'AND', 'FOR', 'NEW', 'ALL', 'ONE', 'API', 'APP', 'OTC', 'KYC', 'DAO', 'TVL', 'RWA', 'DEX', 'CEX', 'BTC', 'ETH', 'FOMC', 'AI', 'CEO', 'CFO', 'CTO', 'APY', 'APR', 'ATH', 'IRS', 'FBI', 'DOJ', 'CFTC', 'MSTR', 'SOLANA']);
const NWI = '<svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="#cfd8e6"/><rect x="3.5" y="5" width="5" height="3.5" fill="#5b6f91"/><path d="M10 5.5h3M10 7.5h3M3.5 10.5h9" stroke="#5b6f91" stroke-width="1.1"/></svg>';
function nwMeta(n) {
  if (n.cat) return n;
  const T = n.title || '';
  let sym = null;
  {   // 標題提到哪個有合約的幣（$AAVE、ENA…），點開時順便顯示它的行情
    const W = [...T.matchAll(/\$([A-Z][A-Z0-9]{1,9})\b/g), ...T.matchAll(/(?:^|[^A-Za-z0-9$])([A-Z][A-Z0-9]{2,9})(?=[^A-Za-z0-9]|$)/g)].map(m => m[1]);
    for (const w of W) { if (NW_STOP.has(w)) continue; const x = symOf(w); if (x) { sym = x; break; } }
    if (!sym) for (const [b, al] of Object.entries(ALIAS)) if (b !== 'BTC' && b !== 'ETH' && al.some(a => T.includes(a))) { sym = symOf(b); if (sym) break; }
  }
  n.sym = sym;
  n.cat = n.kind === 'ann' || NW_MKT.test(T) ? '市場' : sym ? nm(sym).replace(/^(1000000|1000|1M)(?=[A-Z])/, '') : n.src === 'Yahoo 股市' || NW_US.test(T) ? '美股' : '幣圈';
  n.imp = NW_RISK.test(T) ? '風險事件' : NW_HI.test(T) ? '高重要性' : '一般';
  return n;
}
const nwT = t => { if (!t) return ''; const d = new Date(t), z = x => String(x).padStart(2, '0'); return `${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`; };
const nwFull = t => { if (!t) return ''; const d = new Date(t), z = x => String(x).padStart(2, '0'); return `${d.getFullYear()}/${z(d.getMonth() + 1)}/${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`; };
const nwBadge = (n, x = '') => n.kind === 'ann' ? `<span class="nwb an"><span aria-hidden="true">📣</span>公告${x}</span>` : `<span class="nwb">${NWI}新聞${x}</span>`;
function renderNews() {
  const off = new Set(LS.get('hh_nwoff', [])), bad = S.newsBad || [], all = S.news.map((n, i) => [nwMeta(n), i]), L = all.filter(([n]) => !off.has(n.src));
  const cnt = {}; for (const [n] of all) cnt[n.src] = (cnt[n.src] || 0) + 1;
  $('#newsCnt').textContent = L.length ? `${L.length} 則` : '';
  $('#newsSrcs').innerHTML = NW_SRCS.map(k => `<button class="nwsc${off.has(k) ? '' : ' on'}" data-act="nwsrc" data-k="${esc(k)}" aria-pressed="${!off.has(k)}">${esc(k)} <small>${bad.includes(k) ? '抓不到' : cnt[k] || 0}</small></button>`).join('');
  $('#newsSrc').textContent = `每 5 分鐘更新。交易所公告來自 Bybit、Bitget、KuCoin 的官方公開 API；英文來源維持原文標題。${bad.length ? '暫時抓不到：' + bad.join('、') + '。' : ''}`;
  $('#newsAll').innerHTML = S.newsErr ? `<div class="none">${esc(S.newsErr)}</div>` : L.map(([n, i]) =>
    `<button class="nwi${n.kind === 'ann' ? ' an' : ''}" data-act="nw" data-i="${i}">${nwBadge(n)}<b class="nwc">${esc(n.cat)}</b><span class="nwt">${esc(n.title)}<small>${n.imp}</small></span><time>${nwT(n.t)}</time></button>`).join('') || `<div class="none">${S.news.length ? '來源都關掉了，點上面的來源打開。' : '載入中…'}</div>`;
}
function openNews(i) {
  const n = S.news[i]; if (!n) return;
  nwMeta(n);
  const s = n.sym, ok = /^https?:\/\//.test(n.link);
  let coin = '';
  if (s && (S.live[s] || S.tick[s])) {
    const p = S.live[s] || S.tick[s].last, c24 = S.o24[s] ? pct(S.o24[s], p) : null, c1 = ch1(s);
    coin = `<div class="nwbox"><div class="nwbh"><span aria-hidden="true">📈</span> ${esc(n.cat)} 即時行情</div><div class="nwq"><span><small>價格</small><b>${mxN(p, s)}</b></span><span><small>24H</small><b class="${cls(c24)}">${pcs(c24)}</b></span><span><small>1H</small><b class="${cls(c1)}">${pcs(c1)}</b></span><button class="nwgo" data-act="nwgo" data-s="${s}">開行情圖 <span aria-hidden="true">↗</span></button></div></div>`;
  }
  openModal(`<div class="nwmh">${nwBadge(n, ' · ' + n.imp)}<b>${esc(n.cat)}</b><button class="x" data-act="close" aria-label="關閉">×</button></div>
    <p class="nwmt">${esc(n.title)}</p><small class="nwmd">${nwFull(n.t)}</small>
    <div class="nwbox"><div class="nwbh"><span aria-hidden="true">📝</span> ${n.kind === 'ann' ? '公告內容' : '新聞摘要'}</div><p>${esc(n.desc || (n.kind === 'ann' ? '交易所的公告列表只給標題，詳細內容（時間、交易對）請點原文。' : '這則新聞沒有附摘要，點下面看原文。'))}</p><p class="nwsrc">來源：${esc(n.src)}${ok ? ` · <a href="${esc(n.link)}" target="_blank" rel="noopener">閱讀原文 ↗</a>` : ''}</p></div>${coin}`);
  $('#mbox').classList.add('nwmb');
}

// ---------- 右上角通知 ----------
function toastMsg(head, sym, line) {
  const box = $('#toasts'), el = document.createElement('div');
  el.className = 'toast'; el.dataset.act = 'chart'; el.dataset.s = sym;
  el.innerHTML = `<small><i></i>${esc(head)}</small><b>${esc(nm(sym))}</b><span>${esc(line)}</span><button class="x2" data-act="tclose" aria-label="關閉通知">×</button>`;
  box.prepend(el);
  while (box.children.length > 4) box.lastChild.remove();
  setTimeout(() => el.remove(), 12e3);
}
function toast(a) { toastMsg('⚡ 持倉異常警報', a.sym, `${a.dir === 'up' ? '偏多' : '偏空'}確認 · ${fmtP(a.confPrice)}`); }

function openHist() {
  const live = Object.values(alerts).map(a => ({ ...a, res: '進行中' }));
  const rows = [...live, ...hist].sort((a, b) => b.firstAt - a.firstAt);
  const s = stats();
  const rc = r => r === '成功' ? 'up' : r === '失敗' ? 'dn' : r === '進行中' ? 'gd' : 'mu';
  openModal(`<div class="mh"><div><h2 class="sec">歷史警報紀錄</h2><small>保留 ${CFG.keepDays} 天，存在這台電腦的瀏覽器裡</small></div><div><button class="chip" data-act="clearhist">清除全部</button> <button class="x" data-act="close" aria-label="關閉">×</button></div></div>
    <p class="why">方向確認 ${s.n} 次 · 已結束 ${s.done} 筆 · 成功率 ${s.win == null ? '—' : s.win.toFixed(0) + '%'} · 確認後 1 小時平均 ${s.r60 == null ? '—' : sg(s.r60) + '%'}</p>
    ${rows.length ? rows.map(h => `<div class="hr"><b class="${h.dir === 'up' ? 'up' : 'dn'}">${esc(nm(h.sym))}</b>
      <div>首次警報 ${fmtP(h.firstPrice)} <small>${mdhm(h.firstAt)}</small>${h.confAt ? `<br>方向確認 ${fmtP(h.confPrice)} <small>${mdhm(h.confAt)}</small> · 最大順向 <span class="${cls(h.maxFav)}">${sg(h.maxFav || 0)}%</span>` : ''}</div>
      <div style="text-align:right"><b class="${rc(h.res)}">${h.res}</b>${h.cur != null && h.confAt ? `<br><small>${sg(h.cur)}%</small>` : ''}</div></div>`).join('') : '<p class="empty">還沒有紀錄。開著頁面，警報會自己累積。</p>'}`);
}
function openModal(h) { twkStop(); SG.detId = ''; $('#mbox').classList.remove('wide', 'fngm', 'nwmb', 'tsdm', 'tshmb'); $('#mbox').innerHTML = h; $('#modal').hidden = false; }
function closeModal() { twkStop(); $('#modal').hidden = true; S.det = null; }

// ---------- 倉位計算機 ----------
const LEVS = [5, 10, 20, 50];
function calc() {
  const bal = +$('#cBal').value || 0, risk = +$('#cRisk').value, en = +$('#cEn').value, sl = +$('#cSl').value, lev = +$('#cLev').value;
  $('#cRiskV').textContent = risk + '%';
  $('#cLevV').textContent = lev + 'x';
  const loss = bal * risk / 100, dist = en && sl ? Math.abs(en - sl) / en : 0;
  if (!dist) { $('#cDir').textContent = '輸入進場價和止損價'; return; }
  const pos = loss / dist, mar = pos / lev, sug = Math.max(1, Math.min(125, Math.floor(1 / (2 * dist))));
  const ratio = loss / mar * 100;
  $('#cDir').innerHTML = `方向：<b class="${sl < en ? 'up' : 'dn'}">${sl < en ? '做多' : '做空'}</b>，止損距離 ${(dist * 100).toFixed(2)}%`;
  $('#cSug').textContent = '建議 ≤ ' + sug + 'x';
  $('#cLevs').innerHTML = LEVS.map(l => `<button data-act="lev" data-l="${l}" class="${l === lev ? 'on' : ''}">${l}x</button>`).join('') + `<button data-act="lev" data-l="${sug}" class="${sug === lev ? 'on' : ''}">用建議</button>`;
  $('#oPos').textContent = pos.toFixed(2) + ' USDT';
  $('#oMar').textContent = mar.toFixed(2) + ' USDT';
  $('#oLoss').textContent = '-' + loss.toFixed(2) + ' USDT';
  const z = ratio <= 30 ? ['非常安全', 'up'] : ratio <= 60 ? ['安全', 'up'] : ratio < 90 ? ['危險', 'wn'] : ['會先爆倉', 'dn'];
  $('#oSafe').innerHTML = `<span class="${z[1]}">${ratio.toFixed(0)}% · ${z[0]}</span>`;
  LS.set('hh_calc', { bal, risk, en, sl, lev });
}

// ---------- 事件 ----------
function setView(v) {
  S.view = v;
  for (const id of ['dash', 'mkt', 'chart', 'calc', 'fav']) $('#v-' + id).hidden = id !== v;
  document.querySelectorAll('nav.side button').forEach(b => b.classList.toggle('on', b.dataset.v === (v === 'chart' ? 'mkt' : v)));
  document.body.classList.toggle('cm', v === 'chart');
  if (v === 'chart') showChart(); else { closeKws(); $('#indm').hidden = true; document.title = 'HODL 24/7 數據雷達'; }
  if (v === 'fav') renderFav();
  if (v === 'calc') calc();
  if (v === 'mkt') { renderMkt(); cgLoad(); fngHist().then(renderMkt); mxFill().then(renderMkt).catch(() => { }); }
  window.scrollTo(0, 0);
}
function setTab(t) {
  S.tab = t;
  for (const id of ['oi', 'list', 'sector', 'trend', 'lab', 'us', 'tw', 'heat', 'news']) $('#t-' + id).hidden = id !== t;
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.t === t));
  if (t === 'list') renderList();
  if (t === 'news') renderNews();
  if (t === 'sector') renderSector();
  if (t === 'us') renderUS();
  if (t === 'tw') renderTW();
  if (t === 'heat') renderHeat();
  if (t === 'lab') renderLab();
  if (t === 'trend') renderSig();
  stockLoop();
}
function toggleFav(sym) {
  S.favs = S.favs.includes(sym) ? S.favs.filter(s => s !== sym) : [...S.favs, sym];
  LS.set('hh_favs', S.favs);
  document.querySelectorAll(`.fv[data-s="${sym}"]`).forEach(b => b.classList.toggle('on', S.favs.includes(sym)));
  if (S.view === 'fav') renderFav();
  if (S.view === 'chart' && C.mk === 'fav') renderMk();
  if (S.view === 'dash' && S.tab === 'trend') renderSig();
}

document.addEventListener('click', e => {
  if (!$('#indm').hidden && !e.target.closest('#indm') && !e.target.closest('[data-act=indm]')) { $('#indm').hidden = true; renderCtool(); }
  if (!$('#cset').hidden && !e.target.closest('#cset') && !e.target.closest('[data-k=set]')) { $('#cset').hidden = true; renderCtool(); }
  if (!$('#fly').hidden && !e.target.closest('#fly') && !e.target.closest('[data-act=xp]')) $('#fly').hidden = true;
  const el = e.target.closest('[data-act]');
  if (!el) { if (e.target.id === 'modal') closeModal(); return; }
  const act = el.dataset.act, s = el.dataset.s;
  const k = el.dataset.k;
  if (act.startsWith('mx') && mxAct(act, k)) return;
  if (act === 'nw') return openNews(+el.dataset.i);
  if (act === 'nwsrc') { const off = new Set(LS.get('hh_nwoff', [])); off.has(k) ? off.delete(k) : off.add(k); LS.set('hh_nwoff', [...off]); return renderNews(); }
  if (act === 'nwgo') { closeModal(); return openChart(s); }
  if (act === 'det' || act === 'chart') openChart(s);
  else if (act === 'fav') { e.stopPropagation(); toggleFav(s); }
  else if (act === 'tclose') { e.stopPropagation(); el.parentElement.remove(); }
  else if (act === 'tf') { S.tf[el.dataset.side] = el.dataset.tf; renderTfs(); renderRec(el.dataset.side); }
  else if (act === 'per') { C.iv = k; LS.set('hh_civ', k); renderCtool(); loadChart(); }
  else if (act === 'indm') {
    const m = $('#indm'), r = el.getBoundingClientRect(), p = $('.cmain').getBoundingClientRect();
    m.style.left = Math.max(8, r.left - p.left) + 'px'; m.hidden = !m.hidden; renderInd(); renderCtool();
  }
  else if (act === 'xp') { e.stopPropagation(); openFly(el.dataset.g, el.closest('.dt')); }
  else if (act === 'dt') drawGroup(el.dataset.g);
  else if (act === 'fi') drawGroup(el.dataset.g, k);
  else if (act === 'fb') { const g = DG.find(x => x.items && x.items.some(i => i[0] === k) && !x.act); if (g) { C.sel[g.k] = k; } startTool(C.tool === k ? '' : k); }
  else if (act === 'ob') obar(k, el.dataset.v);
  else if (act === 'undo') undo();
  else if (act === 'redo') redo();
  else if (act === 'ilg') { C.ilg = !C.ilg; renderIlg(); }
  else if (act === 'irm') { C.ind = C.ind.filter(x => x !== k); applyInd(); if (!$('#indm').hidden) renderInd(); }
  else if (act === 'ctl') ctl(k);
  else if (act === 'csym') { $('#mkQ').focus(); }
  else if (act === 'mkt') { C.mk = k; document.querySelectorAll('.mk .st2 button').forEach(b => b.classList.toggle('on', b.dataset.k === k)); renderMk(); }
  else if (act === 'cat') { C.cat = k; renderCats(); renderMk(); }
  else if (act === 'mtab') { C.mtab = k; $('#moBody').scrollTop = 0; renderMo(); }
  else if (act === 'tab') setTab(el.dataset.t);
  else if (act === 'nav') setView(el.dataset.v);
  else if (act === 'scan') scan();
  else if (act === 'hist') openHist();
  else if (act === 'clearhist') { hist = []; saveAlerts(); openHist(); renderStat(); }
  else if (act === 'close') closeModal();
  else if (act === 'car') carGo(CAR.i + +el.dataset.d);
  else if (act === 'cari') carGo(+el.dataset.i);
  else if (act === 'twiv') twkIv(el.dataset.k);
  else if (act === 'optrun') optRun();
  else if (act === 'optjump') document.getElementById('optBox')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  else if (act === 'optapply') { if (OPT.res) { Object.assign(S.lab.cfg.f7p, OPT.res.best, { tf: OPT.res.tf }); LS.set('hh_lab', S.lab.cfg); renderLab(); toastMsg('自動優化', '', '已套用到七因子強化版' + (S.lab.cfg.f7p.live ? '，趨勢訊號會用新參數重算' : '')); if (S.lab.cfg.f7p.live) sgSoon(); } }
  else if (act === 'sgrun') { SG.next = 0; sgRun(); if (!$('#modal').hidden && $('.tsset')) closeModal(); }
  else if (act === 'tsfd') { SGF.d = SGF.d === k ? '' : k; LS.set('hh_sgf', SGF); renderSig(); }
  else if (act === 'tsftf') { SGF.tf = SGF.tf.includes(k) ? SGF.tf.filter(x => x !== k) : [...SGF.tf, k]; LS.set('hh_sgf', SGF); renderSig(); }
  else if (act === 'tshq') { SGF.hq = !SGF.hq; LS.set('hh_sgf', SGF); renderSig(); }
  else if (act === 'tsbell') { SGF.bell = !SGF.bell; LS.set('hh_sgf', SGF); renderSig(); toastMsg('趨勢訊號', '', SGF.bell ? '新訊號通知：開' : '新訊號通知：關'); }
  else if (act === 'tshist') openTsHist();
  else if (act === 'tsset') openTsSet();
  else if (act === 'tsgolab') { closeModal(); setTab('lab'); }
  else if (act === 'tsdet') openTsDet(el.dataset.id);
  else if (act === 'tsshare') tsShare(el.dataset.id);
  else if (act === 'tscalc') { const t = SG.byId.get(el.dataset.id); if (t) openCalc({ sym: t.s, d: t.d, e: t.e, sl: t.open ? (t.stop ?? t.sl) : t.sl, k: t.k }); }
  else if (act === 'dwclose') closeCalc();
  else if (act === 'dwhelp') { const h = $('#dwp .dwhelp'); h.hidden = !h.hidden; }
  else if (act === 'dwlev') { CALC.lev = +el.dataset.v; calcUpd(); }
  else if (act === 'dwsug') { CALC.lev = null; calcUpd(); }
  else if (act === 'dwstep') { const cur = +$('#dwLev').textContent.replace('x', '') || 10; CALC.lev = Math.max(1, Math.min(100, cur + +el.dataset.v)); calcUpd(); }
  else if (act === 'lev') { $('#cLev').value = el.dataset.l; calc(); }
  else if (act === 'labrun') labRun();
  else if (act === 'labflt') { S.lab.flt = k; renderLab(); }
  else if (act === 'secm') { S.sec.mode = k; renderSector(); }
  else if (act === 'seco') { S.sec.open.has(k) ? S.sec.open.delete(k) : S.sec.open.add(k); renderSector(); }
  else if (act === 'stk') openStock(el.dataset.m, k);
  else if (act === 'hmm') { S.hm = { mode: k, grp: '' }; renderHeat(); stockLoop(); }
  else if (act === 'twdel') { e.stopPropagation(); LS.set('hh_tw', LS.get('hh_tw', []).filter(t => t.c !== k)); delete S.tw[k]; renderTW(); }
  else if (act === 'eng') { if (k !== C.eng) { C.eng = k; LS.set('hh_ceng', k); applyEng(); } }
  else if (act === 'src') {
    if (k === SRC.id) return;
    LS.set('hh_src', k);
    const u = new URL(location.href); u.searchParams.delete('src');
    toastMsg('切換資料來源', '', `換成${k === 'okx' ? ' OKX' : '幣安'}，重新載入中…`);
    setTimeout(() => { location.href = u.toString(); }, 300);
  }
  else if (act === 'pxset') openPx();
  else if (act === 'pxtest') pxTest();
  else if (act === 'pxsave' || act === 'pxclear') {
    const u = act === 'pxclear' ? '' : pxClean($('#pxin').value);
    if (u && !/^https:\/\/[^/\s]+$/.test(u)) { $('#pxres').innerHTML = '<p class="dn">網址要長得像 https://hodl-proxy.你的帳號.workers.dev（https 開頭、後面不要有路徑）</p>'; return; }
    LS.set('hh_px', u); toastMsg('連線設定', '', '已儲存，重新載入中…'); setTimeout(() => location.reload(), 300);
  }
  else if (act === 'bell') {
    try { Notification.requestPermission().then(p => { $('#bell').classList.toggle('on', p === 'granted'); }); } catch { }
  }
});
document.addEventListener('change', e => {
  const cs = e.target.dataset?.cs;
  if (cs) { C.set[cs] = cs === 'type' ? e.target.value : e.target.checked; return applySet(); }
  const n = e.target.dataset?.ind; if (!n) return;
  C.ind = e.target.checked ? [...C.ind.filter(x => x !== n), n] : C.ind.filter(x => x !== n);
  applyInd();
});
$('#mkQ').addEventListener('input', renderMk);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { if (!$('#dw').hidden) { closeCalc(); return; } closeModal(); $('#fly').hidden = true; if (!$('#indm').hidden || !$('#cset').hidden) { $('#indm').hidden = true; $('#cset').hidden = true; renderCtool(); } if (C.tool || C.erase) { C.tool = ''; C.erase = false; brushCap(false); renderDraw(); } }
  if (S.view === 'chart' && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  if (document.activeElement === $('#car') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) carGo(CAR.i + (e.key === 'ArrowLeft' ? -1 : 1));
});
$('#car').addEventListener('scroll', () => requestAnimationFrame(carSync));
$('#car').addEventListener('scrollend', () => { CAR.busy = 0; carSync(); });
window.addEventListener('resize', () => { const c = $('#car'); if (c.clientWidth) c.scrollLeft = CAR.i * c.clientWidth; });
$('#lsort').addEventListener('change', renderList);
$('#q').addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  let v = e.target.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!v) return;
  if (!v.endsWith('USDT')) v += 'USDT';
  if (S.tick[v] || S.m[v]) { openChart(v); e.target.value = ''; } else { e.target.value = ''; e.target.placeholder = '找不到 ' + v; }
});
for (const id of ['cBal', 'cRisk', 'cEn', 'cSl', 'cLev']) $('#' + id).addEventListener('input', calc);
try { if (window.Notification && Notification.permission === 'granted') $('#bell').classList.add('on'); } catch { }
{ const c = LS.get('hh_calc', null); if (c) { $('#cBal').value = c.bal; $('#cRisk').value = c.risk; $('#cEn').value = c.en; $('#cSl').value = c.sl; $('#cLev').value = c.lev; } }

// ---------- 幣種板塊 ----------
// 板塊名單照數據獵手（看得到的照抄，看不到的自己補）；只算交易所有這個合約的幣
const SECTORS = [
  ['AI 概念', 'TAO RENDER WLD VIRTUAL ACT GRASS'],
  ['Layer 2', 'ARB OP POL IMX METIS STRK'],
  ['SOL 生態', 'SOL JUP JTO BONK WIF PYTH RAY BOME POPCAT MEW PUMP'],
  ['GameFi', 'AXS SAND MANA GALA ENJ MAGIC'],
  ['RWA', 'ONDO OM PLUME POLYX CFG'],
  ['ETH 生態', 'ETH LDO ENS ETHFI SSV'],
  ['Meme 幣', 'DOGE SHIB PEPE FLOKI TRUMP PENGU NEIRO TURBO'],
  ['DeFi', 'UNI AAVE CRV COMP PENDLE DYDX SUSHI 1INCH SNX'],
  ['Layer 1', 'AVAX ADA DOT NEAR APT SUI TON ATOM TRX SEI'],
  ['BTC 生態', 'BTC ORDI SATS STX'],
  ['基礎設施', 'LINK FIL AR GRT API3 BAND'],
].map(([n, l]) => ({ n, coins: l.split(' ') }));
const symOf = b => { for (const s of [b + 'USDT', '1000' + b + 'USDT', '1000000' + b + 'USDT', '1M' + b + 'USDT']) if (S.tick[s] || S.live[s]) return s; return null; };
const chg24 = s => { const p = px(s), o = S.o24[s]; return o && p ? pct(o, p) : S.tick[s]?.chg24 ?? null; };
const oi1h = s => { const L = D.oi[s]; if (!L || L.length < 2 || Date.now() - L[0][0] < 50 * 60e3) return null; return pct(oiAt(L, Date.now() - 3600e3), L[L.length - 1][1]); };
const avg = a => { const v = a.filter(x => x != null && isFinite(x)); return v.length ? sum(v) / v.length : null; };
S.sec = { mode: 'chg', ord: 'desc', open: new Set() };
function renderSector() {
  const el = $('#t-sector'); if (!el || el.hidden) return;
  const rows = SECTORS.map(g => {
    const coins = g.coins.map(b => ({ b, s: symOf(b) })).filter(x => x.s).map(x => ({ ...x, chg: chg24(x.s), oi: oi1h(x.s), f: S.fund[x.s] }));
    return { ...g, list: coins, chg: avg(coins.map(c => c.chg)), oi: avg(coins.map(c => c.oi)) };
  }).filter(g => g.list.length);
  const k = S.sec.mode, dir = S.sec.ord === 'asc' ? 1 : -1;
  rows.sort((a, b) => (a[k] == null) - (b[k] == null) || (dir < 0 ? b[k] - a[k] : a[k] - b[k]));
  const mx = Math.max(1e-9, ...rows.map(r => Math.abs(r[k] ?? 0)));
  const up = rows.filter(r => r[k] > 0).length, dn = rows.filter(r => r[k] < 0).length;
  const pc = (v, d = 2) => v == null ? '<span class="mu">—</span>' : `<span class="${cls(v)}">${sg(v, d)}%</span>`;
  const head = `<div class="sect"><h3>板塊動能總覽</h3><div class="sbtn"><button data-act="secm" data-k="chg" class="${k === 'chg' ? 'on' : ''}">24H 漲跌</button><button data-act="secm" data-k="oi" class="${k === 'oi' ? 'on' : ''}">OI 1H 增減</button>` +
    `<select id="secOrd" aria-label="排序"><option value="desc" ${S.sec.ord === 'desc' ? 'selected' : ''}>由高到低</option><option value="asc" ${S.sec.ord === 'asc' ? 'selected' : ''}>由低到高</option></select></div></div>` +
    `<div class="secs"><span class="up">${k === 'chg' ? '上漲' : '持倉增加'} ${up} 板塊</span><span class="dn">${k === 'chg' ? '下跌' : '持倉減少'} ${dn} 板塊</span></div>` +
    `<div class="secr sh"><span>板塊</span><span>${k === 'chg' ? '24H 平均漲跌' : 'OI 1H 平均增減'}</span><span>24H 漲跌</span><span>OI 1H</span></div>`;
  const body = rows.map(r => {
    const v = r[k] ?? 0, w = Math.abs(v) / mx * 50, open = S.sec.open.has(r.n);
    const bar = `<i class="${v >= 0 ? 'p' : 'n'}" style="${v >= 0 ? 'left:50%' : `left:${50 - w}%`};width:${w}%"></i>`;
    const coins = open ? `<div class="secc"><div class="seci sh"><span>幣種</span><span>24H漲跌</span><span>費率</span><span>OI COINS 1H</span></div>` +
      r.list.sort((a, b) => (b.chg ?? -99) - (a.chg ?? -99)).map(c => `<div class="seci" data-act="chart" data-s="${esc(c.s)}"><span><b>${esc(c.b)}</b><small>${fmtP(px(c.s))}</small></span><span>${pc(c.chg)}</span><span>${c.f ? pc(c.f * 100, 4) : '<span class="mu">—</span>'}</span><span>${pc(c.oi)}</span></div>`).join('') + '</div>' : '';
    return `<div class="secr ${open ? 'open' : ''}" data-act="seco" data-k="${esc(r.n)}"><b>${esc(r.n)} <em>${open ? '▾' : '▸'}</em></b><div class="sbar">${bar}</div>${pc(r.chg)}${pc(r.oi)}</div>${coins}`;
  }).join('');
  el.innerHTML = `<div class="sech"><h2>加密貨幣板塊</h2><small>點擊板塊標題展開，查看幣種即時數據</small></div><div class="secw">${head}${body}<p class="secn">僅納入有行情的 ${A.name} 合約幣。OI 為持倉增減，非淨資金流；各指標僅平均有效數據。</p></div>`;
}

// ---------- 股票專區：美股代幣（Hyperliquid HIP-3）、台股（證交所即時報價）、市場熱圖 ----------
// 美股分類和中文名（沒列到的放「其他」）
const US_CAT = ['半導體/AI', '科技巨頭', 'ETF', '指數', '加密相關', '商品', 'AI/航太新創', '中概/亞股', '外匯', '其他'];
const US_INFO = {};
for (const [cat, list] of [
  ['半導體/AI', 'NVDA:輝達 AMD:超微 AVGO:博通 TSM:台積電ADR MU:美光 INTC:英特爾 QCOM:高通 ARM:安謀 ASML:艾司摩爾 SMCI:美超微 MRVL:邁威爾 LITE:Lumentum DELL:戴爾 SKHYNIX:SK海力士 SAMSUNG:三星 SNDK:SanDisk WDC:威騰 CRWV:CoreWeave NBIS:Nebius ANET:Arista ALAB:Astera COHR:Coherent PLTR:Palantir DRAM:記憶體ETF AMAT:應材 LRCX:科林 TXN:德儀 ORCL:甲骨文'],
  ['科技巨頭', 'AAPL:蘋果 MSFT:微軟 GOOGL:谷歌 GOOG:谷歌 AMZN:亞馬遜 META:Meta TSLA:特斯拉 NFLX:網飛 CRM:Salesforce ADBE:Adobe UBER:Uber SHOP:Shopify IBM:IBM'],
  ['ETF', 'SPY:標普500 QQQ:納指100 IWM:羅素2000 DIA:道瓊 SOXL:3倍半導體 SOXS:3倍放空半導體 TQQQ:3倍納指 SQQQ:3倍放空納指 SMH:半導體 XLE:能源 XLF:金融 USO:原油 GLD:黃金 SLV:白銀 EWJ:日本 EWY:南韓 EWT:台灣 EWZ:巴西 FXI:中國 KWEB:中概網路 ARKK:方舟創新 UVXY:恐慌指數 TLT:美債20年 KORU:3倍南韓 IBIT:比特幣 ETHA:以太坊'],
  ['指數', 'SP500:標普500 XYZ100:納指100 NDX:納指100 US500:標普500 NAS100:納指100 US30:道瓊 DJI:道瓊 VIX:恐慌指數 JP225:日經225 NIKKEI:日經225 HSI:恒生指數 KOSPI:韓國綜合 TAIEX:台灣加權'],
  ['加密相關', 'MSTR:微策略 COIN:Coinbase HOOD:Robinhood CRCL:Circle GLXY:Galaxy BMNR:BitMine SBET:SharpLink MARA:MARA RIOT:Riot CLSK:CleanSpark IREN:IREN CIFR:Cipher HUT:Hut_8 BLSH:Bullish GEMI:Gemini'],
  ['商品', 'XAU:黃金 GOLD:黃金 XAG:白銀 SILVER:白銀 CL:WTI原油 WTI:WTI原油 BZ:布蘭特原油 BRENT:布蘭特原油 NG:天然氣 NATGAS:天然氣 COPPER:銅 HG:銅 PLATINUM:鉑金 XPT:鉑金 PALLADIUM:鈀金 URANIUM:鈾 COCOA:可可 COFFEE:咖啡 WHEAT:小麥 CORN:玉米'],
  ['AI/航太新創', 'ANTHROPIC:Anthropic OPENAI:OpenAI SPCX:SpaceX SPACEX:SpaceX XAI:xAI ANDURIL:Anduril PERPLEXITY:Perplexity DATABRICKS:Databricks STRIPE:Stripe CEREBRAS:Cerebras MINIMAX:MiniMax ZHIPU:智譜 UNITREE:宇樹 MOONSHOT:月之暗面 KIMI:Kimi DISCORD:Discord RKLB:Rocket_Lab ASTS:AST衛星'],
  ['中概/亞股', 'BABA:阿里巴巴 PDD:拼多多 JD:京東 BIDU:百度 NIO:蔚來 BYD:比亞迪 XPEV:小鵬 LI:理想 TCEHY:騰訊 TENCENT:騰訊 XIAOMI:小米 SMIC:中芯 ZHONGJI:中際旭創 TOYOTA:豐田 SONY:索尼'],
  ['外匯', 'EUR:歐元 JPY:日圓 GBP:英鎊 AUD:澳幣 CAD:加幣 CHF:瑞郎 CNH:人民幣 DXY:美元指數 EURUSD:歐元 USDJPY:日圓 GBPUSD:英鎊'],
]) for (const x of list.split(' ')) { const i = x.indexOf(':'); US_INFO[x.slice(0, i)] = { cat, name: x.slice(i + 1).replace(/_/g, ' ') }; }
for (const k of Object.keys(US_INFO)) if (/ ETF$/.test(US_INFO[k].name) === false && US_INFO[k].cat === 'ETF') US_INFO[k].name += ' ETF';
// TradingView 代號（商品、指數另外對應；新創沒有圖）
const US_TV = { XAU: 'OANDA:XAUUSD', GOLD: 'OANDA:XAUUSD', XAG: 'OANDA:XAGUSD', SILVER: 'OANDA:XAGUSD', CL: 'TVC:USOIL', WTI: 'TVC:USOIL', BZ: 'TVC:UKOIL', BRENT: 'TVC:UKOIL', NG: 'TVC:NATGAS', NATGAS: 'TVC:NATGAS', COPPER: 'COMEX:HG1!', HG: 'COMEX:HG1!', PLATINUM: 'TVC:PLATINUM', XPT: 'TVC:PLATINUM', SP500: 'SP:SPX', US500: 'SP:SPX', XYZ100: 'NASDAQ:NDX', NDX: 'NASDAQ:NDX', NAS100: 'NASDAQ:NDX', US30: 'DJ:DJI', DJI: 'DJ:DJI', VIX: 'TVC:VIX', JP225: 'TVC:NI225', NIKKEI: 'TVC:NI225', HSI: 'TVC:HSI', KOSPI: 'KRX:KOSPI', DXY: 'TVC:DXY', EUR: 'FX:EURUSD', EURUSD: 'FX:EURUSD', JPY: 'FX:USDJPY', USDJPY: 'FX:USDJPY', GBP: 'FX:GBPUSD', GBPUSD: 'FX:GBPUSD', SKHYNIX: 'KRX:000660', SAMSUNG: 'KRX:005930', TSM: 'NYSE:TSM', BYD: 'HKEX:1211', XIAOMI: 'HKEX:1810', TENCENT: 'HKEX:700', ZHONGJI: 'SZSE:300308' };
const usMeta = tk => US_INFO[tk] || { cat: '其他', name: tk };

// 台股：先放常看的 150 檔左右（代號、名稱、上市 tse／上櫃 otc、類別）；可以自己加
const TW_GRP = ['半導體', 'AI伺服器/電腦', '電子零組件/PCB', '通信網路', '光電', '金融', '航運', '重電/綠能', '傳產', '生技', 'ETF', '自選'];
const TW0 = [
  ['半導體', 'tse', '2330 台積電,2454 聯發科,2303 聯電,3711 日月光投控,2379 瑞昱,3034 聯詠,2408 南亞科,3443 創意,3661 世芯-KY,2344 華邦電,2337 旺宏,2449 京元電子,6239 力成,5269 祥碩,6415 矽力*-KY,3035 智原,6770 力積電'],
  ['半導體', 'otc', '5274 信驊,3529 力旺,6488 環球晶,5347 世界,3105 穩懋,8299 群聯,5483 中美晶,3131 弘塑,6187 萬潤,3680 家登,6223 旺矽,4966 譜瑞-KY'],
  ['AI伺服器/電腦', 'tse', '2317 鴻海,2382 廣達,3231 緯創,6669 緯穎,2356 英業達,2357 華碩,2376 技嘉,2377 微星,2353 宏碁,2324 仁寶,4938 和碩,2395 研華,3017 奇鋐,2059 川湖,3653 健策,8210 勤誠,3706 神達'],
  ['AI伺服器/電腦', 'otc', '3324 雙鴻'],
  ['電子零組件/PCB', 'tse', '2308 台達電,2327 國巨,2383 台光電,3037 欣興,2368 金像電,3044 健鼎,2313 華通,8046 南電,3189 景碩,3533 嘉澤,3665 貿聯-KY,2301 光寶科,2492 華新科,2474 可成'],
  ['電子零組件/PCB', 'otc', '6274 台燿'],
  ['通信網路', 'tse', '2345 智邦,2412 中華電,3045 台灣大,4904 遠傳,6285 啟碁'],
  ['光電', 'tse', '3008 大立光,3406 玉晶光,2409 友達,3481 群創,6176 瑞儀'],
  ['光電', 'otc', '8069 元太'],
  ['金融', 'tse', '2881 富邦金,2882 國泰金,2891 中信金,2886 兆豐金,2884 玉山金,2885 元大金,2892 第一金,2880 華南金,2883 凱基金,2887 台新新光金,2890 永豐金,5880 合庫金'],
  ['航運', 'tse', '2603 長榮,2609 陽明,2615 萬海,2618 長榮航,2610 華航'],
  ['重電/綠能', 'tse', '1519 華城,1513 中興電,1503 士電,1504 東元,1514 亞力,1605 華新'],
  ['傳產', 'tse', '1301 台塑,1303 南亞,1326 台化,6505 台塑化,2002 中鋼,1101 台泥,1216 統一,2912 統一超,2207 和泰車,9910 豐泰,1402 遠東新,2105 正新'],
  ['生技', 'tse', '1760 寶齡富錦'],
  ['生技', 'otc', '4743 合一,6472 保瑞,4147 中裕'],
  ['ETF', 'tse', '0050 元大台灣50,006208 富邦台50,0056 元大高股息,00878 國泰永續高股息,00919 群益台灣精選高息,00929 復華台灣科技優息,00713 元大台灣高息低波,00940 元大台灣價值高息,00631L 元大台灣50正2,00632R 元大台灣50反1'],
  ['ETF', 'otc', '00679B 元大美債20年,00687B 國泰20年美債'],
].flatMap(([g, ex, l]) => l.split(',').map(x => { const [c, ...n] = x.split(' '); return { c, n: n.join(' '), ex, g }; }));
const twList = () => { const fix = LS.get('hh_twex', {}), mine = LS.get('hh_tw', []); return [...TW0, ...mine.filter(m => !TW0.some(t => t.c === m.c)).map(m => ({ ...m, g: '自選' }))].map(t => ({ ...t, ex: fix[t.c] || t.ex })); };
const twOpen = () => { const t = new Date(Date.now() + 8 * 3600e3), d = t.getUTCDay(), m = t.getUTCHours() * 60 + t.getUTCMinutes(); return d >= 1 && d <= 5 && m >= 540 && m <= 815; };
S.us = []; S.usAt = 0; S.tw = {}; S.twIdx = {}; S.twAt = 0; S.hm = { mode: 'us', grp: '' };

let HLB = 'https://api.hyperliquid.xyz/info';
async function hl(body) {
  const go = u => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => { if (!r.ok) throw new Error('HL ' + r.status); return r.json(); });
  try { return await go(HLB); }
  catch (e) { if (PX != null && HLB !== PX + '/hl/info') { HLB = PX + '/hl/info'; return go(HLB); } throw e; }
}
async function loadUS() {
  if (S.usBusy) return; S.usBusy = true;
  try {
    let res;
    if (DEMO) res = Mock.hl();
    else {
      const dexs = (await hl({ type: 'perpDexs' })).filter(Boolean).map(d => d.name).filter(Boolean);
      res = (await Promise.all(dexs.map(d => hl({ type: 'metaAndAssetCtxs', dex: d }).then(r => [d, r]).catch(() => null)))).filter(Boolean);
    }
    const m = {};
    for (const [dex, [meta, ctx]] of res) meta.universe.forEach((u, i) => {
      const c = ctx[i]; if (!c || u.isDelisted) return;
      const tk = String(u.name).split(':').pop().toUpperCase(), p = +c.markPx || +c.midPx, pv = +c.prevDayPx, vol = +c.dayNtlVlm || 0;
      if (!p || (S.okSet && S.okSet.has(tk + 'USDT') && !US_INFO[tk])) return;      // 加密幣不算
      if (!m[tk] || vol > m[tk].vol) m[tk] = { tk, dex, coin: u.name, px: p, chg: pv ? (p / pv - 1) * 100 : null, vol, oi: (+c.openInterest || 0) * p, f: +c.funding || 0 };
    });
    S.us = Object.values(m).map(o => ({ ...o, ...usMeta(o.tk) })).sort((a, b) => b.vol - a.vol);
    S.usAt = Date.now(); S.usErr = '';
  } catch (e) { S.usErr = String(e.message || e); console.warn(e); }
  finally { S.usBusy = false; }
}
async function twget(ex) {
  if (DEMO) return Mock.tw(ex);
  if (PX == null) throw new Error('台股' + PXNEED);
  const r = await fetch(PX + '/twse/mis?ex_ch=' + encodeURIComponent(ex));
  if (!r.ok) {
    let why = ''; try { const t = await r.text(); try { why = JSON.parse(t).error || ''; } catch { why = t; } } catch { }
    throw new Error(`證交所 ${r.status}${why ? '：' + String(why).slice(0, 120) : ''}`);
  }
  return r.json();
}
async function loadTW() {
  if (S.twBusy) return; S.twBusy = true;
  try {
    const L = twList(), keys = [...L.map(t => `${t.ex}_${t.c}.tw`), 'tse_t00.tw', 'otc_o00.tw'], got = new Set();
    for (let i = 0; i < keys.length; i += 45) {
      const r = await twget(keys.slice(i, i + 45).join('|'));
      for (const m of r.msgArray || []) { applyTW(m); got.add(m.c); }
    }
    // 上市／上櫃猜錯的換邊再查一次，記起來
    const miss = L.filter(t => !got.has(t.c));
    if (miss.length && !S.twFixed) {
      S.twFixed = true;
      const fix = LS.get('hh_twex', {});
      for (let i = 0; i < miss.length; i += 45) {
        const r = await twget(miss.slice(i, i + 45).map(t => `${t.ex === 'tse' ? 'otc' : 'tse'}_${t.c}.tw`).join('|'));
        for (const m of r.msgArray || []) { applyTW(m); fix[m.c] = m.ex; }
      }
      LS.set('hh_twex', fix);
    }
    S.twAt = Date.now(); S.twErr = '';
  } catch (e) { S.twErr = String(e.message || e); }
  finally { S.twBusy = false; }
}
function applyTW(m) {
  const n = x => { const v = parseFloat(x); return isFinite(v) && v > 0 ? v : null; };
  if (m.c === 't00' || m.c === 'o00') { const p = n(m.z) || S.twIdx[m.c]?.px, y = n(m.y); S.twIdx[m.c] = { px: p, chg: p && y ? (p / y - 1) * 100 : null }; return; }
  const old = S.tw[m.c] || {}, y = n(m.y), p = n(m.z) || old.px || n((m.b || '').split('_')[0]) || n((m.a || '').split('_')[0]) || y;
  const vol = n(m.v) || 0;
  S.tw[m.c] = { c: m.c, n: m.n || old.n, ex: m.ex || old.ex, px: p, y, o: n(m.o) || old.o, h: n(m.h) || old.h, l: n(m.l) || old.l, chg: p && y ? (p / y - 1) * 100 : null, vol, amt: vol * 1000 * (p || 0), t: m.t || '', d: m.d || '' };
}
const usTime = () => S.usAt ? hms(S.usAt) : '—';
function renderUS() {
  const el = $('#t-us'); if (!el || el.hidden) return;
  if (!S.us.length) { el.innerHTML = `<div class="none">${S.usErr ? `美股代幣載入失敗（${esc(S.usErr)}），稍後重試。` : '載入美股代幣中…'}</div>`; return; }
  const q = (S.usQ || '').trim().toUpperCase();
  let i = 0;
  const groups = US_CAT.map(c => [c, S.us.filter(x => x.cat === c && (!q || x.tk.includes(q) || x.name.toUpperCase().includes(q)))]).filter(([, l]) => l.length);
  el.innerHTML = `<div class="stkh"><h2>美股代幣</h2><input id="usQ" placeholder="搜尋代號，例如 NVDA" value="${esc(S.usQ || '')}" autocomplete="off"><small>共 ${S.us.length} 個標的 · 資料：Hyperliquid 永續（HIP-3）· ${usTime()}</small></div>` +
    `<table class="stk"><thead><tr><th>#</th><th>標的</th><th>價格</th><th>漲跌幅</th><th>24H 成交額</th></tr></thead><tbody>` +
    groups.map(([c, l]) => `<tr class="g"><td colspan="5">${esc(c)} <small>${l.length}</small></td></tr>` + l.map(x => `<tr data-act="stk" data-m="us" data-k="${esc(x.tk)}"><td>${++i}</td><td><b>${esc(x.tk)}</b><small>${esc(x.name)}</small></td><td>${fmtP(x.px)}</td><td class="${cls(x.chg)}">${x.chg == null ? '—' : sg(x.chg) + '%'}</td><td>${fmtU(x.vol)}</td></tr>`).join('')).join('') + '</tbody></table>';
  const inp = $('#usQ'); if (S.usFocus) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
}
function renderTW() {
  const el = $('#t-tw'); if (!el || el.hidden) return;
  const L = twList().map(t => ({ ...t, ...(S.tw[t.c] || {}), n: S.tw[t.c]?.n || t.n })).filter(t => t.px);
  if (!L.length) { el.innerHTML = `<div class="none">${S.twErr === '需要 start.bat' ? '台股要用 start.bat 開啟才抓得到（證交所不讓網頁直接連）。' : S.twErr ? `台股載入失敗（${esc(S.twErr)}），稍後重試。` : '載入台股中…'}</div>`; return; }
  const ix = (k, n) => { const v = S.twIdx[k]; return v?.px ? `<div class="twi"><small>${n}</small><b>${v.px.toLocaleString('en-US', { maximumFractionDigits: 2 })}</b><span class="${cls(v.chg)}">${sg(v.chg)}%</span></div>` : ''; };
  const up = L.filter(t => t.chg > 0).length, dn = L.filter(t => t.chg < 0).length, open = twOpen(), last = L.find(t => t.t);
  el.innerHTML = `<div class="stkh"><h2>台股</h2>${ix('t00', '加權指數')}${ix('o00', '櫃買指數')}<div class="twi"><small>這 ${L.length} 檔</small><b><span class="up">漲 ${up}</span> · <span class="dn">跌 ${dn}</span></b></div>` +
    `<small>${open ? `盤中 · 約 ${Math.ceil(twList().length / 45 + 1) * 2} 秒更新一輪` : '已收盤'}${last ? ` · 資料 ${last.d ? last.d.slice(4, 6) + '/' + last.d.slice(6) + ' ' : ''}${last.t}` : ''} · 證交所</small>` +
    `<form class="twadd" data-act="twadd"><input id="twAdd" placeholder="加入代號，例如 2330" inputmode="numeric" autocomplete="off"><button>加入</button></form></div>` +
    `<table class="stk"><thead><tr><th>代號</th><th>名稱</th><th>價格</th><th>漲跌</th><th>漲跌幅</th><th>成交量(張)</th><th>成交額</th></tr></thead><tbody>` +
    TW_GRP.map(g => [g, L.filter(t => t.g === g).sort((a, b) => b.amt - a.amt)]).filter(([, l]) => l.length).map(([g, l]) => `<tr class="g"><td colspan="7">${esc(g)} <small>${l.length}</small></td></tr>` +
      l.map(t => `<tr data-act="stk" data-m="tw" data-k="${esc(t.c)}"><td>${esc(t.c)}</td><td><b>${esc(t.n)}</b>${g === '自選' ? `<button class="twdel" data-act="twdel" data-k="${esc(t.c)}" aria-label="移除 ${esc(t.n)}">×</button>` : ''}</td><td>${t.px.toLocaleString('en-US', { maximumFractionDigits: 2 })}</td><td class="${cls(t.chg)}">${t.y ? (t.px - t.y >= 0 ? '+' : '') + (t.px - t.y).toFixed(2) : '—'}</td><td class="${cls(t.chg)}">${t.chg == null ? '—' : sg(t.chg) + '%'}</td><td>${Math.round(t.vol).toLocaleString('en-US')}</td><td>${twAmt(t.amt)}</td></tr>`).join('')).join('') + '</tbody></table>';
}
const twAmt = v => v >= 1e8 ? (v / 1e8).toFixed(v >= 1e10 ? 0 : 1) + ' 億' : v >= 1e4 ? (v / 1e4).toFixed(0) + ' 萬' : String(Math.round(v));

// 市場熱圖：方塊大小＝成交額，顏色＝漲跌（±5% 封頂）
function squarify(items, x, y, w, h) {
  const out = [], tot = sum(items.map(i => i.v)) || 1, sc = w * h / tot;
  let rest = items.map(it => ({ it, a: it.v * sc })), row = [];
  const worst = (r, len) => { const s = sum(r.map(q => q.a)); let mx = 0, mn = Infinity; for (const q of r) { mx = Math.max(mx, q.a); mn = Math.min(mn, q.a); } return Math.max(len * len * mx / (s * s), s * s / (len * len * mn)); };
  const lay = () => {
    if (!row.length) return;
    const s = sum(row.map(q => q.a));
    if (w >= h) { const cw = s / h; let cy = y; for (const q of row) { const rh = q.a / cw; out.push({ ...q.it, x, y: cy, w: cw, h: rh }); cy += rh; } x += cw; w -= cw; }
    else { const rh = s / w; let cx = x; for (const q of row) { const cw = q.a / rh; out.push({ ...q.it, x: cx, y, w: cw, h: rh }); cx += cw; } y += rh; h -= rh; }
    row = [];
  };
  while (rest.length) { const len = Math.min(w, h), c = rest[0]; if (!row.length || worst([...row, c], len) <= worst(row, len)) { row.push(c); rest.shift(); } else lay(); }
  lay();
  return out;
}
const heatCol = c => {
  if (c == null) return '#2a2a2e';
  const t = Math.min(1, Math.pow(Math.abs(c) / 5, .7)), mix = (a, b) => Math.round(a + (b - a) * t);
  return c >= 0 ? `rgb(${mix(48, 24)},${mix(52, 170)},${mix(56, 74)})` : `rgb(${mix(52, 205)},${mix(48, 38)},${mix(52, 58)})`;
};
function heatItems() {
  if (S.hm.mode === 'tw') return twList().map(t => { const d = S.tw[t.c]; return d?.px ? { k: t.c, label: d.n || t.n, sub: t.c, g: t.g, v: d.amt || 1, chg: d.chg, px: d.px } : null; }).filter(Boolean);
  return S.us.map(x => ({ k: x.tk, label: x.tk, sub: x.name, g: x.cat, v: x.vol || 1, chg: x.chg, px: x.px }));
}
function renderHeat() {
  const el = $('#t-heat'); if (!el || el.hidden) return;
  const tw = S.hm.mode === 'tw', all = heatItems(), G = tw ? TW_GRP : US_CAT;
  const items = all.filter(i => !S.hm.grp || i.g === S.hm.grp);
  const up = all.filter(i => i.chg > 0).length, dn = all.filter(i => i.chg < 0).length, av = avg(all.map(i => i.chg));
  const head = `<div class="stkh"><h2>${tw ? '台股熱圖' : '美股熱圖'}</h2><div class="seg"><button data-act="hmm" data-k="us" class="${tw ? '' : 'on'}">美股</button><button data-act="hmm" data-k="tw" class="${tw ? 'on' : ''}">台股</button></div><small>區塊大小：${tw ? '今日成交額' : '24H 成交額'} · 顏色：${tw ? '今日漲跌' : '24H 漲跌'}</small></div>` +
    `<div class="hmbar"><span>標的 <b>${all.length}</b></span><span class="up">上漲 <b>${up}</b></span><span class="dn">下跌 <b>${dn}</b></span><span>平均 <b class="${cls(av)}">${av == null ? '—' : sg(av) + '%'}</b></span>` +
    `<select id="hmGrp" aria-label="產業"><option value="">全部產業</option>${G.filter(g => all.some(i => i.g === g)).map(g => `<option ${S.hm.grp === g ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select></div>`;
  if (!items.length) { el.innerHTML = head + `<div class="none">${tw ? (S.twErr === '需要 start.bat' ? '台股要用 start.bat 開啟才抓得到。' : '載入台股中…') : (S.usErr ? '美股代幣載入失敗，稍後重試。' : '載入中…')}</div>`; return; }
  const box = el.querySelector('.hm'), W = (box?.clientWidth || el.clientWidth || 1000), H = innerWidth > 900 ? Math.max(520, Math.min(760, innerHeight - 260)) : 520;
  const groups = G.map(g => ({ g, list: items.filter(i => i.g === g).sort((a, b) => b.v - a.v) })).filter(x => x.list.length).map(x => ({ ...x, v: sum(x.list.map(i => i.v)) })).sort((a, b) => b.v - a.v);
  let html = '';
  for (const gr of squarify(groups, 0, 0, W, H)) {
    html += `<div class="hmg" style="left:${gr.x}px;top:${gr.y}px;width:${gr.w}px;height:${gr.h}px">${gr.h > 34 && gr.w > 60 ? `<div class="hmgh"><span>${esc(gr.g)}</span><small>${gr.list.length} 檔</small></div>` : ''}</div>`;
    const top = gr.h > 34 && gr.w > 60 ? 20 : 0;
    for (const c of squarify(gr.list, gr.x + 1, gr.y + top + 1, Math.max(1, gr.w - 2), Math.max(1, gr.h - top - 2))) {
      const big = c.w > 70 && c.h > 46, wid = [...c.label].reduce((n, ch) => n + (/[\u3000-\u9fff]/.test(ch) ? 1 : .62), 0), fs = Math.max(9, Math.min(26, Math.sqrt(c.w * c.h) / 6, (c.w - 8) / Math.max(1, wid)));
      html += `<div class="hmc" data-act="stk" data-m="${tw ? 'tw' : 'us'}" data-k="${esc(c.k)}" data-tip="${esc(`${c.label}${c.sub && c.sub !== c.label ? ' · ' + c.sub : ''}|${c.g}|${c.px}|${c.chg == null ? '' : c.chg}|${c.v}`)}" style="left:${c.x}px;top:${c.y}px;width:${c.w}px;height:${c.h}px;background:${heatCol(c.chg)}">` +
        (c.w > 26 && c.h > 16 ? `<b style="font-size:${fs}px">${esc(c.label)}</b>` : '') + (big ? `<span style="font-size:${Math.max(10, fs * .62)}px">${c.chg == null ? '—' : sg(c.chg) + '%'}</span>${c.h > 70 && c.sub !== c.label ? `<small>${esc(c.sub)}</small>` : ''}` : '') + '</div>';
    }
  }
  el.innerHTML = head + `<div class="hm" style="height:${H}px">${html}<div class="hmtip" hidden></div></div><div class="hmleg"><small>${tw ? '證交所即時報價（常看的台股，可在「台股」頁加自選）' : 'Hyperliquid 美股代幣池'} · 點方塊看圖</small><span>-5%</span>${[-5, -3, -1, 0, 1, 3, 5].map(v => `<i style="background:${heatCol(v)}"></i>`).join('')}<span>+5%</span></div>`;
  if (!box) requestAnimationFrame(() => { const b = el.querySelector('.hm'); if (b && Math.abs(b.clientWidth - W) > 4) renderHeat(); });
}
// 熱圖滑過顯示資訊
document.addEventListener('mousemove', e => {
  const c = e.target.closest && e.target.closest('.hmc'), tip = document.querySelector('.hmtip');
  if (!tip) return;
  if (!c) { tip.hidden = true; return; }
  const [n, g, p, ch, v] = c.dataset.tip.split('|'), tw = S.hm.mode === 'tw', box = c.parentElement.getBoundingClientRect();
  tip.innerHTML = `<b>${esc(n)}</b><div><span>${esc(g)}</span><span class="${cls(+ch)}">${ch === '' ? '—' : sg(+ch) + '%'}</span></div><div><span>價格</span><span>${tw ? (+p).toLocaleString('en-US', { maximumFractionDigits: 2 }) : fmtP(+p)}</span></div><div><span>${tw ? '成交額' : '24H 成交額'}</span><span>${tw ? twAmt(+v) : fmtU(+v)}</span></div>`;
  tip.hidden = false;
  const P = c.parentElement, sc = box.width / (P.offsetWidth || box.width) || 1;   // 頁面有縮放時換回 CSS 像素
  const x = (e.clientX - box.left) / sc + 14, y = (e.clientY - box.top) / sc + 14;
  tip.style.left = Math.min(x, P.offsetWidth - 200) + 'px'; tip.style.top = Math.min(y, P.offsetHeight - 110) + 'px';
});
// 點個股：小視窗＋TradingView 圖
// ---------- 台股 K 線 ----------
// TradingView 的免費嵌入圖沒有台股的資料授權（會顯示 This symbol isn't available here），
// 所以台股改用內建圖表：日 K 來自證交所／櫃買中心官方盤後資料（start.bat 的本機伺服器一次抓一個月），
// 盤中最後一根用證交所即時報價；週 K、月 K 用日 K 合併。
const TWK = { tok: 0, chart: null, el: null, code: '', ex: '', name: '', iv: 'D', days: [], msg: '', from: '', done: false, timer: 0, err: 0 };
const TWK_MONTHS = 24, TWIV = { D: '日K', W: '週K', M: '月K' };
const twYm = back => { const t = new Date(Date.now() + 8 * 3600e3); t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() - back); return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}`; };
const twTs = ds => Date.parse(ds + 'T00:00:00+08:00');
const twToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const twK = x => ({ timestamp: twTs(x[0]), open: x[1], high: x[2], low: x[3], close: x[4], volume: x[5], turnover: x[6] });
const twPx = v => v == null ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: v < 1000 ? 2 : 0, maximumFractionDigits: 2 });
async function twDay(ex, code, ym) {
  if (DEMO) { await new Promise(r => setTimeout(r, 40)); return Mock.twDay(code, ym); }
  if (PX == null) throw new Error('台股' + PXNEED);
  const r = await fetch(PX + `/twse/day?ex=${ex}&code=${encodeURIComponent(code)}&ym=${ym}`);
  let j = {}; try { j = await r.json(); } catch { }
  if (r.status === 404) throw new Error(PX === '' ? '本機伺服器還是舊版（沒有台股日 K 功能）：把黑色視窗關掉，重新執行 start.bat' : 'Cloudflare 轉接是舊版：把 README 附的 worker.js 重新貼上、部署');
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j.bars || [];
}
// 今天盤中的那一根（官方日 K 收盤後才會有今天）
function twLive() {
  const d = S.tw[TWK.code], today = twToday(), last = TWK.days[TWK.days.length - 1];
  if (!d?.px || !d.d || `${d.d.slice(0, 4)}-${d.d.slice(4, 6)}-${d.d.slice(6, 8)}` !== today || (last && last[0] >= today)) return null;
  const o = d.o || d.px;
  return [today, o, Math.max(d.h || d.px, o, d.px), Math.min(d.l || d.px, o, d.px), d.px, d.vol || 0, d.amt || 0];
}
const twAll = () => { const lv = twLive(); return lv ? [...TWK.days, lv] : TWK.days; };
const twKey = (ds, iv) => { if (iv === 'M') return ds.slice(0, 7); const t = twTs(ds), w = new Date(t + 8 * 3600e3).getUTCDay(); return t - ((w + 6) % 7) * 864e5; };
function twAgg(days, iv) {
  if (iv === 'D') return days.map(twK);
  const out = []; let cur = null, ck = null;
  for (const x of days) {
    const k = twKey(x[0], iv);
    if (k !== ck) { ck = k; cur = twK(x); out.push(cur); continue; }
    cur.high = Math.max(cur.high, x[2]); cur.low = Math.min(cur.low, x[3]); cur.close = x[4]; cur.volume += x[5]; cur.turnover += x[6];
  }
  return out;
}
function twkStop() {
  TWK.tok++; clearInterval(TWK.timer); TWK.timer = 0;
  if (TWK.chart) { try { klinecharts.dispose(TWK.el); } catch { } TWK.chart = null; }
}
function twkOpen(code, ex, name) {
  twkStop();
  Object.assign(TWK, { code, ex, name, days: [], msg: '', from: '', done: false, err: 0 });
  const box = $('#tvm');
  box.innerHTML = `<div class="twkb">${Object.entries(TWIV).map(([k, l]) => `<button data-act="twiv" data-k="${k}" class="${k === TWK.iv ? 'on' : ''}">${l}</button>`).join('')}<span id="twks"></span></div><div class="twkc" id="twkc"></div>`;
  if (!DEMO && PX == null) { $('#twkc').innerHTML = '<div class="none">台股 K 線' + esc(PXNEED) + '</div>'; return; }
  if (!window.klinecharts) { $('#twkc').innerHTML = '<div class="none">圖表元件沒載入：確認 vendor 資料夾裡有 klinecharts.min.js</div>'; return; }
  try { klinecharts.registerLocale('zh-TW', { time: '時間：', open: '開：', high: '高：', low: '低：', close: '收：', volume: '量：', change: '漲跌：', turnover: '額：' }); } catch { }
  const st = KSTY();
  st.candle.type = 'candle_solid';
  st.candle.tooltip = { ...st.candle.tooltip, custom: ({ prev, current: k }) => {
    const base = prev?.close || k.open, ch = k.close - base, col = ch >= 0 ? UPC : DNC, f = (t, v) => ({ title: { text: t, color: col }, value: { text: twPx(v), color: col } });
    return [
      { title: { text: `${TWK.code} ${TWK.name} · ${TWIV[TWK.iv]}`, color: '#ece8df' }, value: '' },
      f('開=', k.open), f('高=', k.high), f('低=', k.low), f('收=', k.close),
      { title: '', value: { text: `${ch >= 0 ? '+' : ''}${twPx(ch)} (${sg(ch / base * 100)}%)`, color: col } },
      { title: { text: '成交量 ', color: '#ece8df' }, value: { text: Math.round(k.volume).toLocaleString('en-US') + ' 張', color: '#ece8df' } },
    ];
  } };
  st.crosshair = { ...st.crosshair, show: true, horizontal: { ...st.crosshair.horizontal, line: { ...st.crosshair.horizontal.line, show: true } }, vertical: { ...st.crosshair.vertical, line: { ...st.crosshair.vertical.line, show: true } } };
  TWK.el = $('#twkc');
  TWK.chart = klinecharts.init(TWK.el, { locale: 'zh-TW', timezone: 'Asia/Taipei', styles: st });
  TWK.chart.setPriceVolumePrecision(2, 0);
  TWK.chart.createIndicator({ name: 'MA', calcParams: [5, 10, 20, 60] }, true, { id: 'candle_pane' });
  TWK.chart.createIndicator('VOL', false, { height: 80 });
  twkBar();
  const tok = TWK.tok;
  twkLoad(tok);
  TWK.timer = setInterval(() => twkLiveTick(tok), 5e3);
}
async function twkLoad(tok) {
  const seen = new Set(); let empty = 0;
  for (let b = 0; b < TWK_MONTHS; b++) {
    let bars;
    try { bars = await twDay(TWK.ex, TWK.code, twYm(b)); }
    catch (e) {
      if (tok !== TWK.tok) return;
      TWK.msg = TWK.days.length ? `更早的月份暫時抓不到（${e.message}）` : `日 K 抓不到：${e.message}`;
      if (!TWK.days.length) $('#twkc').insertAdjacentHTML('beforeend', `<div class="none twke">${esc(TWK.msg)}</div>`);
      twkBar(); return;
    }
    if (tok !== TWK.tok) return;
    const add = bars.filter(x => !seen.has(x[0]));
    if (!add.length) { if (b > 0 && ++empty >= (TWK.days.length ? 2 : 3)) break; continue; }   // 上市以前的月份：連續沒資料就停
    empty = 0; add.forEach(x => seen.add(x[0]));
    const first = !TWK.days.length;
    TWK.days = [...add, ...TWK.days].sort((a, c) => a[0] < c[0] ? -1 : 1);
    TWK.from = TWK.days[0][0];
    if (first || TWK.iv !== 'D') TWK.chart.applyNewData(twAgg(twAll(), TWK.iv), false);
    else TWK.chart.applyMoreData(add.map(twK), false);   // 往前補，不會跳回最新
    twkBar();
  }
  if (tok !== TWK.tok) return;
  TWK.done = true;
  if (!TWK.days.length) { TWK.msg = '查不到這檔的日 K（剛上市或代號、上市／上櫃不對）'; $('#twkc').insertAdjacentHTML('beforeend', `<div class="none twke">${esc(TWK.msg)}</div>`); }
  twkBar();
}
function twkLiveTick(tok) {
  if (tok !== TWK.tok || !TWK.chart || !TWK.days.length) return;
  const lv = twLive(); if (!lv) return;
  const L = twAgg(twAll(), TWK.iv); TWK.chart.updateData(L[L.length - 1]);
}
function twkBar() {
  const el = $('#twks'); if (!el) return;
  const src = TWK.ex === 'otc' ? '櫃買中心' : '證交所', live = twLive();
  el.textContent = TWK.days.length ? `${TWK.from.replace(/-/g, '/')} 起 · ${TWK.days.length} 天${TWK.done ? '' : ' · 往前載入中…'}${live ? ' · 今天盤中' : ''}${TWK.msg && TWK.days.length ? ' · ' + TWK.msg : ''}` : TWK.msg ? '' : `向${src}抓日 K 中…`;
  document.querySelectorAll('#tvm .twkb [data-act=twiv]').forEach(b => b.classList.toggle('on', b.dataset.k === TWK.iv));
}
function twkIv(iv) {
  if (!TWIV[iv] || !TWK.chart) return;
  TWK.iv = iv; LS.set('hh_twiv', iv);
  if (TWK.days.length) TWK.chart.applyNewData(twAgg(twAll(), iv), false);
  twkBar();
}
TWK.iv = TWIV[LS.get('hh_twiv', 'D')] ? LS.get('hh_twiv', 'D') : 'D';
addEventListener('resize', () => TWK.chart?.resize());

function openStock(m, k) {
  let h, tv;
  if (m === 'tw') {
    const t = twList().find(x => x.c === k), d = S.tw[k] || {};
    tv = `${(d.ex || t?.ex) === 'otc' ? 'TPEX' : 'TWSE'}:${k}`;
    h = `<h3>${esc(k)} ${esc(d.n || t?.n || '')} <small>${esc(t?.g || '')} · ${(d.ex || t?.ex) === 'otc' ? '上櫃' : '上市'}</small></h3>` +
      `<div class="sst"><div><small>價格</small><b>${d.px ? d.px.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—'}</b></div><div><small>漲跌幅</small><b class="${cls(d.chg)}">${d.chg == null ? '—' : sg(d.chg) + '%'}</b></div><div><small>成交量</small><b>${d.vol ? Math.round(d.vol).toLocaleString('en-US') + ' 張' : '—'}</b></div><div><small>成交額</small><b>${d.amt ? twAmt(d.amt) : '—'}</b></div></div>` +
      `<div class="tvm twk" id="tvm"></div><p class="slk"><small>日 K：${(d.ex || t?.ex) === 'otc' ? '櫃買中心' : '證交所'}官方盤後資料，盤中最後一根用即時報價</small><a href="https://tw.stock.yahoo.com/quote/${esc(k)}" target="_blank" rel="noopener">Yahoo 股市 ↗</a><a href="https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tv)}" target="_blank" rel="noopener">TradingView ↗</a></p>`;
  } else {
    const x = S.us.find(u => u.tk === k); if (!x) return;
    tv = US_TV[k] || (x.cat === 'AI/航太新創' ? '' : k);
    h = `<h3>${esc(k)} <small>${esc(x.name)} · ${esc(x.cat)}</small></h3>` +
      `<div class="sst"><div><small>價格</small><b>${fmtP(x.px)}</b></div><div><small>24H 漲跌</small><b class="${cls(x.chg)}">${x.chg == null ? '—' : sg(x.chg) + '%'}</b></div><div><small>24H 成交額</small><b>${fmtU(x.vol)}</b></div><div><small>持倉量</small><b>${fmtU(x.oi)}</b></div><div><small>資金費率</small><b class="${cls(x.f)}">${sg(x.f * 100, 4)}%</b></div></div>` +
      (tv ? '<div class="tvm" id="tvm"></div>' : '<div class="none">這是還沒上市的公司，TradingView 沒有它的圖。</div>') +
      `<p class="slk"><small>圖表是正股走勢；價格、成交額是 Hyperliquid 永續（${esc(x.coin)}）</small><a href="https://app.hyperliquid.xyz/trade/${encodeURIComponent(x.coin)}" target="_blank" rel="noopener">Hyperliquid ↗</a></p>`;
  }
  openModal(`<button class="mx" data-act="close" aria-label="關閉">×</button><div class="smod">${h}</div>`);
  $('#mbox').classList.add('wide');
  if (m === 'tw') { const t = twList().find(x => x.c === k), d = S.tw[k] || {}; twkOpen(k, (d.ex || t?.ex) === 'otc' ? 'otc' : 'tse', d.n || t?.n || ''); return; }
  if (tv) {
    const box = $('#tvm');
    box.innerHTML = '<div class="tradingview-widget-container"><div class="tradingview-widget-container__widget"></div></div>';
    const sc = document.createElement('script');
    sc.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js'; sc.async = true;
    sc.innerHTML = JSON.stringify({ autosize: true, symbol: tv, interval: m === 'tw' ? 'D' : '60', timezone: 'Asia/Taipei', theme: 'dark', style: '1', locale: 'zh_TW', backgroundColor: 'rgba(18, 18, 20, 1)', hide_side_toolbar: true, allow_symbol_change: false, save_image: false, calendar: false, support_host: 'https://www.tradingview.com' });
    sc.onerror = () => { box.innerHTML = '<div class="none">TradingView 圖表載入失敗。</div>'; };
    box.firstChild.appendChild(sc);
  }
}
// 股票資料多久更新：只有在看股票頁時才抓（台股盤中 10 秒、收盤後 5 分；美股 30 秒）
function stockLoop() {
  if (S.view !== 'dash') return;
  const t = S.tab, now = Date.now();
  const needUS = t === 'us' || (t === 'heat' && S.hm.mode === 'us'), needTW = t === 'tw' || (t === 'heat' && S.hm.mode === 'tw');
  if (needUS && now - S.usAt > 30e3 && !S.usBusy) loadUS().then(() => { renderUS(); renderHeat(); });
  if (needTW && now - S.twAt > (twOpen() ? (S.twErr ? 30e3 : 1e3) : 300e3) && !S.twBusy) loadTW().then(() => { renderTW(); renderHeat(); });   // 盤中一輪抓完就接著抓
}

// ---------- 策略實驗室：同一批幣、同樣手續費，回測五個策略；勾「套用到趨勢訊號」的策略會在趨勢訊號頁即時跑 ----------
// 規則寫死在這裡（趨勢訊號也用同一份）：
//  突破 v4：收盤突破前 N 根最高／最低＋EMA 濾網，下一根開盤進場，初始停損 ATR×2，之後 ATR×3 移動停損（或固定 2R 停利）
//  均線 30/300：快線上穿慢線做多、下穿做空，反向訊號就換邊；保護停損 ATR×2
//  SMC：4H 結構定方向，15 分收盤突破擺動高點（低點）後，等回踩這段的 FIB 0.5 掛單進場；
//       停損在這段起點外，TP1／TP2／TP3＝1R／2R／3R 各出三分之一，TP1 後停損移到進場價（平保）
// 七因子原版的參數（強化版全部關掉＝原版）
const F7BASE = { th: 4, trend: false, htf: 'off', btc: false, adx: 0, ext: 0, minr: 0, exit: 'rr', sl: 1.5, rr: 2, cd: 0, tmax: 0, rev: 'flip' };
const LAB0 = {
  coins: 30, fee: 0.05,
  bo: { on: true, tf: '4h', days: 365, n: 20, ema: 200, sl: 2, trail: 3, exit: 'trail' },
  ma: { on: true, tf: '1h', days: 180, fast: 30, slow: 300, type: 'sma', sl: 2 },
  smc: { on: true, btf: '4h', etf: '15m', days: 90, piv: 5, fib: 0.5, wait: 32 },
  f7: { on: true, tf: '15m', days: 60, th: 4, sl: 1.5, rr: 2, rb: 55, rs: 45 },
  t31: { on: true, tf: '15m', days: 60, sw: 4, big: 50, agree: 4, pd: true, risk: 3, age: 150, be: true, fvg: .2, mode: 'both' },
  rz: { on: true, tf: '15m', ftf: '4h', days: 60, adx: 20, exit: 'rr', sl: 1.5, rr: 2 },
  qqe: { on: true, tf: '15m', days: 60, rsi: 14, sf: 5, q: 4.238, exit: 'rr', sl: 1.5, rr: 2 },
  f7b: { on: true, tf: '1h', days: 90, th: 4, sl: 1.5, rr: 2, rb: 55, rs: 45 },
  f7p: { on: true, tf: '15m', days: 60, ...F7BASE, trend: true, htf: '1h', btc: true, adx: 20, ext: 2.5, minr: .4, exit: 'be', cd: 8, optDays: 90 },
  mtf: { on: true, tf: '15m', days: 60, fast: 9, slow: 21, ob: 75, os: 25, mtf: 0, exit: 'rr', sl: 1.5, rr: 2 },
  lux: { on: true, tf: '15m', days: 60, swing: 50, sweep: true, sw: 20, disp: true, dk: 1, trend: false, pd: true, entry: 'edge', wait: 30, tp1: 1, minrr: 2, sess: false },
  sgDays: 7, sgCoins: 30,
};
const LABKEYS = ['bo', 'ma', 'smc', 'lux', 'f7', 'f7b', 'f7p', 't31', 'rz', 'qqe', 'mtf'];
for (const k of LABKEYS) LAB0[k].live = false;
const LABN = { bo: '突破 v4（4H）', ma: '均線 30/300', smc: 'SMC（4H 方向＋15 分進場）', f7: '七因子投票', f7b: '七因子投票（第二份）', f7p: '七因子強化版', t31: '紅綠燈 3+1', rz: '趨勢共振', qqe: 'QQE', mtf: '趨勢 MTF（EMA 9/21）', lux: 'LuxAlgo SMC' };
const LABC = { bo: '#d6b25e', ma: '#22d3ee', smc: '#a855f7', f7: '#f97316', f7b: '#c4b5fd', f7p: '#fbbf24', t31: '#ec4899', rz: '#84cc16', qqe: '#60a5fa', mtf: '#34d399', lux: '#818cf8' };
const labTf = k => { const p = S.lab.cfg[k]; return k === 'smc' ? p.etf : p.tf; };   // 進場用的週期
const TFN = { '5m': '5 分', '15m': '15 分', '30m': '30 分', '1h': '1H', '4h': '4H', '1d': '日線' };
S.lab = { cfg: (() => { const c = LS.get('hh_lab', {}), o = { ...LAB0, ...c }; for (const k of LABKEYS) o[k] = { ...LAB0[k], ...(c[k] || {}) }; return o; })(), run: false, prog: '', res: LS.get('hh_labres', null), flt: 'all' };
const LABK = new Map();
let labT = 0;
async function labGet(path) {
  for (let tries = 0; ; tries++) {
    const now = Date.now(), t = Math.max(now, labT + 260); labT = t;         // 每秒最多 4 次，不跟即時更新搶額度
    if (t > now) await new Promise(r => setTimeout(r, t - now));
    try { return await get(path); }
    catch (e) {
      const m = String(e.message || e);
      if (tries < 6 && (/429|418|等待中/.test(m))) { await new Promise(r => setTimeout(r, Math.max(5e3, (S.banUntil || 0) - Date.now() + 1e3))); continue; }
      throw e;
    }
  }
}
// 往回翻頁抓 K 線（幣安一次最多 1000 根）；OKX 的幣名在幣安可能是 1000XXX
const kRow = x => [+x[0], +x[1], +x[2], +x[3], +x[4], +x[5]];
async function klFetch(sym, iv, bars) {
  if (DEMO) return { bs: sym, B: Mock.get(`/fapi/v1/klines?symbol=${sym}&interval=${iv}&limit=${bars}`).map(kRow) };
  let out = [], bs = sym, end = 0;
  while (out.length < bars) {
    const lim = Math.min(1000, bars - out.length);
    let k;
    try { k = await labGet(`/fapi/v1/klines?symbol=${bs}&interval=${iv}&limit=${lim}${end ? '&endTime=' + end : ''}`); }
    catch (e) { if (!out.length && bs === sym && /400/.test(String(e.message))) { bs = '1000' + sym; continue; } throw e; }
    if (!k.length) break;
    out = k.concat(out); end = +k[0][0] - 1;
    if (k.length < lim) break;
  }
  return { bs, B: out.map(kRow) };
}
async function labK(sym, iv, bars) {
  const key = `${sym}|${iv}`, c = LABK.get(key);
  if (c && c.want >= bars) return c.B.length > bars ? c.B.slice(-bars) : c.B;
  const { B } = await klFetch(sym, iv, bars);
  LABK.set(key, { B, want: bars });
  return B;
}
// 每個策略要哪些週期、各幾根（days 天＋暖機）
function labNeed(k, p, days) {
  const N = (tf, warm) => Math.ceil(days * 864e5 / IVMS[tf]) + warm;
  if (k === 'bo') return [[p.tf, N(p.tf, p.ema + p.n + 30)]];
  if (k === 'ma') return [[p.tf, N(p.tf, p.slow + 30)]];
  if (k === 'smc') return [[p.etf, N(p.etf, 60)], [p.btf, N(p.btf, 120)]];
  if (k === 'f7' || k === 'f7b') return [[p.tf, N(p.tf, 160)]];
  if (k === 'f7p') return [[p.tf, N(p.tf, 160)], ...['1h', '4h'].filter(tf => tf !== p.tf).map(tf => [tf, N(tf, 80)])];
  if (k === 'rz') return p.ftf === p.tf ? [[p.tf, N(p.tf, 600)]] : [[p.tf, N(p.tf, 600)], [p.ftf, N(p.ftf, 500)]];
  if (k === 'qqe') return [[p.tf, N(p.tf, 200)]];
  if (k === 'lux') return [[p.tf, N(p.tf, 400)]];
  if (k === 'mtf') return [[p.tf, N(p.tf, 150)], ...(p.mtf ? MTFTF.filter(tf => tf !== p.tf).map(tf => [tf, N(tf, 150)]) : [])];
  return [[p.tf, N(p.tf, 12 * p.big)], ...T31TF.filter(tf => tf !== p.tf).map(tf => [tf, N(tf, 120)])];
}
// 跑一個策略（回測和趨勢訊號共用）；kf(週期, 根數) 負責給 K 線
async function runStrat(k, sym, p, fee, days, kf, kfB) {
  const need = labNeed(k, p, days), K = i => kf(need[i][0], need[i][1]);
  if (k === 'f7p') {
    const B = await K(0), nH = tf => need.find(x => x[0] === tf)?.[1] || need[0][1], H1 = p.tf === '1h' ? B : await kf('1h', nH('1h')), H4 = p.tf === '4h' ? B : await kf('4h', nH('4h'));
    const BT = sym === 'BTCUSDT' ? H1 : await kfB('1h', nH('1h'));
    return f7sim(f7prep(sym, B, H1, H4, BT, IVMS[p.tf]), p, fee);
  }
  if (k === 'bo') return btBO(sym, await K(0), p, fee);
  if (k === 'ma') return btMA(sym, await K(0), p, fee);
  if (k === 'smc') return btSMC(sym, await K(0), await K(1), p, fee, IVMS[p.etf], IVMS[p.btf]);
  if (k === 'f7' || k === 'f7b') return btF7(sym, await K(0), p, fee, IVMS[p.tf], k);
  if (k === 'rz') { const B = await K(0); return btRZ(sym, B, p.ftf === p.tf ? B : await K(1), p, fee, IVMS[p.tf], IVMS[p.ftf]); }
  if (k === 'qqe') return btQQE(sym, await K(0), p, fee, IVMS[p.tf]);
  if (k === 'lux') return btLux(sym, await K(0), p, fee, IVMS[p.tf]);
  if (k === 'mtf') {
    const B = await K(0), LT = [];
    if (p.mtf) for (const tf of MTFTF) { const H = tf === p.tf ? B : await kf(tf, need.find(x => x[0] === tf)[1]), st = mtfLight(H, p); LT.push(H.map((b, i) => [b[0] + IVMS[tf], st[i]])); }
    return btMTF(sym, B, LT, p, fee, IVMS[p.tf]);
  }
  const E = await K(0), LT = [];
  for (const tf of T31TF) LT.push(biasLine(tf === p.tf ? E : await kf(tf, need.find(x => x[0] === tf)[1]), IVMS[tf], p.sw));
  return bt31(sym, E, LT, p, fee, IVMS[p.tf]);
}
const emaA = (a, n) => { const o = new Array(a.length), k = 2 / (n + 1); let e = a[0]; for (let i = 0; i < a.length; i++) { e = i ? a[i] * k + e * (1 - k) : a[i]; o[i] = e; } return o; };
const smaA = (a, n) => { const o = new Array(a.length).fill(NaN); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) o[i] = s / n; } return o; };
const atrA = (B, n = 14) => { const o = new Array(B.length); let a = 0; for (let i = 0; i < B.length; i++) { const h = B[i][2], l = B[i][3], pc = i ? B[i - 1][4] : B[i][1], tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)); a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n; o[i] = a; } return o; };
// 一筆交易：分批出場 parts=[[比例, 價格]]；R 已扣手續費（進出場各收 fee）
function mkTrade(k, sym, pos, t1, why, fee) {
  const ex = sum(pos.parts.map(([f, p]) => f * p)), r = sum(pos.parts.map(([f, p]) => f * pos.d * (p - pos.e))) / pos.risk - fee * (pos.e + ex) / pos.risk;
  return { k, s: sym, d: pos.d, t0: pos.t0, e: pos.e, sl: pos.sl0, t1, x: ex / (sum(pos.parts.map(p => p[0])) || 1), r, why, ...(pos.tps ? { tps: pos.tps, hit: pos.hit || 0 } : {}), ...(pos.tp ? { tp: pos.tp } : {}) };
}
const openTrade = (k, sym, pos, B, fee) => {
  const last = B[B.length - 1][4], left = 1 - sum(pos.parts.map(p => p[0])), p2 = { ...pos, parts: [...pos.parts, [left, last]] };
  return { ...mkTrade(k, sym, p2, B[B.length - 1][0], '進行中', fee), open: true, stop: pos.s, tps: pos.tps, tp: pos.tp || 0, risk: pos.risk, left, hit: pos.hit || 0,
    done: sum(pos.parts.map(([f, p]) => f * pos.d * (p - pos.e))) };
};
const rsiA = (a, n = 14) => { const o = new Array(a.length).fill(50); let g = 0, l = 0; for (let i = 1; i < a.length; i++) { const d = a[i] - a[i - 1], u = Math.max(d, 0), w = Math.max(-d, 0); if (i <= n) { g += u / n; l += w / n; } else { g = (g * (n - 1) + u) / n; l = (l * (n - 1) + w) / n; } if (i >= n) o[i] = l ? 100 - 100 / (1 + g / l) : 100; } return o; };
const stdA = (a, n) => { const o = new Array(a.length).fill(NaN); for (let i = n - 1; i < a.length; i++) { let m = 0; for (let j = i - n + 1; j <= i; j++) m += a[j]; m /= n; let v = 0; for (let j = i - n + 1; j <= i; j++) v += (a[j] - m) ** 2; o[i] = Math.sqrt(v / n); } return o; };
function btBO(sym, B, p, fee) {
  const c = B.map(b => b[4]), em = emaA(c, p.ema), at = atrA(B), T = [];
  let pos = null;
  for (let i = Math.max(p.ema, p.n) + 1; i < B.length; i++) {
    const [t, o, h, l] = B[i];
    if (pos) {
      const hitS = pos.d > 0 ? l <= pos.s : h >= pos.s, hitT = pos.tp && (pos.d > 0 ? h >= pos.tp : l <= pos.tp);
      if (hitS) { pos.parts.push([1, pos.d > 0 ? Math.min(o, pos.s) : Math.max(o, pos.s)]); T.push(mkTrade('bo', sym, pos, t, pos.s === pos.sl0 ? '止損' : '移動停損', fee)); pos = null; }
      else if (hitT) { pos.parts.push([1, pos.d > 0 ? Math.max(o, pos.tp) : Math.min(o, pos.tp)]); T.push(mkTrade('bo', sym, pos, t, '止盈', fee)); pos = null; }
      else if (p.exit === 'trail') {
        pos.ext = pos.d > 0 ? Math.max(pos.ext, h) : Math.min(pos.ext, l);
        const ns = pos.ext - pos.d * p.trail * at[i];
        pos.s = pos.d > 0 ? Math.max(pos.s, ns) : Math.min(pos.s, ns);
      }
      if (pos) continue;
    }
    if (i + 1 >= B.length) break;
    let hh = -Infinity, ll = Infinity;
    for (let j = i - p.n; j < i; j++) { hh = Math.max(hh, B[j][2]); ll = Math.min(ll, B[j][3]); }
    const d = c[i] > hh && c[i] > em[i] ? 1 : c[i] < ll && c[i] < em[i] ? -1 : 0;
    if (d) { const e = B[i + 1][1], risk = p.sl * at[i]; if (risk > 0) pos = { d, t0: B[i + 1][0], e, s: e - d * risk, sl0: e - d * risk, risk, ext: e, tp: p.exit === 'fixed' ? e + d * 2 * risk : 0, parts: [] }; }
  }
  if (pos) T.push(openTrade('bo', sym, pos, B, fee));
  return T;
}
function btMA(sym, B, p, fee) {
  const c = B.map(b => b[4]), F = (p.type === 'ema' ? emaA : smaA)(c, p.fast), Sl = (p.type === 'ema' ? emaA : smaA)(c, p.slow), at = atrA(B), T = [];
  let pos = null;
  for (let i = p.slow + 1; i < B.length; i++) {
    const [t, o, h, l] = B[i];
    if (pos && p.sl > 0 && (pos.d > 0 ? l <= pos.s : h >= pos.s)) { pos.parts.push([1, pos.d > 0 ? Math.min(o, pos.s) : Math.max(o, pos.s)]); T.push(mkTrade('ma', sym, pos, t, '止損', fee)); pos = null; }
    if (i + 1 >= B.length) break;
    const d = F[i - 1] <= Sl[i - 1] && F[i] > Sl[i] ? 1 : F[i - 1] >= Sl[i - 1] && F[i] < Sl[i] ? -1 : 0;
    if (!d || isNaN(Sl[i - 1])) continue;
    const e = B[i + 1][1];
    if (pos && pos.d !== d) { pos.parts.push([1, e]); T.push(mkTrade('ma', sym, pos, B[i + 1][0], '反向訊號', fee)); pos = null; }
    if (!pos) { const risk = (p.sl > 0 ? p.sl : 2) * at[i]; if (risk > 0) pos = { d, t0: B[i + 1][0], e, s: e - d * risk, sl0: e - d * risk, risk, parts: [] }; }
  }
  if (pos) T.push(openTrade('ma', sym, pos, B, fee));
  return T;
}
// 擺動點：k 的高點是前後 L 根裡最高，到 k+L 才確認（不偷看未來）
function pivots(B, L) {
  const ph = new Array(B.length).fill(null), pl = new Array(B.length).fill(null);
  for (let k = L; k < B.length - L; k++) {
    let hi = true, lo = true;
    for (let j = k - L; j <= k + L; j++) { if (j === k) continue; if (j < k ? B[j][2] >= B[k][2] : B[j][2] > B[k][2]) hi = false; if (j < k ? B[j][3] <= B[k][3] : B[j][3] < B[k][3]) lo = false; }   // 一樣高時算左邊那根
    if (hi) ph[k + L] = { i: k, v: B[k][2] };
    if (lo) pl[k + L] = { i: k, v: B[k][3] };
  }
  return { ph, pl };
}
// 大週期方向：收盤站上最近擺動高點＝偏多，跌破最近擺動低點＝偏空
function biasLine(H, msH, L = 3) {
  const { ph, pl } = pivots(H, L), out = [];
  let sh = null, sl = null, b = 0;
  for (let i = 0; i < H.length; i++) {
    if (ph[i]) sh = ph[i].v; if (pl[i]) sl = pl[i].v;
    if (sh != null && H[i][4] > sh) b = 1; else if (sl != null && H[i][4] < sl) b = -1;
    out.push([H[i][0] + msH, b]);                                             // 這根收盤之後才知道
  }
  return out;
}
function btSMC(sym, E, H, p, fee, msE, msH) {
  const at = atrA(E), { ph, pl } = pivots(E, p.piv), bl = biasLine(H, msH), T = [];
  let bi = 0, bias = 0, lastPH = null, lastPL = null, setup = null, pos = null;
  for (let i = p.piv * 2 + 15; i < E.length; i++) {
    const [t, o, h, l, c] = E[i], tc = t + msE;
    while (bi < bl.length && bl[bi][0] <= tc) bias = bl[bi++][1];
    if (ph[i]) lastPH = { ...ph[i], used: false };
    if (pl[i]) lastPL = { ...pl[i], used: false };
    if (pos) {
      const d = pos.d, left = 1 - sum(pos.parts.map(x => x[0]));
      if (d > 0 ? l <= pos.s : h >= pos.s) {
        pos.parts.push([left, d > 0 ? Math.min(o, pos.s) : Math.max(o, pos.s)]);
        T.push(mkTrade('smc', sym, pos, t, pos.hit ? '平保' : '止損', fee)); pos = null; continue;
      }
      while (pos.hit < 3 && (d > 0 ? h >= pos.tps[pos.hit] : l <= pos.tps[pos.hit])) { pos.parts.push([1 / 3, pos.tps[pos.hit]]); pos.hit++; }
      if (pos.hit >= 3) { T.push(mkTrade('smc', sym, pos, t, '止盈', fee)); pos = null; continue; }
      if (pos.hit >= 1) pos.s = pos.e;                                        // TP1 之後平保（下一根起生效）
      continue;
    }
    if (setup) {
      const d = setup.d;
      const entry = d > 0 ? setup.hi - p.fib * (setup.hi - setup.lo) : setup.lo + p.fib * (setup.hi - setup.lo);
      const stop = d > 0 ? setup.lo - .1 * at[i] : setup.hi + .1 * at[i];
      if (d > 0 ? l <= entry : h >= entry) {
        const e = d > 0 ? Math.min(o, entry) : Math.max(o, entry), risk = d * (e - stop);
        setup = null;
        if (risk <= 0 || risk / e < .001 || risk / e > .06) continue;
        pos = { d, t0: t, e, s: stop, sl0: stop, risk, tps: [1, 2, 3].map(k => e + d * k * risk), hit: 0, parts: [] };
        if (d > 0 ? l <= stop : h >= stop) { pos.parts.push([1, stop]); T.push(mkTrade('smc', sym, pos, t, '止損', fee)); pos = null; }   // 同一根就打到停損：當作虧
        continue;
      }
      if (d > 0) setup.hi = Math.max(setup.hi, h); else setup.lo = Math.min(setup.lo, l);
      if (i > setup.exp || bias !== d || (d > 0 ? l < setup.lo : h > setup.hi)) setup = null;
      continue;
    }
    const pc = E[i - 1][4];
    if (bias > 0 && lastPH && !lastPH.used && c > lastPH.v && pc <= lastPH.v) {
      let lo = Infinity; for (let j = lastPH.i; j <= i; j++) lo = Math.min(lo, E[j][3]);
      lastPH.used = true;
      if (h - lo >= at[i]) setup = { d: 1, lo, hi: h, exp: i + p.wait };
    } else if (bias < 0 && lastPL && !lastPL.used && c < lastPL.v && pc >= lastPL.v) {
      let hi = -Infinity; for (let j = lastPL.i; j <= i; j++) hi = Math.max(hi, E[j][2]);
      lastPL.used = true;
      if (hi - l >= at[i]) setup = { d: -1, lo: l, hi, exp: i + p.wait };
    }
  }
  if (pos) { const o = openTrade('smc', sym, pos, E, fee); o.why = pos.hit ? `進行中（TP${pos.hit}）` : '進行中'; T.push(o); }
  else if (setup) {
    const d = setup.d, entry = d > 0 ? setup.hi - p.fib * (setup.hi - setup.lo) : setup.lo + p.fib * (setup.hi - setup.lo);
    const sl0 = d > 0 ? setup.lo : setup.hi;
    T.push({ k: 'smc', s: sym, d, t0: E[E.length - 1][0], e: entry, sl: sl0, r: 0, why: '等回踩掛單', open: true, wait: true, tps: [1, 2, 3].map(k => entry + k * (entry - sl0)) });
  }
  return T;
}
// 七因子投票（BTC 7-Factor Intelligence V1 的 Pine 原樣照搬）：
//  趨勢 EMA21/55、動能 RSI＋MACD 柱、均值回歸 布林 20/2、突破 唐奇安 20、SMC 掃前高／前低（擺動 3）、放量 1.5 倍、波動擴張 ATR 1.1 倍
//  多（空）票數 ≥ 門檻且多過對方、而且上一根還不是 → 訊號那根收盤價進場；停損 ATR×sl、止盈 sl×rr；出現反向訊號就換邊
//  （Pine 原版只畫參考線不模擬出場，出場規則是這裡補的）
function btF7(sym, B, p, fee, ms, k = 'f7') {
  const n = B.length, C = B.map(b => b[4]), V = B.map(b => b[5]);
  const eF = emaA(C, 21), eS = emaA(C, 55), rsi = rsiA(C, 14), m1 = emaA(C, 12), m2 = emaA(C, 26), macd = m1.map((x, i) => x - m2[i]), sgl = emaA(macd, 9);
  const bas = smaA(C, 20), sd = stdA(C, 20), at = atrA(B, 14), atM = smaA(at, 20), vM = smaA(V, 20), { ph, pl } = pivots(B, 3), T = [];
  let lH = null, lL = null, pL = false, pS = false, pos = null;
  const out = (t, px, why) => { pos.parts.push([1 - sum(pos.parts.map(x => x[0])), px]); T.push(mkTrade(k, sym, pos, t, why, fee)); pos = null; };
  for (let i = 21; i < n; i++) {
    const [t, o, h, l, c] = B[i];
    if (ph[i]) lH = ph[i].v;
    if (pl[i]) lL = pl[i].v;
    if (pos) {   // 上一根收盤掛好的停損／止盈；同一根兩個都碰到當作先停損
      if (pos.d > 0 ? l <= pos.s : h >= pos.s) out(t, pos.d > 0 ? Math.min(o, pos.s) : Math.max(o, pos.s), '止損');
      else if (pos.d > 0 ? h >= pos.tp : l <= pos.tp) out(t, pos.d > 0 ? Math.max(o, pos.tp) : Math.min(o, pos.tp), '止盈');
    }
    let dh = -Infinity, dl = Infinity;
    for (let j = i - 20; j < i; j++) { dh = Math.max(dh, B[j][2]); dl = Math.min(dl, B[j][3]); }
    const hi = macd[i] - sgl[i], up = bas[i] + 2 * sd[i], dn = bas[i] - 2 * sd[i], vx = V[i] > vM[i] * 1.5, ax = at[i] > atM[i] * 1.1;
    const nL = (eF[i] > eS[i] && c > eF[i]) + (rsi[i] > p.rb && hi > 0) + (l < dn && c > dn && rsi[i] < 45) + (c > dh) + (lL != null && l < lL && c > lL) + (vx && c > o) + (ax && c > eF[i]);
    const nS = (eF[i] < eS[i] && c < eF[i]) + (rsi[i] < p.rs && hi < 0) + (h > up && c < up && rsi[i] > 55) + (c < dl) + (lH != null && h > lH && c < lH) + (vx && c < o) + (ax && c < eF[i]);
    const L = nL >= p.th && nL > nS, Sx = nS >= p.th && nS > nL, goL = L && !pL, goS = Sx && !pS;
    pL = L; pS = Sx;
    if (i < 150 || !(goL || goS)) continue;
    const d = goL ? 1 : -1, risk = at[i] * p.sl;
    if (!(risk > 0) || (pos && pos.d === d)) continue;               // 已經有同向單就不加碼
    if (pos) out(t + ms, c, '反向訊號');
    pos = { d, t0: t + ms, e: c, s: c - d * risk, sl0: c - d * risk, risk, tp: c + d * risk * p.rr, tps: [c + d * risk * p.rr], hit: 0, parts: [], why: `${d > 0 ? nL : nS}/7 票` };
  }
  if (pos) { const o = openTrade(k, sym, pos, B, fee); o.why = `進行中（${pos.why}）`; T.push(o); }
  return T;
}
// 七因子強化版：七個因子跟原版一模一樣，另外加濾網和出場方式（每一個都可以關掉；全部關掉＋固定 RR＝原版）
//  先把每檔的指標算好（f7prep），優化時同一份資料可以很快跑很多組參數（f7sim）
const htfDir = (H, msH) => { const C = H.map(b => b[4]), a = emaA(C, 21), b = emaA(C, 55); return H.map((x, i) => [x[0] + msH, a[i] > b[i] ? 1 : a[i] < b[i] ? -1 : 0]); };
// 大週期：用「這根 K 收盤時已經收盤」的那根大週期 K（不偷看）
const alignDir = (B, ms, L) => { const o = new Int8Array(B.length); let j = 0, v = 0; for (let i = 0; i < B.length; i++) { const tc = B[i][0] + ms; while (j < L.length && L[j][0] <= tc) v = L[j++][1]; o[i] = v; } return o; };
function f7prep(sym, B, H1, H4, BT, ms) {
  const n = B.length, C = B.map(b => b[4]), V = B.map(b => b[5]);
  const eF = emaA(C, 21), eS = emaA(C, 55), rsi = rsiA(C, 14), m1 = emaA(C, 12), m2 = emaA(C, 26), macd = m1.map((x, i) => x - m2[i]), sgl = emaA(macd, 9);
  const bas = smaA(C, 20), sd = stdA(C, 20), at = atrA(B, 14), atM = smaA(at, 20), vM = smaA(V, 20), { ph, pl } = pivots(B, 3);
  const nL = new Int8Array(n), nS = new Int8Array(n), tL = new Uint8Array(n), tS = new Uint8Array(n);
  let lH = null, lL = null;
  for (let i = 21; i < n; i++) {
    const o = B[i][1], h = B[i][2], l = B[i][3], c = B[i][4];
    if (ph[i]) lH = ph[i].v;
    if (pl[i]) lL = pl[i].v;
    let dh = -Infinity, dl = Infinity;
    for (let j = i - 20; j < i; j++) { dh = Math.max(dh, B[j][2]); dl = Math.min(dl, B[j][3]); }
    const hi = macd[i] - sgl[i], up = bas[i] + 2 * sd[i], dn = bas[i] - 2 * sd[i], vx = V[i] > vM[i] * 1.5, ax = at[i] > atM[i] * 1.1;
    tL[i] = eF[i] > eS[i] && c > eF[i]; tS[i] = eF[i] < eS[i] && c < eF[i];
    nL[i] = tL[i] + (rsi[i] > 55 && hi > 0) + (l < dn && c > dn && rsi[i] < 45) + (c > dh) + (lL != null && l < lL && c > lL) + (vx && c > o) + (ax && c > eF[i]);
    nS[i] = tS[i] + (rsi[i] < 45 && hi < 0) + (h > up && c < up && rsi[i] > 55) + (c < dl) + (lH != null && h > lH && c < lH) + (vx && c < o) + (ax && c < eF[i]);
  }
  return { sym, B, ms, nL, nS, tL, tS, at, eF, adx: adxA(B, 14), h1: alignDir(B, ms, htfDir(H1, 36e5)), h4: alignDir(B, ms, htfDir(H4, 144e5)), bt: alignDir(B, ms, htfDir(BT, 36e5)) };
}
// 模擬；a～b＝只收這段時間進場的單（優化分訓練期／測試期用）
function f7sim(P, v, fee, a = -Infinity, b = Infinity, k = 'f7p') {
  const { sym, B, ms, nL, nS, tL, tS, at, eF, adx, h1, h4, bt } = P, n = B.length, T = [];
  let pL = false, pS = false, pos = null, cool = 0, i = 0;
  const fill = (o, px, d, stop) => stop ? (d > 0 ? Math.min(o, px) : Math.max(o, px)) : (d > 0 ? Math.max(o, px) : Math.min(o, px));
  const out = (t, px, why) => {
    pos.parts.push([1 - sum(pos.parts.map(x => x[0])), px]);
    const tr = mkTrade(k, sym, pos, t, why, fee);
    if (pos.t0 >= a && pos.t0 < b) T.push(tr);
    if (tr.r < 0 && v.cd) cool = i + v.cd;
    pos = null;
  };
  for (i = 21; i < n; i++) {
    const t = B[i][0], o = B[i][1], h = B[i][2], l = B[i][3], c = B[i][4];
    if (pos) {   // 出場：上一根收盤掛好的單；同一根碰到停損和停利當作先停損
      const d = pos.d;
      if (d > 0 ? l <= pos.s : h >= pos.s) out(t, fill(o, pos.s, d, true), Math.abs(pos.s - pos.e) < 1e-12 && (pos.hit || pos.trl) ? '平保' : pos.trl ? '移動停損' : pos.hit ? `TP${pos.hit} 後止損` : '止損');
      else if (v.exit === 'rr') { if (d > 0 ? h >= pos.tp : l <= pos.tp) out(t, fill(o, pos.tp, d), '止盈'); }
      else if (v.exit === 'be') {
        if (!pos.hit && (d > 0 ? h >= pos.tps[0] : l <= pos.tps[0])) { pos.parts.push([.5, fill(o, pos.tps[0], d)]); pos.hit = 1; }
        if (pos.hit && (d > 0 ? h >= pos.tps[1] : l <= pos.tps[1])) out(t, fill(o, pos.tps[1], d), '止盈');
        else if (pos.hit && !pos.be) { pos.be = true; pos.s = pos.e; }        // 下一根起保本
      } else {                                                                // 移動停損：賺到 1R 後，停損跟在最高（低）點後面 1R
        pos.x = d > 0 ? Math.max(pos.x, h) : Math.min(pos.x, l);
        if (d * (pos.x - pos.e) >= pos.risk) { const ns = pos.x - d * pos.risk, st = d > 0 ? Math.max(pos.s, ns, pos.e) : Math.min(pos.s, ns, pos.e); if (st !== pos.s) { pos.s = st; pos.trl = true; } }
      }
      if (pos && v.tmax && !pos.hit && !pos.trl && i - pos.i0 >= v.tmax) out(t + ms, c, '時間到');
    }
    const L = nL[i] >= v.th && nL[i] > nS[i], Sx = nS[i] >= v.th && nS[i] > nL[i], goL = L && !pL, goS = Sx && !pS;
    pL = L; pS = Sx;
    if (i < 150 || !(goL || goS)) continue;
    const d = goL ? 1 : -1, risk = at[i] * v.sl;
    if (!(risk > 0) || (pos && pos.d === d) || i < cool) continue;
    if (v.trend && !(d > 0 ? tL[i] : tS[i])) continue;                       // 一定要有趨勢票
    if (v.htf === '1h' ? h1[i] !== d : v.htf === '4h' ? h4[i] !== d : false) continue;   // 大週期同向
    if (v.btc && sym !== 'BTCUSDT' && bt[i] !== d) continue;                 // BTC 1H 同向
    if (v.adx && adx[i] < v.adx) continue;                                    // 趨勢夠強
    if (v.ext && Math.abs(c - eF[i]) > v.ext * at[i]) continue;              // 不追高／殺低
    if (v.minr && risk / c * 100 < v.minr) continue;                         // 止損太近：手續費吃太多
    if (pos) { if (v.rev !== 'flip') continue; out(t + ms, c, '反向訊號'); }
    const tp = c + d * risk * v.rr;
    pos = { d, i0: i, t0: t + ms, e: c, s: c - d * risk, sl0: c - d * risk, risk, x: c, hit: 0, parts: [], ...(v.exit === 'rr' ? { tp, tps: [tp] } : v.exit === 'be' ? { tps: [c + d * risk, tp] } : {}) };
  }
  if (pos && b === Infinity) T.push(openTrade(k, sym, pos, B, fee));
  return T;
}
// 市場結構（Pine 的 f_ms）：擺動高低點被收盤突破 → 跟原方向同向＝BOS、反向＝CHoCH；記住最近的擺動點和那根 K 的另一端
function msLine(B, L) {
  const { ph, pl } = pivots(B, L), out = new Array(B.length);
  let lH = null, lHbot = null, lHbar = 0, lL = null, lLtop = null, lLbar = 0, hBr = false, lBr = false, tr = 0;
  for (let i = 0; i < B.length; i++) {
    if (ph[i]) { lH = ph[i].v; lHbot = B[ph[i].i][3]; lHbar = ph[i].i; hBr = false; }
    if (pl[i]) { lL = pl[i].v; lLtop = B[pl[i].i][2]; lLbar = pl[i].i; lBr = false; }
    const c = B[i][4]; let cu = false, cd = false, bu = false, bd = false;
    if (lH != null && !hBr && c > lH) { cu = tr === -1; bu = tr === 1; tr = 1; hBr = true; }
    else if (lL != null && !lBr && c < lL) { cd = tr === 1; bd = tr === -1; tr = -1; lBr = true; }
    out[i] = { cu, cd, bu, bd, lH, lHbot, lHbar, lL, lLtop, lLbar };
  }
  return out;
}
// 紅綠燈 3+1（使用者的 Pine 策略照搬）：
//  紅綠燈＝日／4H／1H／30 分／15 分 各自的結構方向，同向 ≥ agree 顆才順勢；
//  CHoCH 開設置（OB＝這段結構的最低／最高那根 K）→ 之後要有同向 BOS 和 OB 之後的 FVG → 價格回測 OB 且收盤收回 → 訊號那根收盤價進場
//  過濾：折價區做多／溢價區做空（大結構 FIB 0.5）、風險 ≤ ATR×risk、設置 age 根內有效；停損在 OB 外
//  TP1／TP2／TP3＝1R／2R／3R 出 40%／30%／30%，TP1 後剩下的移到保本（下一根起）
const T31TF = ['1d', '4h', '1h', '30m', '15m'], T31P = [.4, .3, .3];
function bt31(sym, E, LT, p, fee, msE) {
  const at = atrA(E, 14), mi = msLine(E, p.sw), mb = msLine(E, p.big), T = [], li = LT.map(() => 0), lv = LT.map(() => 0);
  let setup = 0, sCh = false, sBos = false, sFvg = false, obTop = NaN, obBot = NaN, obBar = 0, setupBar = 0, bullBar = -1, bearBar = -1, pos = null, cons = 0;
  const out = (t, px, why) => { pos.parts.push([1 - sum(pos.parts.map(x => x[0])), px]); T.push(mkTrade('t31', sym, pos, t, why, fee)); pos = null; };
  for (let i = 2; i < E.length; i++) {
    const [t, o, h, l, c] = E[i], tc = t + msE;
    for (let k = 0; k < LT.length; k++) while (li[k] < LT[k].length && LT[k][li[k]][0] <= tc) lv[k] = LT[k][li[k]++][1];
    const g = lv.filter(v => v === 1).length, r = lv.filter(v => v === -1).length;
    cons = g >= p.agree ? 1 : r >= p.agree ? -1 : 0;
    if (pos) {   // 出場：上一根收盤掛好的單；同一根碰到停損和停利當作先停損
      const d = pos.d, stop = pos.s;
      if (d > 0 ? l <= stop : h >= stop) out(t, d > 0 ? Math.min(o, stop) : Math.max(o, stop), pos.hit ? (pos.be ? '平保' : `TP${pos.hit} 後止損`) : '止損');
      else {
        while (pos.hit < 3 && (d > 0 ? h >= pos.tps[pos.hit] : l <= pos.tps[pos.hit])) { pos.parts.push([T31P[pos.hit], d > 0 ? Math.max(o, pos.tps[pos.hit]) : Math.min(o, pos.tps[pos.hit])]); pos.hit++; }
        if (pos.hit >= 3) { T.push(mkTrade('t31', sym, pos, t, '止盈', fee)); pos = null; }
        else if (pos.hit >= 1 && p.be && !pos.be) { pos.be = true; pos.s = pos.e; }
      }
    }
    const M = mi[i], W = mb[i];
    if (l > E[i - 2][2] && l - E[i - 2][2] > p.fvg * at[i]) bullBar = i;
    if (h < E[i - 2][3] && E[i - 2][3] - h > p.fvg * at[i]) bearBar = i;
    if (M.cu && M.lL != null) { setup = 1; sCh = true; sBos = sFvg = false; obTop = M.lLtop; obBot = M.lL; obBar = M.lLbar; setupBar = i; }
    else if (M.cd && M.lH != null) { setup = -1; sCh = true; sBos = sFvg = false; obTop = M.lH; obBot = M.lHbot; obBar = M.lHbar; setupBar = i; }
    if ((M.bu && setup === 1) || (M.bd && setup === -1)) sBos = true;
    if (setup === 1 && !sFvg && bullBar >= obBar) sFvg = true;
    if (setup === -1 && !sFvg && bearBar >= obBar) sFvg = true;
    if (setup === 1 && c < obBot) setup = 0;                            // OB 失效
    if (setup === -1 && c > obTop) setup = 0;
    if (setup !== 0 && i - setupBar > p.age) setup = 0;                 // 設置過期
    if (!(setup !== 0 && sCh && sBos && sFvg)) continue;
    const eq = W.lH != null && W.lL != null ? (W.lH + W.lL) / 2 : null, mid = (obTop + obBot) / 2;
    const fL = setup === 1 && l <= obTop && c > obTop && (!p.pd || eq == null || mid <= eq) && (p.risk <= 0 || c - obBot <= p.risk * at[i]);
    const fS = setup === -1 && h >= obBot && c < obBot && (!p.pd || eq == null || mid >= eq) && (p.risk <= 0 || obTop - c <= p.risk * at[i]);
    if (!fL && !fS) continue;
    const d = fL ? 1 : -1;
    setup = 0;                                                          // 回測過就用掉（逆勢也一樣）
    if (cons !== d || (p.mode === 'long' && d < 0) || (p.mode === 'short' && d > 0)) continue;
    const sl = d > 0 ? obBot : obTop, risk = d * (c - sl);
    if (!(risk > 0) || (pos && pos.d === d)) continue;
    if (pos) out(tc, c, '反向訊號');
    pos = { d, t0: tc, e: c, s: sl, sl0: sl, risk, tps: [1, 2, 3].map(k => c + d * k * risk), hit: 0, be: false, parts: [] };
  }
  if (pos) { const o = openTrade('t31', sym, pos, E, fee); o.why = pos.hit ? `進行中（TP${pos.hit} ✓${pos.be ? '，已保本' : ''}）` : '進行中'; T.push(o); }
  if (setup !== 0 && sCh && sBos && sFvg && cons === setup && !(pos && pos.d === setup))
    T.push({ k: 't31', s: sym, d: setup, t0: E[setupBar][0] + msE, e: setup > 0 ? obTop : obBot, sl: setup > 0 ? obBot : obTop, r: 0, why: '條件齊，等回測 OB', open: true, wait: true, tps: [1, 2, 3].map(k => (setup > 0 ? obTop : obBot) + setup * k * (obTop - obBot)) });
  return T;
}
// 只有進場訊號的指標（Pine 原版不模擬出場）共用的出場引擎：
//  sig[i]＝第 i 根收盤的訊號（1 多、-1 空）→ 那根收盤價進場；停損 ATR×sl（也是 1R）
//  exit：rr＝止盈 rr 倍 R、反向訊號就換邊；flip＝只有反向訊號才出（停損保護）；st＝keep(i, d) 不成立就在收盤出場
function btSig(k, sym, B, sig, p, fee, ms, warm, keep, keepWhy = '燈變色') {
  const at = atrA(B, 14), T = [];
  let pos = null;
  const out = (t, px, why) => { pos.parts.push([1 - sum(pos.parts.map(x => x[0])), px]); T.push(mkTrade(k, sym, pos, t, why, fee)); pos = null; };
  for (let i = 1; i < B.length; i++) {
    const [t, o, h, l, c] = B[i];
    if (pos) {   // 上一根收盤掛好的停損／止盈；同一根兩個都碰到當作先停損
      if (pos.d > 0 ? l <= pos.s : h >= pos.s) out(t, pos.d > 0 ? Math.min(o, pos.s) : Math.max(o, pos.s), '止損');
      else if (pos.tp && (pos.d > 0 ? h >= pos.tp : l <= pos.tp)) out(t, pos.d > 0 ? Math.max(o, pos.tp) : Math.min(o, pos.tp), '止盈');
    }
    if (pos && keep && !keep(i, pos.d)) out(t + ms, c, keepWhy);
    const d = sig[i];
    if (!d || i < warm || (pos && pos.d === d)) continue;
    const risk = at[i] * Math.max(.5, p.sl);
    if (!(risk > 0)) continue;
    if (pos) out(t + ms, c, '反向訊號');
    const tp = p.exit === 'rr' ? c + d * risk * p.rr : 0;
    pos = { d, t0: t + ms, e: c, s: c - d * risk, sl0: c - d * risk, risk, tp, ...(tp ? { tps: [tp] } : {}), hit: 0, parts: [] };
  }
  if (pos) T.push(openTrade(k, sym, pos, B, fee));
  return T;
}
// Crypto Trend & MTF Dashboard（Pine 照搬）：
//  快線 EMA 上穿慢線 EMA、ATR(14) 高於它的 21 根均值（波動放大）、RSI(14) < 超買 → 做多；下穿、ATR 高、RSI > 超賣 → 做空
//  面板的多時框燈號（同一套 EMA＋ATR 算法）原版只顯示不過濾；這裡可以選「同向至少幾顆」當濾網（30 分／1H／4H／日線，5 分資料量太大不算）
const MTFTF = ['30m', '1h', '4h', '1d'];
function mtfLight(H, p) {   // 1 多、-1 空、0 盤整（波動不夠或均線打平）
  const C = H.map(b => b[4]), f = emaA(C, p.fast), sl = emaA(C, p.slow), a = atrA(H, 14), am = smaA(a, 21);
  return H.map((x, i) => a[i] > am[i] ? (f[i] > sl[i] ? 1 : f[i] < sl[i] ? -1 : 0) : 0);
}
function btMTF(sym, B, LT, p, fee, ms) {
  const C = B.map(b => b[4]), f = emaA(C, p.fast), sl = emaA(C, p.slow), at = atrA(B, 14), am = smaA(at, 21), rsi = rsiA(C, 14), sig = new Array(B.length).fill(0);
  const li = LT.map(() => 0), lv = LT.map(() => 0);
  for (let i = 1; i < B.length; i++) {
    const tc = B[i][0] + ms;   // 大週期只用這根收盤時已經收盤的
    for (let k = 0; k < LT.length; k++) while (li[k] < LT[k].length && LT[k][li[k]][0] <= tc) lv[k] = LT[k][li[k]++][1];
    const hv = at[i] > am[i], up = f[i] > sl[i] && f[i - 1] <= sl[i - 1], dn = f[i] < sl[i] && f[i - 1] >= sl[i - 1];
    let d = up && hv && rsi[i] < p.ob ? 1 : dn && hv && rsi[i] > p.os ? -1 : 0;
    if (d && p.mtf && lv.filter(v => v === d).length < p.mtf) d = 0;
    sig[i] = d;
  }
  return btSig('mtf', sym, B, sig, p, fee, ms, 100, p.exit === 'st' ? (i, d) => (d > 0 ? f[i] > sl[i] : f[i] < sl[i]) : null, '均線反向');
}
// ---------- LuxAlgo SMC（Smart Money Concepts，© LuxAlgo，CC BY-NC-SA 4.0）＋ 等待做多／做空與進出場 ----------
// 結構（leg、擺動點、內部 5／Swing、BOS／CHoCH、內部 OB、等高等低、強弱高低點）照 LuxAlgo 原始碼逐行搬；
// 進出場是 HODL 加的（跟附的 Pine 檔同一套）：
//  內部 CHoCH（多）出現時：先前 N 根內掃過流動性（影線穿過內部／Swing 低點或等低又收回）、CHoCH 那根有位移（實體 ≥ ATR×k 或剛留下 FVG）、
//  順著 Swing 趨勢、OB 在折價區、到外部流動性（Swing 高點）至少 minRR 倍 R → 「等待做多」，在 OB 邊緣（或中間）掛單
//  停損：OB 和掃點的最低點再往外 0.1 ATR；TP1 出一半後剩下保本；TP2＝外部流動性；最多等 wait 根沒成交就取消
function btLux(sym, B, p, fee, ms) {
  const n = B.length, H = B.map(b => b[2]), L = B.map(b => b[3]), a200 = atrA(B, 200), a14 = atrA(B, 14), T = [];
  const pH = new Float64Array(n), pL = new Float64Array(n);
  const pv = () => ({ cur: null, last: null, crossed: false, bi: 0 });
  const sH = pv(), sL = pv(), iH = pv(), iL = pv(), eH = pv(), eL = pv();
  const LG = { s: { leg: 0, seen: false, size: p.swing }, i: { leg: 0, seen: false, size: 5 }, e: { leg: 0, seen: false, size: 3 } };
  let tTop = null, tBot = null, sTr = 0, iTr = 0, prevC = null, pIH = null, pIL = null, pSH = null, pSL = null;
  let swLB = -1e9, swLP = null, swHB = -1e9, swHP = null, pend = 0, pBar = 0, pE = 0, pSLv = 0, pT1 = 0, pT2 = 0, pos = null;
  const out = (t, px, why) => { pos.parts.push([1 - sum(pos.parts.map(x => x[0])), px]); T.push(mkTrade('lux', sym, pos, t, why, fee)); pos = null; };
  // getCurrentStructure：找新的擺動點（leg 換方向的那一刻，size 根以前那根就是擺動點）
  const cs = (i, kind) => {
    const st = LG[kind], size = st.size;
    let nl = st.leg;
    if (i >= size) {
      let hi = -Infinity, lo = Infinity;
      for (let j = i - size + 1; j <= i; j++) { if (H[j] > hi) hi = H[j]; if (L[j] < lo) lo = L[j]; }
      if (H[i - size] > hi) nl = 0; else if (L[i - size] < lo) nl = 1;
    }
    const ch = st.seen ? nl - st.leg : 0;
    st.leg = nl; st.seen = true;
    if (ch === 1) { const P = kind === 's' ? sL : kind === 'i' ? iL : eL; P.last = P.cur; P.cur = L[i - size]; P.crossed = false; P.bi = i - size; if (kind === 's') tBot = P.cur; }
    else if (ch === -1) { const P = kind === 's' ? sH : kind === 'i' ? iH : eH; P.last = P.cur; P.cur = H[i - size]; P.crossed = false; P.bi = i - size; if (kind === 's') tTop = P.cur; }
  };
  for (let i = 0; i < n; i++) {
    const [t, o, h, l, c] = B[i];
    const hv = h - l >= 2 * a200[i]; pH[i] = hv ? l : h; pL[i] = hv ? h : l;
    if (tTop != null) tTop = Math.max(h, tTop);
    if (tBot != null) tBot = Math.min(l, tBot);
    cs(i, 's'); cs(i, 'i'); cs(i, 'e');
    // displayStructure：收盤穿過擺動點＝BOS／CHoCH（內部要跟 Swing 擺動點不同）
    let bullCh = false, bearCh = false;
    const xo = (lv, plv) => lv != null && plv != null && prevC != null && c > lv && prevC <= plv, xu = (lv, plv) => lv != null && plv != null && prevC != null && c < lv && prevC >= plv;
    if (xo(iH.cur, pIH) && !iH.crossed && sH.cur != null && iH.cur !== sH.cur) { bullCh = iTr === -1; iH.crossed = true; iTr = 1; }
    if (xu(iL.cur, pIL) && !iL.crossed && sL.cur != null && iL.cur !== sL.cur) { bearCh = iTr === 1; iL.crossed = true; iTr = -1; }
    if (xo(sH.cur, pSH) && !sH.crossed) { sH.crossed = true; sTr = 1; }
    if (xu(sL.cur, pSL) && !sL.crossed) { sL.crossed = true; sTr = -1; }
    prevC = c; pIH = iH.cur; pIL = iL.cur; pSH = sH.cur; pSL = sL.cur;
    // 掃流動性
    const swL = v => v != null && l < v && c > v, swH = v => v != null && h > v && c < v;
    if (swL(iL.cur) || swL(sL.cur) || swL(eL.cur)) { swLB = i; swLP = l; }
    if (swH(iH.cur) || swH(sH.cur) || swH(eH.cur)) { swHB = i; swHP = h; }
    // ① 持倉：先看停損，再看 TP1／TP2
    if (pos) {
      const d = pos.d;
      if (d > 0 ? l <= pos.s : h >= pos.s) out(t, d > 0 ? Math.min(o, pos.s) : Math.max(o, pos.s), pos.hit ? '平保' : '止損');
      else {
        if (!pos.hit && (d > 0 ? h >= pos.tps[0] : l <= pos.tps[0])) { pos.parts.push([.5, d > 0 ? Math.max(o, pos.tps[0]) : Math.min(o, pos.tps[0])]); pos.hit = 1; }
        if (pos.hit && (d > 0 ? h >= pos.tps[1] : l <= pos.tps[1])) out(t, d > 0 ? Math.max(o, pos.tps[1]) : Math.min(o, pos.tps[1]), '止盈');
        else if (pos.hit && pos.s !== pos.e) pos.s = pos.e;   // 下一根起保本
      }
    }
    // ② 掛單：成交／取消
    if (pend && !pos && i > pBar) {
      const fill = pend > 0 ? l <= pE : h >= pE;
      if (fill) {
        const e = pend > 0 ? Math.min(o, pE) : Math.max(o, pE), risk = pend * (e - pSLv);
        if (risk > 0) {
          pos = { d: pend, t0: t, e, s: pSLv, sl0: pSLv, risk, tps: [pT1, pT2], hit: 0, parts: [] };
          if (pend > 0 ? l <= pSLv : h >= pSLv) out(t, pSLv, '止損');   // 成交那根就碰到停損（保守）
        }
        pend = 0;
      } else if ((pend > 0 ? c < pSLv || h >= pT2 : c > pSLv || l <= pT2) || i - pBar > p.wait) pend = 0;
    }
    // ③ 新設置（空手時）
    if (pos || i < 300 || !(bullCh || bearCh)) continue;
    const d = bullCh ? 1 : -1, P = d > 0 ? iH : iL;
    if (P.bi >= i) continue;
    let k0 = P.bi;
    for (let j = P.bi; j < i; j++) if (d > 0 ? pL[j] < pL[k0] : pH[j] > pH[k0]) k0 = j;
    const obT = Math.max(pH[k0], pL[k0]), obB = Math.min(pH[k0], pL[k0]);
    const e = p.entry === 'mid' ? (obT + obB) / 2 : d > 0 ? obT : obB;
    const sw = d > 0 ? i - swLB <= p.sw : i - swHB <= p.sw;
    const sl = d > 0 ? Math.min(obB, sw ? swLP : obB) - .1 * a14[i] : Math.max(obT, sw ? swHP : obT) + .1 * a14[i];
    const risk = d * (e - sl), tp2 = d > 0 ? tTop : tBot, eq = tTop != null && tBot != null ? (tTop + tBot) / 2 : null;
    const hr = new Date(t + 8 * 36e5).getUTCHours();
    const disp = Math.abs(c - o) >= p.dk * a14[i] || (d > 0 ? l > H[i - 2] || L[i - 1] > H[i - 3] : h < L[i - 2] || H[i - 1] < L[i - 3]);
    const ok = risk > 0 && d * (c - e) > 0 && tp2 != null && d * (tp2 - e) >= p.minrr * risk
      && (!p.trend || sTr === d) && (!p.sweep || sw) && (!p.disp || disp) && (!p.pd || (eq != null && d * (eq - e) >= 0)) && (!p.sess || (hr >= 15 && hr < 18) || hr >= 21);
    if (!ok) continue;
    const t1 = d * (tp2 - e) > p.tp1 * risk ? e + d * p.tp1 * risk : (e + tp2) / 2;
    pend = d; pBar = i; pE = e; pSLv = sl; pT1 = t1; pT2 = tp2;
  }
  if (pos) { const ot = openTrade('lux', sym, pos, B, fee); ot.why = pos.hit ? '進行中（TP1 ✓，已保本）' : '進行中'; T.push(ot); }
  else if (pend) T.push({ k: 'lux', s: sym, d: pend, t0: B[pBar][0] + ms, e: pE, sl: pSLv, tps: [pT1, pT2], r: 0, why: pend > 0 ? '等待做多' : '等待做空', open: true, wait: true });
  return T;
}
// SuperTrend 方向（Pine ta.supertrend：-1＝多、1＝空）
function stDirA(B, f, n) {
  const at = atrA(B, n), dir = new Array(B.length).fill(1);
  let up = NaN, lo = NaN, st = NaN;
  for (let i = 0; i < B.length; i++) {
    const h = B[i][2], l = B[i][3], c = B[i][4], m = (h + l) / 2, pc = i ? B[i - 1][4] : c;
    let u = m + f * at[i], w = m - f * at[i];
    if (i > 0) { w = w > lo || pc < lo ? w : lo; u = u < up || pc > up ? u : up; }
    const d = i < n ? 1 : st === up ? (c > u ? -1 : 1) : (c < w ? 1 : -1);
    st = d === -1 ? w : u; up = u; lo = w; dir[i] = d;
  }
  return dir;
}
// ADX（Wilder，跟 Pine ta.dmi 一樣）
function adxA(B, n) {
  const o = new Array(B.length).fill(0); let tr = 0, pd = 0, md = 0, ax = 0;
  for (let i = 1; i < B.length; i++) {
    const h = B[i][2], l = B[i][3], ph = B[i - 1][2], pl = B[i - 1][3], pc = B[i - 1][4], up = h - ph, dn = pl - l;
    const P = up > dn && up > 0 ? up : 0, M = dn > up && dn > 0 ? dn : 0, t = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    if (i <= n) { tr += t / n; pd += P / n; md += M / n; } else { tr = (tr * (n - 1) + t) / n; pd = (pd * (n - 1) + P) / n; md = (md * (n - 1) + M) / n; }
    if (i < n) continue;
    const pdi = tr ? 100 * pd / tr : 0, mdi = tr ? 100 * md / tr : 0, dx = pdi + mdi ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0;
    if (i < 2 * n) { ax += dx / n; if (i === 2 * n - 1) o[i] = ax; } else { ax = (ax * (n - 1) + dx) / n; o[i] = ax; }
  }
  return o;
}
// 趨勢共振＋紅綠燈（Pine 照搬）：EMA21/55 排列、EMA200 牛熊線、SuperTrend(3,10)、MACD 柱 四票，≥3 票同向且 ADX ≥ 門檻＝綠（紅）燈，否則黃燈
function rzState(B, p) {
  const C = B.map(b => b[4]), ef = emaA(C, 21), es = emaA(C, 55), eb = emaA(C, 200), dir = stDirA(B, 3, 10), m1 = emaA(C, 12), m2 = emaA(C, 26), mac = m1.map((x, i) => x - m2[i]), sg = emaA(mac, 9), adx = adxA(B, 14);
  return C.map((c, i) => { const s = (ef[i] > es[i] ? 1 : -1) + (c > eb[i] ? 1 : -1) + (dir[i] < 0 ? 1 : -1) + (mac[i] - sg[i] > 0 ? 1 : -1); return adx[i] >= p.adx ? (s >= 2 ? 1 : s <= -2 ? -1 : 0) : 0; });
}
//  訊號：這個週期剛轉綠（紅），而且大週期濾網不是紅（綠）燈；大週期用「這根開始前已經收盤」的那根（Pine 的 [1]＋lookahead_on，不重繪）
function btRZ(sym, B, H, p, fee, ms, msH) {
  const st = rzState(B, p), F = H === B ? null : rzState(H, p).map((v, i) => [H[i][0] + msH, v]), hi = msH > ms, sig = new Array(B.length).fill(0);
  let fi = 0, fv = 0;
  for (let i = 1; i < B.length; i++) {
    if (F) { const t = hi ? B[i][0] : B[i][0] + ms; while (fi < F.length && F[fi][0] <= t) fv = F[fi++][1]; } else fv = st[i];
    if (st[i] === 1 && st[i - 1] !== 1 && fv !== -1) sig[i] = 1;
    else if (st[i] === -1 && st[i - 1] !== -1 && fv !== 1) sig[i] = -1;
  }
  return btSig('rz', sym, B, sig, p, fee, ms, 450, p.exit === 'st' ? (i, d) => st[i] === d : null);
}
// QQE signals（colinmck 的 Pine 照搬）：RSI 平滑後跟快速追蹤線（ATR of RSI × 因子）交叉
function btQQE(sym, B, p, fee, ms) {
  const n = B.length, C = B.map(b => b[4]), RM = emaA(rsiA(C, p.rsi), p.sf), WP = p.rsi * 2 - 1;
  const AR = RM.map((v, i) => i ? Math.abs(RM[i - 1] - v) : 0), DAR = emaA(emaA(AR, WP), WP).map(v => v * p.q);
  const LB = new Array(n).fill(NaN), SB = new Array(n).fill(NaN), sig = new Array(n).fill(0);
  const crs = (a, b, a1, b1) => (a > b && a1 <= b1) || (a < b && a1 >= b1);   // Pine cross()：往上或往下穿越
  let tr = 1, xl = 0, xs = 0;
  for (let i = 0; i < n; i++) {
    const r = RM[i], pr = i ? RM[i - 1] : NaN, l1 = i ? LB[i - 1] : NaN, s1 = i ? SB[i - 1] : NaN;
    LB[i] = pr > l1 && r > l1 ? Math.max(l1, r - DAR[i]) : r - DAR[i];
    SB[i] = pr < s1 && r < s1 ? Math.min(s1, r + DAR[i]) : r + DAR[i];
    if (i >= 2) tr = crs(r, SB[i - 1], RM[i - 1], SB[i - 2]) ? 1 : crs(LB[i - 1], r, LB[i - 2], RM[i - 1]) ? -1 : tr;
    const TL = tr === 1 ? LB[i] : SB[i];
    xl = TL < r ? xl + 1 : 0; xs = TL > r ? xs + 1 : 0;
    if (i >= 1) sig[i] = xl === 1 ? 1 : xs === 1 ? -1 : 0;
  }
  return btSig('qqe', sym, B, sig, p, fee, ms, 150);
}
// ---------- 七因子自動優化：前 2/3 的天數找參數（訓練期），最後 1/3 驗證（測試期，找參數時完全沒看過）----------
const F7DIM = [
  ['th', '門檻票數', [4, 5, 6], v => `${v} 票`],
  ['trend', '一定要有趨勢票', [false, true], v => v ? '要' : '不用'],
  ['htf', '大週期方向', ['off', '1h', '4h'], v => ({ off: '不看', '1h': '1H 同向', '4h': '4H 同向' })[v]],
  ['btc', 'BTC 同方向', [false, true], v => v ? '要' : '不用'],
  ['adx', 'ADX 至少', [0, 20, 25], v => v ? String(v) : '不看'],
  ['ext', '離 EMA21 最多', [0, 1.5, 2.5], v => v ? `ATR×${v}` : '不限'],
  ['minr', '止損至少', [0, .4, .7], v => v ? `${v}%` : '不限'],
  ['exit', '出場', ['rr', 'be', 'trail'], v => ({ rr: '固定 RR', be: '1R 出一半＋保本', trail: '1R 後移動停損' })[v]],
  ['sl', '停損', [1, 1.5, 2], v => `ATR×${v}`],
  ['rr', '止盈', [1.5, 2, 3], v => `${v}R`],
  ['cd', '虧損後冷卻', [0, 8, 16], v => v ? `${v} 根` : '不用'],
  ['tmax', '時間停損', [0, 32], v => v ? `${v} 根沒到 1R 就出` : '不用'],
  ['rev', '反向訊號', ['flip', 'ignore'], v => v === 'flip' ? '換邊' : '不理'],
];
const OPT = { run: false, stop: false, prog: '', res: LS.get('hh_opt', null) };
function optStats(T) {
  const n = T.length; if (!n) return { n: 0, wr: 0, avg: 0, sum: 0, pf: 0, dd: 0, t: 0 };
  const C = [...T].sort((a, b) => a.t1 - b.t1), r = C.map(x => x.r), s = sum(r), m = s / n, sd = Math.sqrt(sum(r.map(x => (x - m) ** 2)) / n) || 1;
  const gp = sum(r.filter(x => x > 0)), gl = -sum(r.filter(x => x <= 0));
  let eq = 0, pk = 0, dd = 0; for (const x of r) { eq += x; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); }
  return { n, wr: r.filter(x => x > 0).length / n * 100, avg: m, sum: s, pf: gl ? gp / gl : gp ? 99 : 0, dd, t: m / sd * Math.sqrt(n) };
}
async function optRun() {
  if (OPT.run) { OPT.stop = true; return; }
  if (!S.uni.length) return toastMsg('自動優化', '', '幣種名單還在載入，等右上角變綠燈再按');
  const cfg = S.lab.cfg, fee = cfg.fee / 100, coins = S.uni.slice(0, cfg.coins), days = cfg.f7p.optDays || 90, tf = cfg.f7p.tf, ms = IVMS[tf];
  const N = (x, warm) => Math.ceil(days * 864e5 / IVMS[x]) + warm;
  OPT.run = true; OPT.stop = false; OPT.prog = '下載 K 線…'; renderLab();
  const P = [];
  try {
    const BT = await labK('BTCUSDT', '1h', N('1h', 80));
    let i = 0;
    for (const sym of coins) {
      if (OPT.stop) break;
      OPT.prog = `下載 K 線 ${nm(sym)} · ${++i}/${coins.length}`; renderOptProg();
      try {
        const B = await labK(sym, tf, N(tf, 160)), H1 = tf === '1h' ? B : await labK(sym, '1h', N('1h', 80)), H4 = tf === '4h' ? B : await labK(sym, '4h', N('4h', 80));
        if (B.length > 300) P.push(f7prep(sym, B, H1, H4, sym === 'BTCUSDT' ? H1 : BT, ms));
      } catch (e) { console.warn('優化略過', sym, e); }
      await new Promise(r => setTimeout(r, 0));
    }
    if (OPT.stop || !P.length) throw new Error(OPT.stop ? '已停止' : '抓不到 K 線');
    const end = Math.max(...P.map(p => p.B[p.B.length - 1][0])), start = end - days * 864e5, cut = start + (end - start) * 2 / 3;
    const run = (v, a, b) => { const T = []; for (const p of P) T.push(...f7sim(p, v, fee, a, b)); return optStats(T); };
    const base = { ...F7BASE }, bTr = run(base, start, cut), minN = Math.max(30, Math.round(bTr.n * .1));
    const score = st => st.n >= minN ? st.t : -Infinity;
    let best = { ...base }, bestS = score(bTr), evals = 0;
    const total = F7DIM.reduce((a, d) => a + d[2].length, 0) * 3;
    for (let pass = 0; pass < 3 && !OPT.stop; pass++) {
      let moved = false;
      for (const [k, , opts] of F7DIM) {
        for (const o of opts) {
          if (OPT.stop) break;
          evals++; OPT.prog = `找參數中 ${Math.min(99, Math.round(evals / total * 100))}%（第 ${pass + 1} 輪）`; renderOptProg();
          if (best[k] === o) continue;
          const v = { ...best, [k]: o }, sc = score(run(v, start, cut));
          if (sc > bestS + 1e-9) { best = v; bestS = sc; moved = true; }
          await new Promise(r => setTimeout(r, 0));
        }
      }
      if (!moved) break;
    }
    const res = { at: Date.now(), coins: P.length, days, tf, start, cut, end, fee: cfg.fee, best, minN,
      bTr, bTe: run(base, cut, Infinity), oTr: run(best, start, cut), oTe: run(best, cut, Infinity), stopped: OPT.stop };
    OPT.res = res; LS.set('hh_opt', res);
  } catch (e) { if (!OPT.stop) toastMsg('自動優化', '', '失敗：' + (e.message || e)); }
  finally { OPT.run = false; OPT.prog = ''; renderLab(); document.getElementById('optBox')?.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
}
function renderOptProg() { const e = $('#optProg'); if (e) e.textContent = OPT.prog; }
function optHtml() {
  const c = S.lab.cfg, R = OPT.res, d0 = t => new Date(t).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' });
  const head = `<div class="optb" id="optBox"><div class="opth"><div><h3>🔧 七因子自動優化</h3><small>用你自己的資料找參數：前 2/3 的天數拿來找（訓練期），最後 1/3 拿來驗證（測試期，找的時候完全沒看過）。只有測試期也變好，才代表真的有改善。</small></div>` +
    `<div class="optc">前 ${c.coins} 大 · ${TFL[c.f7p.tf] || c.f7p.tf} · <select data-lab="f7p.optDays">${[[60, '60 天'], [90, '90 天'], [120, '120 天']].map(([a, b]) => `<option value="${a}" ${+c.f7p.optDays === a ? 'selected' : ''}>${b}</option>`).join('')}</select>` +
    `<button class="labbtn" data-act="optrun">${OPT.run ? '停止' : R ? '重新優化' : '開始優化'}</button><span id="optProg">${OPT.prog}</span></div></div>`;
  if (!R) return head + `<p class="optn">第一次要下載 K 線（前 30 大、90 天大約 2～3 分鐘，跟回測共用快取），計算只要幾秒。會從原版七因子出發，一次調一個設定，留下讓訓練期「又穩又賺」的組合（看平均每筆 R 和它的穩定度，交易太少的組合不算）。</p></div>`;
  const f = x => x.n ? [x.n, x.wr.toFixed(0) + '%', fR(x.avg), fR(x.sum), x.pf.toFixed(2), '-' + x.dd.toFixed(1) + 'R'] : ['0', '—', '—', '—', '—', '—'];
  const cols = [['原版', R.bTr], ['優化後', R.oTr], ['原版', R.bTe], ['優化後', R.oTe]].map(([n, x]) => f(x));
  const rowN = ['交易次數', '勝率', '平均每筆', '合計', '獲利因子', '最大回撤'];
  const tbl = `<table class="optt"><thead><tr><th></th><th colspan="2">訓練期 ${d0(R.start)}～${d0(R.cut)}</th><th colspan="2" class="te">測試期 ${d0(R.cut)}～${d0(R.end)}（沒看過）</th></tr><tr><th></th><th>原版</th><th>優化後</th><th class="te">原版</th><th class="te">優化後</th></tr></thead><tbody>` +
    rowN.map((nmx, j) => `<tr><th>${nmx}</th>${cols.map((cc, q) => `<td class="${q >= 2 ? 'te' : ''} ${q % 2 ? 'b' : ''}">${cc[j]}</td>`).join('')}</tr>`).join('') + '</tbody></table>';
  const ch = F7DIM.filter(([k]) => R.best[k] !== F7BASE[k]).map(([k, lab, , fmt]) => `<li><b>${lab}</b>：${fmt(F7BASE[k])} → <em>${fmt(R.best[k])}</em></li>`).join('');
  const better = R.oTe.n && R.oTe.sum > R.bTe.sum && R.oTe.avg > R.bTe.avg, pos = R.oTe.avg > 0;
  const verdict = !R.oTe.n ? '測試期沒有交易，無法判斷，請拉長天數或增加幣種再試。'
    : better && pos ? `✅ 測試期（沒看過的資料）也比原版好：平均每筆 ${fR(R.bTe.avg)} → ${fR(R.oTe.avg)}、勝率 ${R.bTe.wr.toFixed(0)}% → ${R.oTe.wr.toFixed(0)}%。可以套用到「七因子強化版」，再用回測和趨勢訊號觀察一段時間。`
      : better ? `⚠ 比原版好，但測試期平均每筆還是 ${fR(R.oTe.avg)}（扣掉手續費仍虧），先別上線；可以試別的週期或拉長天數。`
        : `❌ 訓練期變好、測試期沒有 → 改善很可能只是剛好配合那段行情（過度擬合），不建議套用。`;
  return head + `<p class="optn">${R.coins} 檔 · ${TFL[R.tf] || R.tf} · 手續費 ${R.fee}% 每邊 · ${mdhm(R.at)} 跑的${R.stopped ? '（中途停止，結果不完整）' : ''}；交易至少 ${R.minN} 筆的組合才算數。</p>${tbl}` +
    `<div class="optv ${better && pos ? 'ok' : better ? 'wn' : 'bad'}">${verdict}</div>` +
    `<div class="optx"><div><b>找到的組合跟原版差在：</b>${ch ? `<ul>${ch}</ul>` : '<p>原版就是最好的（每一項改了都沒有讓訓練期更好）。</p>'}</div>` +
    `<div class="opta"><button class="labbtn ${better && pos ? '' : 'weak'}" data-act="optapply" ${ch ? '' : 'disabled'}>${better && pos ? '套用到七因子強化版' : '仍要套用（不建議）'}</button><small>套用後按「開始回測」看全部天數，或勾強化版的「套用到趨勢訊號」上線。</small></div></div></div>`;
}
function labStats(T) {
  const C = T.filter(t => !t.open).sort((a, b) => a.t1 - b.t1), n = C.length;
  if (!n) return { n: 0 };
  const W = C.filter(t => t.r > 0), gp = sum(W.map(t => t.r)), gl = -sum(C.filter(t => t.r <= 0).map(t => t.r));
  let eq = 0, pk = 0, dd = 0; const curve = [];
  for (const t of C) { eq += t.r; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); curve.push([t.t1, eq]); }
  const side = d => { const L = C.filter(t => t.d === d); return { n: L.length, wr: L.length ? L.filter(t => t.r > 0).length / L.length * 100 : 0, avg: L.length ? sum(L.map(t => t.r)) / L.length : 0 }; };
  let comp = 1; for (const t of C) comp *= 1 + t.r / 100;
  return { n, wr: W.length / n * 100, avg: eq / n, sum: eq, pf: gl ? gp / gl : gp ? 99 : 0, dd, hold: sum(C.map(t => t.t1 - t.t0)) / n, L: side(1), S: side(-1), comp: (comp - 1) * 100, curve };
}
async function labRun() {
  if (S.lab.run) { S.lab.stop = true; return; }
  if (!S.uni.length) return toastMsg('策略實驗室', '', '幣種名單還在載入，等右上角變綠燈再按');
  const cfg = S.lab.cfg, fee = cfg.fee / 100, coins = S.uni.slice(0, cfg.coins), keys = LABKEYS.filter(k => cfg[k].on);
  if (!keys.length) return toastMsg('策略實驗室', '', '至少勾一個策略');
  LS.set('hh_lab', cfg);
  S.lab.run = true; S.lab.stop = false; renderLab();
  const T = Object.fromEntries(keys.map(k => [k, []]));
  let done = 0;
  try {
    for (const sym of coins) {
      if (S.lab.stop) break;
      S.lab.prog = `${nm(sym)} · ${++done}/${coins.length}`; renderLabProg();
      try {
        const want = {};                                                     // 同一個週期先抓最長的，其他策略直接切
        for (const k of keys) for (const [tf, n] of labNeed(k, cfg[k], cfg[k].days)) want[tf] = Math.max(want[tf] || 0, n);
        for (const tf in want) await labK(sym, tf, want[tf]);
        for (const k of keys) {
          try { T[k].push(...await runStrat(k, sym, cfg[k], fee, cfg[k].days, (tf, n) => labK(sym, tf, n), (tf, n) => labK('BTCUSDT', tf, n))); }
          catch (e) { console.warn('回測略過', LABN[k], sym, e); }
        }
      } catch (e) { console.warn('回測略過', sym, e); }
      await new Promise(r => setTimeout(r, 0));
    }
    const per = {};
    for (const k of keys) {
      const st = labStats(T[k]), C = T[k].filter(t => !t.open);
      const by = {}; for (const t of C) (by[t.s] = by[t.s] || { s: t.s, n: 0, r: 0 }, by[t.s].n++, by[t.s].r += t.r);
      const coin = Object.values(by).sort((a, b) => b.r - a.r);
      const step = Math.max(1, Math.ceil((st.curve || []).length / 400));
      per[k] = { st: { ...st, curve: undefined }, eq: (st.curve || []).filter((_, i, a) => i % step === 0 || i === a.length - 1), coin, trades: C.slice(-400).reverse(), open: T[k].filter(t => t.open) };
    }
    S.lab.res = { at: Date.now(), cfg: JSON.parse(JSON.stringify(cfg)), coins: done, stopped: S.lab.stop, src: DEMO ? '示範資料' : '幣安合約 K 線', per };
    try { LS.set('hh_labres', S.lab.res); } catch { }
  } finally { S.lab.run = false; S.lab.prog = ''; renderLab(); }
}
function renderLabProg() { const el = $('#labProg'); if (el) el.textContent = S.lab.run ? `回測中：${S.lab.prog}（${S.lab.stop ? '停止中…' : '再按一次停止'}）` : ''; }
const fR = v => `${v >= 0 ? '+' : ''}${v.toFixed(2)}R`;
const hrs = ms => ms >= 864e5 ? (ms / 864e5).toFixed(1) + ' 天' : (ms / 36e5).toFixed(1) + ' 小時';
function labCurve(per) {
  const K = Object.keys(per).filter(k => per[k].eq.length);
  if (!K.length) return '';
  const W = 900, H = 240, P = 36, all = K.flatMap(k => per[k].eq), t0 = Math.min(...all.map(x => x[0])), t1 = Math.max(...all.map(x => x[0])), y0 = Math.min(0, ...all.map(x => x[1])), y1 = Math.max(0, ...all.map(x => x[1]));
  const X = t => P + (t - t0) / ((t1 - t0) || 1) * (W - P - 8), Y = v => 8 + (y1 - v) / ((y1 - y0) || 1) * (H - 30);
  const lines = K.map(k => `<polyline fill="none" stroke="${LABC[k]}" stroke-width="2" points="${[[t0, 0], ...per[k].eq].map(([t, v]) => `${X(t).toFixed(1)},${Y(v).toFixed(1)}`).join(' ')}"/>`).join('');
  const d0 = new Date(t0), d1 = new Date(t1), md = d => `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  return `<svg class="labsvg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="累積 R 曲線"><line x1="${P}" x2="${W - 8}" y1="${Y(0)}" y2="${Y(0)}" stroke="#3a3a40" stroke-dasharray="4 4"/>` +
    `<text x="4" y="${Y(y1) + 4}" fill="#8e8a82" font-size="11">${y1.toFixed(0)}R</text><text x="4" y="${Y(y0) + 4}" fill="#8e8a82" font-size="11">${y0.toFixed(0)}R</text><text x="${P}" y="${H - 4}" fill="#8e8a82" font-size="11">${md(d0)}</text><text x="${W - 8}" y="${H - 4}" fill="#8e8a82" font-size="11" text-anchor="end">${md(d1)}</text>${lines}</svg>`;
}
function renderLab() {
  const el = $('#t-lab'); if (!el || el.hidden) return;
  const c = S.lab.cfg, R = S.lab.res;
  const num = (k, f, v, w = 56, step = 1) => `<input type="number" data-lab="${k}.${f}" value="${v}" step="${step}" style="width:${w}px">`;
  const sel = (k, f, v, o) => `<select data-lab="${k}.${f}">${o.map(([a, b]) => `<option value="${a}" ${String(v) === String(a) ? 'selected' : ''}>${b}</option>`).join('')}</select>`;
  const card = (k, body) => `<div class="labs ${c[k].on ? '' : 'off'} ${c[k].live ? 'lvon' : ''}" style="--c:${LABC[k]}"><label class="lt"><input type="checkbox" data-lab="${k}.on" ${c[k].on ? 'checked' : ''}><b>${LABN[k]}</b><small>回測</small></label>${body}` +
    `<label class="lv"><input type="checkbox" data-lab="${k}.live" ${c[k].live ? 'checked' : ''}><span>套用到趨勢訊號</span>${c[k].live ? '<em>上線中</em>' : ''}</label></div>`;
  const chk = (k, f, v) => `<input type="checkbox" data-lab="${k}.${f}" ${v ? 'checked' : ''}>`;
  const exitP = (k, o, stT = '，燈不再是同色就在收盤出場') => `<p>出場 ${sel(k, 'exit', c[k].exit, o)}；停損 ATR×${num(k, 'sl', c[k].sl, 50, .5)}${c[k].exit === 'rr' ? `，止盈 ${num(k, 'rr', c[k].rr, 50, .5)}R，反向訊號就換邊` : c[k].exit === 'st' ? stT : '，拿到反向訊號就平倉換邊'}</p>`;
  const liveN = LABKEYS.filter(k => c[k].live);
  const cfg = `<div class="labcfg">` +
    `<div class="labg"><label>幣種 ${sel('', 'coins', c.coins, [[10, '前 10 大'], [30, '前 30 大'], [60, '前 60 大']])}</label><label>手續費 ${num('', 'fee', c.fee, 60, .01)}% 每邊</label><small>報酬換算：每筆風險 1%（1R＝帳戶 1%）</small></div>` +
    `<div class="labsw">` +
    card('bo', `<p>${sel('bo', 'tf', c.bo.tf, [['1h', '1H'], ['4h', '4H'], ['1d', '日線']])} 收盤突破前 ${num('bo', 'n', c.bo.n)} 根高／低點，且在 EMA ${num('bo', 'ema', c.bo.ema, 62)} 同一側，下一根開盤進場</p><p>停損 ATR×${num('bo', 'sl', c.bo.sl, 50, .5)}，出場 ${sel('bo', 'exit', c.bo.exit, [['trail', '移動停損'], ['fixed', '固定 2R']])} ATR×${num('bo', 'trail', c.bo.trail, 50, .5)}</p><p>回測 ${num('bo', 'days', c.bo.days, 62)} 天</p>`) +
    card('ma', `<p>${sel('ma', 'tf', c.ma.tf, [['15m', '15 分'], ['1h', '1H'], ['4h', '4H']])} ${sel('ma', 'type', c.ma.type, [['sma', 'SMA'], ['ema', 'EMA']])} ${num('ma', 'fast', c.ma.fast)} 上穿 ${num('ma', 'slow', c.ma.slow, 62)} 做多、下穿做空，反向就換邊</p><p>保護停損 ATR×${num('ma', 'sl', c.ma.sl, 50, .5)}（0＝不設）</p><p>回測 ${num('ma', 'days', c.ma.days, 62)} 天</p>`) +
    card('smc', `<p>${sel('smc', 'btf', c.smc.btf, [['1h', '1H'], ['4h', '4H']])} 結構定方向，${sel('smc', 'etf', c.smc.etf, [['5m', '5 分'], ['15m', '15 分']])} 突破擺動點（靈敏度 ${num('smc', 'piv', c.smc.piv, 46)}）後等回踩 FIB ${num('smc', 'fib', c.smc.fib, 56, .05)} 進場，最多等 ${num('smc', 'wait', c.smc.wait, 52)} 根</p><p>停損在這段起點外；TP1／TP2／TP3＝1R／2R／3R 各出 1/3，TP1 後平保</p><p>回測 ${num('smc', 'days', c.smc.days, 62)} 天${c.smc.etf === '5m' ? '（5 分 K 資料多，建議 30 天）' : ''}</p>`) +
    card('lux', `<p>${sel('lux', 'tf', c.lux.tf, [['5m', '5 分'], ['15m', '15 分'], ['1h', '1H'], ['4h', '4H']])} LuxAlgo 的結構（內部 5、Swing ${num('lux', 'swing', c.lux.swing, 50)}）；內部 CHoCH 出現時：<label>${chk('lux', 'sweep', c.lux.sweep)}先掃流動性</label>（${num('lux', 'sw', c.lux.sw, 46)} 根內影線穿過前低／前高又收回）、<label>${chk('lux', 'disp', c.lux.disp)}有位移</label>（實體 ≥ ATR×${num('lux', 'dk', c.lux.dk, 50, .1)} 或留下 FVG）、<label>${chk('lux', 'trend', c.lux.trend)}順著 Swing 趨勢</label>、<label>${chk('lux', 'pd', c.lux.pd)}折價做多／溢價做空</label> → 等待做多／做空</p>` +
      `<p>在 ${sel('lux', 'entry', c.lux.entry, [['edge', 'OB 邊緣'], ['mid', 'OB 中間']])} 掛單，最多等 ${num('lux', 'wait', c.lux.wait, 46)} 根；停損在 OB／掃點外 0.1 ATR；TP1 ${num('lux', 'tp1', c.lux.tp1, 46, .5)}R 出一半後保本，TP2＝外部流動性（Swing 高／低點），至少 ${num('lux', 'minrr', c.lux.minrr, 46, .5)}R 才做</p>` +
      `<p><label>${chk('lux', 'sess', c.lux.sess)}只在倫敦／紐約開盤（台灣 15–18、21–24 點）</label>　回測 ${num('lux', 'days', c.lux.days, 62)} 天</p><p class="mu" style="font-size:11px">結構演算法：Smart Money Concepts © LuxAlgo（CC BY-NC-SA 4.0，非商業使用）</p>`) +
    card('f7', `<p>${sel('f7', 'tf', c.f7.tf, [['15m', '15 分'], ['1h', '1H'], ['4h', '4H']])} 七個因子投票：趨勢 EMA21/55、動能 RSI＋MACD、均值回歸 布林、突破 20 根、SMC 掃前高低、放量、波動擴張</p><p>多（空）≥ ${num('f7', 'th', c.f7.th, 46)} 票且多過對方 → 那根收盤進場；停損 ATR×${num('f7', 'sl', c.f7.sl, 50, .5)}，止盈 ${num('f7', 'rr', c.f7.rr, 50, .5)}R，反向訊號就換邊</p><p>回測 ${num('f7', 'days', c.f7.days, 62)} 天</p>`) +
    card('f7b', `<p>${sel('f7b', 'tf', c.f7b.tf, [['15m', '15 分'], ['30m', '30 分'], ['1h', '1H'], ['4h', '4H']])} 跟上面同一份七因子（可以設不同週期，兩份都能上線）：趨勢 EMA21/55、動能 RSI＋MACD、均值回歸 布林、突破 20 根、SMC 掃前高低、放量、波動擴張</p><p>多（空）≥ ${num('f7b', 'th', c.f7b.th, 46)} 票且多過對方 → 那根收盤進場；停損 ATR×${num('f7b', 'sl', c.f7b.sl, 50, .5)}，止盈 ${num('f7b', 'rr', c.f7b.rr, 50, .5)}R，反向訊號就換邊</p><p>回測 ${num('f7b', 'days', c.f7b.days, 62)} 天</p>`) +
    card('f7p', `<p>${sel('f7p', 'tf', c.f7p.tf, [['15m', '15 分'], ['1h', '1H'], ['4h', '4H']])} 七個因子跟原版一樣，門檻 ${num('f7p', 'th', c.f7p.th, 46)} 票；<label>${chk('f7p', 'trend', c.f7p.trend)}一定要有趨勢票</label>；大週期 ${sel('f7p', 'htf', c.f7p.htf, [['off', '不看'], ['1h', '1H 同向'], ['4h', '4H 同向']])}；<label>${chk('f7p', 'btc', c.f7p.btc)}BTC 同方向</label></p>` +
      `<p>ADX ≥ ${num('f7p', 'adx', c.f7p.adx, 46)}（0＝不看）；離 EMA21 ≤ ATR×${num('f7p', 'ext', c.f7p.ext, 50, .5)}（不追高，0＝不限）；止損至少 ${num('f7p', 'minr', c.f7p.minr, 50, .1)}%（太近的單手續費吃太多）</p>` +
      `<p>出場 ${sel('f7p', 'exit', c.f7p.exit, [['be', '1R 出一半＋保本'], ['rr', '固定 RR'], ['trail', '1R 後移動停損']])}；停損 ATR×${num('f7p', 'sl', c.f7p.sl, 50, .5)}${c.f7p.exit !== 'trail' ? `，止盈 ${num('f7p', 'rr', c.f7p.rr, 50, .5)}R` : ''}；虧損後冷卻 ${num('f7p', 'cd', c.f7p.cd, 46)} 根；${num('f7p', 'tmax', c.f7p.tmax, 50)} 根沒到 1R 就出（0＝不用）；反向訊號 ${sel('f7p', 'rev', c.f7p.rev, [['flip', '換邊'], ['ignore', '不理']])}</p>` +
      `<p>回測 ${num('f7p', 'days', c.f7p.days, 62)} 天　<button class="lnk" data-act="optjump">🔧 用你的資料自動找參數 ↓</button></p>`) +
    card('t31', `<p>${sel('t31', 'tf', c.t31.tf, [['15m', '15 分'], ['30m', '30 分'], ['1h', '1H']])} 進場；紅綠燈（日／4H／1H／30 分／15 分）≥ ${num('t31', 'agree', c.t31.agree, 46)} 顆同向；CHoCH＋BOS＋FVG 齊了，回測 OB 收回 → 收盤進場</p><p>小結構 ${num('t31', 'sw', c.t31.sw, 46)} 大結構 ${num('t31', 'big', c.t31.big, 52)}；<label>${chk('t31', 'pd', c.t31.pd)}折價做多／溢價做空</label>；風險 ≤ ATR×${num('t31', 'risk', c.t31.risk, 50, .5)}；設置 ${num('t31', 'age', c.t31.age, 56)} 根內有效</p><p>停損在 OB 外；TP1／2／3＝1R／2R／3R 出 40／30／30%，<label>${chk('t31', 'be', c.t31.be)}TP1 後保本</label></p><p>${sel('t31', 'mode', c.t31.mode, [['both', '雙向'], ['long', '只做多'], ['short', '只做空']])} 回測 ${num('t31', 'days', c.t31.days, 62)} 天</p>`) +
    card('rz', `<p>${sel('rz', 'tf', c.rz.tf, [['15m', '15 分'], ['30m', '30 分'], ['1h', '1H'], ['4h', '4H']])} 四票：EMA21/55 排列、EMA200 牛熊線、SuperTrend(3,10)、MACD 柱；≥ 3 票同向且 ADX ≥ ${num('rz', 'adx', c.rz.adx, 50)} 才算綠（紅）燈</p><p>剛轉綠（紅）燈、而且 ${sel('rz', 'ftf', c.rz.ftf, [['1h', '1H'], ['4h', '4H'], ['1d', '日線']])} 大週期不是反向燈 → 那根收盤進場</p>${exitP('rz', [['rr', '固定 RR'], ['flip', '反向訊號才出'], ['st', '燈變色就出']])}<p>回測 ${num('rz', 'days', c.rz.days, 62)} 天</p>`) +
    card('qqe', `<p>${sel('qqe', 'tf', c.qqe.tf, [['15m', '15 分'], ['30m', '30 分'], ['1h', '1H'], ['4h', '4H']])} RSI ${num('qqe', 'rsi', c.qqe.rsi, 46)} 平滑 ${num('qqe', 'sf', c.qqe.sf, 46)}，QQE 因子 ${num('qqe', 'q', c.qqe.q, 62, .1)}；平滑 RSI 穿越快速追蹤線 → 那根收盤進場（多空都做）</p>${exitP('qqe', [['rr', '固定 RR'], ['flip', '反向訊號才出']])}<p>回測 ${num('qqe', 'days', c.qqe.days, 62)} 天</p>`) +
    card('mtf', `<p>${sel('mtf', 'tf', c.mtf.tf, [['15m', '15 分'], ['30m', '30 分'], ['1h', '1H'], ['4h', '4H']])} 快線 EMA ${num('mtf', 'fast', c.mtf.fast, 46)} 上穿慢線 EMA ${num('mtf', 'slow', c.mtf.slow, 46)}、ATR 高於 21 根均值（波動放大）、RSI < ${num('mtf', 'ob', c.mtf.ob, 46)} → 做多；下穿、ATR 高、RSI > ${num('mtf', 'os', c.mtf.os, 46)} → 做空；那根收盤進場</p>` +
      `<p>多時框燈號（30 分／1H／4H／日線，跟面板同一套算法）同向至少 ${num('mtf', 'mtf', c.mtf.mtf, 46)} 顆（0＝不看，跟原版一樣）</p>${exitP('mtf', [['rr', '固定 RR'], ['flip', '反向訊號才出'], ['st', '均線反向就出']], '，快慢線一交叉回去就在收盤出場')}<p>回測 ${num('mtf', 'days', c.mtf.days, 62)} 天</p>`) +
    `</div><div class="labgo"><button class="labbtn" data-act="labrun">${S.lab.run ? '停止' : '開始回測'}</button><span id="labProg"></span><small>第一次要下載 K 線（全部都勾、前 30 大約 3～4 分鐘），同一次開著網頁再按會用快取。</small>` +
    `<span class="labl">${liveN.length ? `趨勢訊號使用中：${liveN.map(k => `<b style="color:${LABC[k]}">${LABN[k].split('（')[0]}</b>`).join('、')} <button data-act="tab" data-t="trend">去看訊號 →</button>` : '勾卡片下面的「套用到趨勢訊號」，那個策略就會上線到趨勢訊號頁'}</span></div></div>`;
  let res = '<div class="none">還沒有結果。設定好按「開始回測」。</div>';
  if (R && R.per) {
    const K = Object.keys(R.per), st = k => R.per[k].st;
    const best = K.filter(k => st(k).n >= 30).sort((a, b) => st(b).avg - st(a).avg)[0];
    const verdict = !best ? '交易次數都不到 30 筆，樣本太少，先拉長回測天數或增加幣種再判斷。'
      : st(best).avg <= 0 ? '這幾個策略扣掉手續費後都是負期望值，先不要上線；可以調參數再測，但小心越調越像在「背答案」。'
        : st(best).avg < .05 ? `最好的是 <b style="color:${LABC[best]}">${LABN[best]}</b>，但平均每筆只有 ${fR(st(best).avg)}，幾乎打平，算上滑價可能就是負的，先別上線。`
        : `目前期望值最好的是 <b style="color:${LABC[best]}">${LABN[best]}</b>：平均每筆 ${fR(st(best).avg)}、${st(best).n} 筆、最大回撤 ${st(best).dd.toFixed(1)}R。上線前建議再用不同期間測一次，確認不是剛好碰到好行情。`;
    const row = (lab, f) => `<tr><th>${lab}</th>${K.map(k => `<td>${st(k).n ? f(st(k)) : '—'}</td>`).join('')}</tr>`;
    const tbl = `<table class="labt"><thead><tr><th></th>${K.map(k => `<th style="color:${LABC[k]}">${LABN[k]}${c[k].live ? '<span class="lvb" style="--c:' + LABC[k] + '">上線中</span>' : ''}</th>`).join('')}</tr></thead><tbody>` +
      row('交易次數', s => s.n) + row('勝率', s => s.wr.toFixed(1) + '%') + row('平均每筆（期望值）', s => `<b class="${cls(s.avg)}">${fR(s.avg)}</b>`) + row('總計', s => `<span class="${cls(s.sum)}">${fR(s.sum)}</span>`) +
      row('獲利因子', s => s.pf >= 99 ? '∞' : s.pf.toFixed(2)) + row('最大回撤', s => `<span class="dn">-${s.dd.toFixed(1)}R</span>`) + row('每筆 1% 風險的報酬（複利）', s => `<span class="${cls(s.comp)}">${sg(s.comp, 1)}%</span>`) +
      row('平均持倉', s => hrs(s.hold)) + row('做多', s => `${s.L.n} 筆 · 勝率 ${s.L.wr.toFixed(0)}%<br><span class="${cls(s.L.avg)}">${fR(s.L.avg)}</span>`) + row('做空', s => `${s.S.n} 筆 · 勝率 ${s.S.wr.toFixed(0)}%<br><span class="${cls(s.S.avg)}">${fR(s.S.avg)}</span>`) + '</tbody></table>';
    const coinTbl = `<div class="labcoins">${K.map(k => { const L = R.per[k].coin; return `<div><h4 style="color:${LABC[k]}">${LABN[k]}</h4><small>最好</small>${L.slice(0, 5).map(x => `<p data-act="chart" data-s="${esc(x.s)}"><b>${esc(nm(x.s))}</b><span>${x.n} 筆</span><span class="${cls(x.r)}">${fR(x.r)}</span></p>`).join('')}<small>最差</small>${L.slice(-5).reverse().map(x => `<p data-act="chart" data-s="${esc(x.s)}"><b>${esc(nm(x.s))}</b><span>${x.n} 筆</span><span class="${cls(x.r)}">${fR(x.r)}</span></p>`).join('')}</div>`; }).join('')}</div>`;
    const op = K.flatMap(k => R.per[k].open.map(t => ({ ...t, k })));
    const openTbl = op.length ? `<h3>現在的持倉／掛單 <small>（回測跑到最新一根時還沒結束的；上線的策略會在趨勢訊號頁用最新 K 線持續追蹤）</small></h3><table class="stk"><thead><tr><th>策略</th><th>幣種</th><th>方向</th><th>進場</th><th>停損</th><th>狀態</th><th>目前</th></tr></thead><tbody>` +
      op.sort((a, b) => b.t0 - a.t0).map(t => `<tr data-act="chart" data-s="${esc(t.s)}"><td style="color:${LABC[t.k]}">${LABN[t.k]}</td><td><b>${esc(nm(t.s))}</b><small>${mdhm(t.t0)}</small></td><td class="${t.d > 0 ? 'up' : 'dn'}">${t.d > 0 ? '做多' : '做空'}</td><td>${fmtP(t.e)}</td><td>${fmtP(t.stop ?? t.sl)}</td><td>${esc(t.why)}</td><td class="${cls(t.r)}">${t.wait ? '—' : fR(t.r)}</td></tr>`).join('') + '</tbody></table>' : '';
    const fl = S.lab.flt, tr = K.filter(k => fl === 'all' || fl === k).flatMap(k => R.per[k].trades.map(t => ({ ...t, k }))).sort((a, b) => b.t1 - a.t1).slice(0, 120);
    const trTbl = `<h3>交易明細 <small>（最近 120 筆）</small><span class="seg">${[['all', '全部'], ...K.map(k => [k, LABN[k].split('（')[0]])].map(([a, b]) => `<button data-act="labflt" data-k="${a}" class="${fl === a ? 'on' : ''}">${b}</button>`).join('')}</span></h3>` +
      `<table class="stk"><thead><tr><th>策略</th><th>幣種</th><th>方向</th><th>進場</th><th>出場</th><th>結果</th><th>R</th></tr></thead><tbody>` +
      tr.map(t => `<tr data-act="chart" data-s="${esc(t.s)}"><td style="color:${LABC[t.k]}">${LABN[t.k].split('（')[0]}</td><td><b>${esc(nm(t.s))}</b><small>${mdhm(t.t0)}</small></td><td class="${t.d > 0 ? 'up' : 'dn'}">${t.d > 0 ? '做多' : '做空'}</td><td>${fmtP(t.e)}</td><td>${fmtP(t.x)}<small>${mdhm(t.t1)}</small></td><td><span class="why ${t.r > 0 ? 'w' : 'l'}">${esc(t.why)}</span></td><td class="${cls(t.r)}">${fR(t.r)}</td></tr>`).join('') + '</tbody></table>';
    res = `<div class="labr"><div class="labv">${verdict}<small>${R.src} · 前 ${R.coins} 大 · 手續費 ${R.cfg.fee}% 每邊 · ${mdhm(R.at)} 跑的${R.stopped ? '（中途停止）' : ''}</small></div><div class="labtw">${tbl}</div><h3>累積 R 曲線</h3>${labCurve(R.per)}<div class="lableg">${K.map(k => `<span><i style="background:${LABC[k]}"></i>${LABN[k]}</span>`).join('')}</div><h3>各幣表現</h3>${coinTbl}${openTbl}${trTbl}` +
      `<p class="secn">回測假設：突破、均線在訊號下一根開盤成交，SMC 用掛單價；七因子、3+1、趨勢共振、QQE、趨勢 MTF 跟 Pine 一樣在訊號那根收盤價成交；LuxAlgo SMC 用 OB 掛單價成交（跳空就用開盤價）。同一根 K 線同時碰到停損和停利時當作先停損（保守）；不含滑價和資金費率。七因子、趨勢共振、QQE、趨勢 MTF 的 Pine 原版只有進場訊號，出場（停損／止盈／反向換邊）是這裡補的。過去績效不代表未來。</p></div>`;
  }
  el.innerHTML = `<div class="sech"><h2>策略實驗室</h2><small>同一批幣、同樣手續費，把策略放在一起比；想上線的策略勾「套用到趨勢訊號」</small></div>${cfg}${optHtml()}${res}`;
  renderLabProg();
}
// 設定變更
document.addEventListener('change', e => {
  const f = e.target.dataset && e.target.dataset.lab; if (!f) return;
  const [k, key] = f.split('.'), o = k ? S.lab.cfg[k] : S.lab.cfg, name = key || k;
  const v = e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'number' ? +e.target.value : e.target.tagName === 'SELECT' && /^\d+$/.test(e.target.value) ? +e.target.value : e.target.value;
  if (k) o[key] = v; else S.lab.cfg[name] = v;
  LS.set('hh_lab', S.lab.cfg);
  if (key === 'live') toastMsg('趨勢訊號', '', `${LABN[k]}${v ? ' 已套用，會用最新 K 線開始跑' : ' 已從趨勢訊號移除'}`);
  if (key === 'live' || (k && S.lab.cfg[k]?.live) || name === 'sgDays' || name === 'sgCoins') sgSoon();
  if (e.target.type === 'checkbox' || name === 'etf' || name === 'exit') renderLab();
  if (name === 'sgDays' || name === 'sgCoins') { renderSig(); if ($('.tsset')) openTsSet(); }
});

// ---------- 趨勢訊號：策略實驗室勾選的策略，用最新收盤的 K 線即時跑 ----------
// 每根 K 線收盤後重算一次（只補抓新的 K 線），顯示近幾天的訊號和還在進行中的單，追蹤止損／止盈；有新訊號會跳通知
const SG = { K: new Map(), busy: false, again: false, next: 0, prog: '', res: null, err: '', seen: new Set(), spk: {}, byId: new Map(), gid: 0 };
const SGF = { d: '', tf: [], hq: false, bell: true, ...LS.get('hh_sgf', {}) };
// 即時用的 K 線：第一次整段抓，之後只補新收盤的；只回傳已經收盤的 K 棒（跟 Pine 的 barstate.isconfirmed 一樣）
async function sgK(sym, iv, bars) {
  const ms = IVMS[iv], now = Date.now(), key = `${sym}|${iv}`;
  let c = SG.K.get(key);
  if (DEMO) return Mock.get(`/fapi/v1/klines?symbol=${sym}&interval=${iv}&limit=${bars + 1}`).map(kRow).filter(b => b[0] + ms <= now).slice(-bars);
  if (!c || c.want < bars) { const r = await klFetch(sym, iv, bars + 1); c = { bs: r.bs, B: r.B, want: bars }; SG.K.set(key, c); }
  else if (c.B.length && now >= c.B[c.B.length - 1][0] + ms) {
    const miss = Math.min(1000, Math.ceil((now - c.B[c.B.length - 1][0]) / ms) + 1);
    const k = (await labGet(`/fapi/v1/klines?symbol=${c.bs}&interval=${iv}&limit=${miss}`)).map(kRow), t0 = k.length ? k[0][0] : Infinity;
    c.B = c.B.filter(b => b[0] < t0).concat(k).slice(-(c.want + 5));
  }
  return c.B.filter(b => b[0] + ms <= now).slice(-bars);
}
const sgLiveKeys = () => LABKEYS.filter(k => S.lab.cfg[k].live);
// 進行中的單可能開很久（均線、突破），所以即時至少抓 30 天；其他至少 10 天
const sgDaysFor = k => Math.max(S.lab.cfg.sgDays || 7, k === 'bo' || k === 'ma' ? 30 : 10);
let sgT = 0;
function sgSoon() { clearTimeout(sgT); sgT = setTimeout(() => { SG.next = 0; if (SG.busy) SG.again = true; else sgRun(); }, 1200); }
async function sgRun() {
  const keys = sgLiveKeys();
  if (!keys.length) { SG.res = null; renderSig(); return; }
  if (SG.busy || !S.uni.length) return;
  if (S.lab.run) { SG.next = Date.now() + 30e3; return; }              // 回測中先讓回測跑
  const cfg = S.lab.cfg, fee = cfg.fee / 100, coins = S.uni.slice(0, cfg.sgCoins || 30), items = [], since = Date.now() - (cfg.sgDays || 7) * 864e5;
  SG.busy = true; SG.err = ''; renderSig();
  let fails = 0, i = 0;
  try {
    for (const sym of coins) {
      SG.prog = `${++i}/${coins.length}`; const pe = $('#sgProg'); if (pe) pe.textContent = `計算中 ${SG.prog}`;
      const mine = [];
      for (const k of keys) {
        try {
          const T = await runStrat(k, sym, cfg[k], fee, sgDaysFor(k), (tf, n) => sgK(sym, tf, n), (tf, n) => sgK('BTCUSDT', tf, n));
          for (const t of T) if (t.open || t.t0 >= since) mine.push({ ...t, k });
        } catch (e) { fails++; console.warn('趨勢訊號略過', LABN[k], sym, e); }
      }
      if (mine.length) {
        try {   // 高品質＝訊號方向跟 1H、4H 結構方向都一致；順便抓卡片上的 12 小時走勢（15 分 K）
          const b1 = biasLine(await sgK(sym, '1h', 200), IVMS['1h'], 4), b4 = biasLine(await sgK(sym, '4h', 150), IVMS['4h'], 4);
          const at = (L, t) => { let v = 0; for (const x of L) { if (x[0] > t) break; v = x[1]; } return v; };
          for (const t of mine) { const w = t.wait ? Date.now() : t.t0; t.hq = at(b1, w) === t.d && at(b4, w) === t.d; }
          SG.spk[sym] = (await sgK(sym, '15m', 48)).map(b => [b[0] + 9e5, b[4]]);
        } catch (e) { console.warn('趨勢訊號略過（走勢）', sym, e); }
        items.push(...mine);
      }
      await new Promise(r => setTimeout(r, 0));
    }
    // 新訊號通知：最近兩根以內才出現的（剛打開網頁也不會把舊訊號全部叫一遍）；一次超過 3 個就合成一則
    const fresh = [];
    for (const t of items) {
      if (t.wait) continue;
      const id = `${t.k}|${t.s}|${t.d}|${t.t0}`;
      if (SG.seen.has(id)) continue;
      SG.seen.add(id);
      if (Date.now() - t.t0 <= 2 * IVMS[labTf(t.k)] + 60e3) fresh.push(t);
    }
    const ntf = (title, body) => { try { if (window.Notification && Notification.permission === 'granted') new Notification(title, { body }); } catch { } };
    if (!SGF.bell) fresh.length = 0;
    if (fresh.length > 3) {
      const line = fresh.slice(0, 6).map(t => `${nm(t.s)} ${t.d > 0 ? '多' : '空'}`).join('、') + (fresh.length > 6 ? ` 等 ${fresh.length} 個` : '');
      toastMsg('趨勢訊號', '', `這次有 ${fresh.length} 個新訊號：${line}`); ntf(`趨勢訊號：${fresh.length} 個新訊號`, line);
    } else for (const t of fresh) {
      const line = `${LABN[t.k].split('（')[0]} ${t.d > 0 ? '做多' : '做空'} · 進場 ${fmtP(t.e)} · 止損 ${fmtP(t.sl)}${t.tps ? ' · ' + (t.tps.length > 1 ? 'TP1 ' : '止盈 ') + fmtP(t.tps[0]) : ''}`;
      toastMsg('趨勢訊號', t.s, line); ntf(`${nm(t.s)} ${t.d > 0 ? '做多' : '做空'}（${LABN[t.k].split('（')[0]}）`, line);
    }
    SG.res = { at: Date.now(), items, keys, coins: coins.length, fails, days: cfg.sgDays || 7 };
    if (fails && fails >= coins.length * keys.length) SG.err = '抓不到 K 線，稍後自動重試';
  } catch (e) { SG.err = String(e.message || e); }
  finally {
    SG.busy = false;
    const ms = Math.min(...keys.map(k => IVMS[labTf(k)]));             // 下一根 K 線收盤後 15 秒再算
    SG.next = SG.err ? Date.now() + 60e3 : (Math.floor(Date.now() / ms) + 1) * ms + 15e3;
    renderSig();
    if (SG.again) { SG.again = false; sgSoon(); }
  }
}
function sgTick() { if (sgLiveKeys().length && !SG.busy && Date.now() >= SG.next) sgRun(); }
const sgPx = t => S.live[t.s] ?? t.x;
// 兩次重算之間價格先碰到停損／下一個止盈：先標出來，等 K 線收盤重算時正式結算
const sgHit = t => { if (!t.open || t.wait) return 0; const px = sgPx(t), st = t.stop ?? t.sl, tp = t.tps && t.tps.length > 1 ? t.tps[t.hit] : t.tp; if (st != null && (t.d > 0 ? px <= st : px >= st)) return -1; if (tp && (t.d > 0 ? px >= tp : px <= tp)) return 1; return 0; };
const sgLiveR = t => { if (!t.risk) return t.r; const h = sgHit(t), px = h < 0 ? (t.stop ?? t.sl) : h > 0 && t.tp && !(t.tps && t.tps.length > 1) ? t.tp : sgPx(t); return (t.done + t.left * t.d * (px - t.e)) / t.risk; };
const sgAgo = t => { const m = (Date.now() - t) / 6e4; return m < 60 ? `${Math.max(1, Math.round(m))} 分前` : m < 2880 ? `${Math.round(m / 60)} 小時前` : `${Math.round(m / 1440)} 天前`; };
// ---------- 趨勢訊號頁（照數據獵手的版面）----------
const TFL = { '5m': '5分鐘', '15m': '15分鐘', '30m': '30分鐘', '1h': '1小時', '4h': '4小時', '1d': '日線' };
const tsId = t => `${t.k}|${t.s}|${t.d}|${t.t0}`;
const tsAgo = t => sgAgo(t).replace(/ /g, '');
const pad2 = n => String(n).padStart(2, '0');
const ymdhm = t => { const d = new Date(t); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const tradeUrl = s => OKX ? `https://www.okx.com/zh-hant/trade-swap/${oid(s).toLowerCase()}` : `https://www.binance.com/zh-TC/futures/${s}`;
const IC = {
  bm: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M6 3h12v18l-6-4.5L6 21z"/></svg>',
  sh: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M8.2 10.8l7.6-4.4M8.2 13.2l7.6 4.4"/></svg>',
  bell: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>',
};
const tsPass = t => (!SGF.d || (SGF.d === 'long') === (t.d > 0)) && (!SGF.tf.length || SGF.tf.includes(labTf(t.k))) && (!SGF.hq || t.hq);
// 狀態：[文字, 顏色]
function tsStatus(t) {
  if (t.wait) return [t.d > 0 ? '等待做多' : '等待做空', 'gd'];
  if (t.open) { const h = sgHit(t); return h < 0 ? ['觸及止損', 'dn'] : h > 0 ? ['觸及止盈', 'up'] : [t.hit ? `TP${t.hit} ✓` : '進行中', 'gd']; }
  const w = t.why;
  if (w === '止盈' || w === '平保') return [w, 'up'];
  if (w === '止損') return ['止損', 'dn'];
  return [({ '反向訊號': '反向出場', '燈變色': '燈變色出場' })[w] || w.replace(/ /g, ''), t.r > 0 ? 'up' : 'dn'];
}
// 卡片上的「價格趨勢 · 15M」：最近 12 小時的 15 分收盤＋現價，虛線＝觸發價，直線＝訊號時間
function tsSpark(t) {
  const P = [...(SG.spk[t.s] || [])], px = S.live[t.s], now = Date.now();
  if (px && P.length) P.push([now, px]);
  if (P.length < 2) return '<div class="tsk"><div class="tsk1"><span>價格趨勢 · 15M</span></div><p class="tskn">走勢資料載入中…</p></div>';
  const W = 400, H = 100, t0 = P[0][0], t1 = P[P.length - 1][0], V = P.map(p => p[1]), lo = Math.min(...V), hi = Math.max(...V);
  const pd = (hi - lo) * .14 || hi * .002, y0 = lo - pd, y1 = hi + pd, X = x => (x - t0) / ((t1 - t0) || 1) * W, Y = v => H - (v - y0) / (y1 - y0) * H;
  const ch = (V[V.length - 1] / V[0] - 1) * 100, col = ch >= 0 ? '#2ebd85' : '#f6465d', g = 'tsg' + (++SG.gid), pts = P.map(p => `${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(' ');
  const live = px && now - P[P.length - 2][0] < 30 * 60e3;
  const trig = t.e >= y0 && t.e <= y1 ? `<line x1="0" x2="${W}" y1="${Y(t.e).toFixed(1)}" y2="${Y(t.e).toFixed(1)}" stroke="rgba(236,232,223,.3)" stroke-width="1" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>` : '';
  const inW = t.t0 >= t0 && t.t0 <= t1, mx = inW ? X(t.t0) : 0;
  return `<div class="tsk"><div class="tsk1"><span>價格趨勢 · 15M <i class="${live ? 'on' : ''}"></i>${live ? '即時' : '待更新'}</span><b class="${ch >= 0 ? 'up' : 'dn'}">${pcs(ch)}</b></div>` +
    `<div class="tskc"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="${g}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${col}" stop-opacity=".32"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></linearGradient></defs>` +
    `<polygon points="0,${H} ${pts} ${W},${H}" fill="url(#${g})"/>${trig}<polyline points="${pts}" fill="none" stroke="${col}" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>` +
    (inW ? `<line x1="${mx.toFixed(1)}" x2="${mx.toFixed(1)}" y1="14" y2="${H}" stroke="rgba(236,232,223,.6)" stroke-width="1.2" vector-effect="non-scaling-stroke"/>` : '') + `</svg>` +
    (inW ? `<em class="${t.d > 0 ? 'up' : 'dn'}" style="left:${(mx / W * 100).toFixed(1)}%">${t.d > 0 ? '做多' : '做空'}</em>` : '') + `</div>` +
    `<div class="tsk2"><span>低 ${fmtP(lo)} · 高 ${fmtP(hi)}</span><span>最近 12 小時</span></div></div>`;
}
function tsCard(t, hist) {
  const id = esc(tsId(t)), up = t.d > 0, st = tsStatus(t), fav = S.favs.includes(t.s);
  return `<div class="tsc ${up ? 'up' : 'dn'} ${t.hq ? 'hq' : ''}">` +
    `<div class="tsh"><b class="tsn" data-act="chart" data-s="${esc(t.s)}" title="開行情圖">${esc(nm(t.s))}</b><button class="tsi fv ${fav ? 'on' : ''}" data-act="fav" data-s="${esc(t.s)}" aria-label="收藏">${IC.bm}</button>${t.hq ? '<span class="tshq">高品質</span>' : ''}<span class="tslk">${A.links(t.s)}</span>` +
    `<span class="sp"></span><small>${hist ? mdhm(t.t0) : tsAgo(t.t0)}</small><button class="tsi" data-act="tsshare" data-id="${id}" aria-label="分享">${IC.sh}</button><button class="tscalc" data-act="tscalc" data-id="${id}">計算機</button></div>` +
    tsSpark(t) +
    `<div class="ts3"><div><small>方向</small><b class="${up ? 'up' : 'dn'}">${up ? '做多' : '做空'}</b></div><div><small>狀態</small><b class="${st[1]}" ${t.open ? `data-tsst="${id}"` : ''}>${esc(st[0])}</b></div><div><small>時區</small><b>${TFL[labTf(t.k)] || labTf(t.k)}</b></div></div>` +
    `<div class="tsf"><div><small>觸發價格</small><b>${fmtP(t.e)}</b></div><button class="tsgo" data-act="tsdet" data-id="${id}">查看詳情</button></div></div>`;
}
function tsLists() {
  const R = SG.res; if (!R) return { all: [], act: [], done: [] };
  const all = R.items.filter(t => R.keys.includes(t.k)), now = Date.now();
  SG.byId = new Map(all.map(t => [tsId(t), t]));
  return {
    all,
    act: all.filter(t => t.open && tsPass(t)).sort((a, b) => (a.wait - b.wait) || b.t0 - a.t0),
    done: all.filter(t => !t.open && t.t1 >= now - 864e5 && tsPass(t)).sort((a, b) => b.t1 - a.t1),
    hist: all.filter(t => !t.open && tsPass(t)).sort((a, b) => b.t1 - a.t1),
  };
}
function renderSig() {
  const el = $('#t-trend'); if (!el || el.hidden) return;
  const keys = sgLiveKeys(), R = SG.res, tfs = [...new Set(keys.map(labTf))].sort((a, b) => IVMS[a] - IVMS[b]);
  const chip = (act, k, on, txt, c = '') => `<button class="tsch ${c} ${on ? 'on' : ''}" data-act="${act}" data-k="${k}">${txt}</button>`;
  const L = tsLists();
  const head = `<div class="tshd"><h3>趨勢訊號</h3><button class="tsbell ${SGF.bell ? 'on' : ''}" data-act="tsbell" title="${SGF.bell ? '新訊號通知：開' : '新訊號通知：關'}" aria-label="新訊號通知">${IC.bell}<i></i></button>` +
    chip('tsfd', 'long', SGF.d === 'long', '做多 📈', 'l') + chip('tsfd', 'short', SGF.d === 'short', '做空 📉', 's') + tfs.map(tf => chip('tsftf', tf, SGF.tf.includes(tf), TFL[tf] || tf)).join('') + chip('tshq', 'hq', SGF.hq, '高品質') +
    `<span class="sp"></span><small class="tscnt">${L.act.length + L.done.length} 則</small><button class="tsbtn" data-act="tshist">歷史紀錄</button><button class="tsbtn" data-act="tsset" title="策略設定" aria-label="策略設定">⚙</button></div>`;
  if (!keys.length) { el.innerHTML = head + `<div class="tsnone tsnil">還沒有套用任何策略。<br>到「策略實驗室」，在想用的策略卡片下面勾「套用到趨勢訊號」，這裡就會開始跑。<br><button class="labbtn" data-act="tab" data-t="lab">去策略實驗室</button></div>`; return; }
  const foot = `<p class="secn tsfoot">使用中：${keys.map(k => `<b style="color:${LABC[k]}">${LABN[k].split('（')[0]}</b>`).join('、')} · 前 ${S.lab.cfg.sgCoins || 30} 大。高品質＝訊號方向跟 1H、4H 結構方向都一致。每根 K 線收盤後才算，止損／止盈照策略實驗室的規則追蹤；不是投資建議。</p>`;
  // 摘要（放回原本的：使用中的策略、幣種／天數、更新時間、進行中／等待進場／已結束／合計）
  const cfg = S.lab.cfg, sel = (f, v, o) => `<select data-lab="${f}">${o.map(([a, b]) => `<option value="${a}" ${String(v) === String(a) ? 'selected' : ''}>${b}</option>`).join('')}</select>`;
  const bar = `<p class="sgdesc">策略實驗室勾「套用到趨勢訊號」的策略，用最新收盤的 K 線即時跑；每根 K 線收盤後重算，追蹤止損／止盈</p>` +
    `<div class="sgbar"><div class="sgon">${keys.map(k => `<span style="--c:${LABC[k]}">${LABN[k].split('（')[0]} · ${TFN[labTf(k)] || labTf(k)}</span>`).join('')}<button data-act="tab" data-t="lab">調整策略</button></div>` +
    `<div class="sgst">${sel('.sgCoins', cfg.sgCoins || 30, [[10, '前 10 大'], [30, '前 30 大'], [60, '前 60 大']])}${sel('.sgDays', cfg.sgDays || 7, [[3, '近 3 天'], [7, '近 7 天'], [14, '近 14 天']])}` +
    `<span id="sgProg">${SG.busy ? `計算中 ${SG.prog}` : R ? `${hm(R.at)} 更新 · 下次 ${hm(SG.next)}` : ''}</span><button data-act="sgrun" ${SG.busy ? 'disabled' : ''}>立即更新</button></div></div>`;
  let sum4 = '';
  if (R) {
    const since = Date.now() - R.days * 864e5, all = L.all.filter(t => t.open || t.t0 >= since), cl = all.filter(t => !t.open), w = cl.filter(t => t.r > 0).length, tot = sum(cl.map(t => t.r));
    sum4 = `<div class="sgsum"><div><small>進行中</small><b>${all.filter(t => t.open && !t.wait).length}</b></div><div><small>等待進場</small><b>${all.filter(t => t.wait).length}</b></div>` +
      `<div><small>近 ${R.days} 天已結束</small><b>${cl.length}<small> 筆 · 勝率 ${cl.length ? Math.round(w / cl.length * 100) : 0}%</small></b></div><div><small>已結束合計</small><b class="${cls(tot)}">${fR(tot)}</b></div></div>`;
  }
  if (!R) { el.innerHTML = head + bar + `<div class="tsnone">${SG.err ? esc(SG.err) : '第一次要下載 K 線，前 30 大大約 1～2 分鐘…'}</div>` + foot; return; }
  const MAX = 60;
  el.innerHTML = head + bar + sum4 + (L.act.length ? `<div class="tsg">${L.act.map(t => tsCard(t)).join('')}</div>` : '<div class="tsnone">暫無入場訊號</div>') +
    `<div class="tsdiv"><span>已結單區</span></div>` +
    (L.done.length ? `<div class="tsg">${L.done.slice(0, MAX).map(t => tsCard(t)).join('')}</div>${L.done.length > MAX ? `<p class="tsmore">近 24 小時還有 ${L.done.length - MAX} 則，看「歷史紀錄」</p>` : ''}` : '<div class="tsnone sm">近 24 小時沒有結單的訊號，更早的在「歷史紀錄」</div>') + foot;
}
// 歷史紀錄：近 N 天已結單（照目前的篩選）
function openTsHist() {
  const L = tsLists(), H = L.hist.slice(0, 200);
  openModal(`<button class="mx" data-act="close" aria-label="關閉">×</button><div class="tshm"><h3>歷史紀錄</h3><small>近 ${SG.res?.days || 7} 天已結單 · ${L.hist.length} 則${L.hist.length > 200 ? '（顯示最近 200 則）' : ''}${SGF.d || SGF.tf.length || SGF.hq ? ' · 照目前的篩選' : ''}</small>` +
    (H.length ? `<div class="tshl">${H.map(t => tsCard(t, true)).join('')}</div>` : '<div class="tsnone">沒有已結單的訊號</div>') + '</div>');
  $('#mbox').classList.add('tshmb');
}
// 設定：用哪些策略（到策略實驗室勾）、幣種範圍、歷史保留天數
function openTsSet() {
  const c = S.lab.cfg, keys = sgLiveKeys(), sel = (f, v, o) => `<select data-lab="${f}">${o.map(([a, b]) => `<option value="${a}" ${String(v) === String(a) ? 'selected' : ''}>${b}</option>`).join('')}</select>`;
  openModal(`<button class="mx" data-act="close" aria-label="關閉">×</button><div class="tsset"><h3>趨勢訊號設定</h3>` +
    `<div class="row"><span>使用中的策略</span><div>${keys.length ? keys.map(k => `<em style="--c:${LABC[k]}">${LABN[k].split('（')[0]} · ${TFL[labTf(k)] || labTf(k)}</em>`).join('') : '（還沒有）'}<button class="lnk" data-act="tsgolab">到策略實驗室調整 →</button></div></div>` +
    `<div class="row"><span>幣種範圍</span>${sel('.sgCoins', c.sgCoins || 30, [[10, '前 10 大'], [30, '前 30 大'], [60, '前 60 大']])}</div>` +
    `<div class="row"><span>歷史紀錄保留</span>${sel('.sgDays', c.sgDays || 7, [[3, '近 3 天'], [7, '近 7 天'], [14, '近 14 天']])}</div>` +
    `<div class="row"><span>更新</span><div>${SG.busy ? `計算中 ${SG.prog}` : SG.res ? `${hm(SG.res.at)} 更新，下次 ${hm(SG.next)}（每根 K 線收盤後）` : '準備中'} <button class="lnk" data-act="sgrun">立即更新</button></div></div></div>`);
}
// 即時盤面：用現在的評分資料看原訊號還成不成立
function tsBoard(t) {
  const m = S.m[t.s], sc = S.sc[t.s]?.['1h'], dw = t.d > 0 ? '做多' : '做空';
  if (!m || !sc) return `<div class="tsbd nt" id="tsBoard"><p class="h">即時盤面 · 暫無資料</p><p>這檔不在目前掃描的幣種裡，沒有即時盤面可以比對。</p></div>`;
  const w = m.w['1h'], buy = w.cvd >= .03, sell = w.cvd <= -.03;
  const md = (w.p > .2 && !sell) || (buy && w.p >= 0) ? 1 : (w.p < -.2 && !buy) || (sell && w.p <= 0) ? -1 : 0;
  const oiT = w.oi >= .5 ? '持倉增加' : w.oi <= -.5 ? '持倉減少' : '持倉持平';
  const rows = [['市場動能', oiT, md > 0 ? 'up' : md < 0 ? 'dn' : 'nt', `近一小時，${oiT}，${buy ? '主動買盤多於賣盤' : sell ? '主動賣盤多於買盤' : '主動買賣差不多'}；${md > 0 ? '短線買方略占上風' : md < 0 ? '短線賣方略占上風' : '多空拉鋸'}。（價格 ${sg(w.p)}%、OI ${sg(w.oi)}%）`]];
  const f = (S.fund[t.s] ?? m.f ?? 0) * 100;
  rows.push(['資金費率', ...(Math.abs(f) < .015 ? ['正常', 'nt', `資費 ${sg(f, 4)}%，在該幣常態區間內，不作為方向判斷`] : f >= .05 ? ['極度偏多', 'dn', `資費 ${sg(f, 4)}%，做多的人付很多錢，追多擁擠`] : f > 0 ? ['偏多', 'nt', `資費 ${sg(f, 4)}% 略高，多方稍微擁擠`] : f <= -.05 ? ['極度偏空', 'up', `資費 ${sg(f, 4)}%，做空的人付很多錢，有軋空燃料`] : ['偏空', 'nt', `資費 ${sg(f, 4)}% 略低，空方稍微擁擠`])]);
  const rt = S.rt[t.s];
  if (rt) { const lp = rt.glob / (1 + rt.glob) * 100, x = lp.toFixed(0); rows.push(['散戶情緒', ...(lp >= 55 ? ['偏空', 'dn', `散戶${lp >= 60 ? '' : '略'}偏多（做多 ${x}%），對空方小幅有利`] : lp <= 45 ? ['偏多', 'up', `散戶${lp <= 40 ? '' : '略'}偏空（做多 ${x}%），對多方小幅有利`] : ['中性', 'nt', `多空情緒均衡（做多 ${x}%）`])]); }
  else rows.push(['散戶情緒', '載入中', 'nt', '正在抓多空帳戶比…']);
  const btc = S.m.BTCUSDT;
  if (t.s === 'BTCUSDT') rows.push(['相對強弱', '基準', 'nt', 'BTC 本身就是大盤基準']);
  else if (btc) { const d = w.p - btc.w['1h'].p; rows.push(['相對強弱', ...(Math.abs(d) < .5 ? ['近似BTC', 'nt', `與 BTC 走勢相近（差距 ${sg(d, 1)}%）`] : d > 0 ? ['強於BTC', 'up', `近一小時比 BTC 強 ${d.toFixed(1)}%`] : ['弱於BTC', 'dn', `近一小時比 BTC 弱 ${(-d).toFixed(1)}%`])]); }
  const bad = t.d > 0 ? sc.s <= -3 : sc.s >= 3, good = t.d > 0 ? sc.s >= 3 : sc.s <= -3;
  return `<div class="tsbd ${bad ? 'bad' : 'ok'}" id="tsBoard">` +
    (bad ? `<p class="h">⚠ 即時盤面已轉為與原訊號（${dw}）相反 <small>· 即時</small></p><p>原訊號方向的條件已不成立，不建議續抱或追進，請以當前盤面與止損為準。</p>`
      : `<p class="h">✅ 即時盤面仍支持原訊號（${dw}） <small>· 即時</small></p><p>${good ? '當前數據與原訊號方向一致，可依計畫續抱 / 操作。' : '當前數據沒有明顯反向，可依計畫操作，留意止損。'}</p>`) +
    `<p class="sub">盤面細節（即時）</p>${rows.map(([k, tg, c, x]) => `<div class="tsr"><span class="k">${k}</span><span class="tg ${c}">${esc(tg)}</span><p>${esc(x)}</p></div>`).join('')}</div>`;
}
function openTsDet(id) {
  const t = SG.byId.get(id); if (!t) return;
  ratioFor(t.s);
  const up = t.d > 0, tf = labTf(t.k), st = tsStatus(t), multi = t.tps && t.tps.length > 1, tp = multi ? t.tps[0] : t.tp || (t.tps && t.tps[0]) || 0;
  const Rk = x => +(Math.abs(x - t.e) / Math.abs(t.e - t.sl)).toFixed(1), rr = t.e === t.sl ? '—' : multi ? `1:${Rk(t.tps[0])}~${Rk(t.tps[t.tps.length - 1])}` : tp ? `1:${Rk(tp)}` : '—';
  const exitN = { ma: '反向交叉', bo: '移動停損', rz: S.lab.cfg.rz.exit === 'st' ? '燈變色' : '反向訊號', f7p: S.lab.cfg.f7p.exit === 'trail' ? '1R 後移動停損' : '反向訊號', mtf: S.lab.cfg.mtf.exit === 'st' ? '均線反向' : '反向訊號' }[t.k] || '反向訊號';
  const res = t.wait ? '' : t.open ? ` · 浮動 ${fR(sgLiveR(t))}` : ` · ${fR(t.r)}`;
  const bad = (sc => sc && (t.d > 0 ? sc.s <= -3 : sc.s >= 3))(S.sc[t.s]?.['1h']);
  openModal(`<div class="tsdh"><div><h3>${esc(nm(t.s))}<span class="tslk">${A.links(t.s)}</span></h3><small>趨勢訊號 · ${esc(LABN[t.k])}</small></div><button class="mx" data-act="close" aria-label="關閉">×</button></div>` +
    `<div class="tsdb"><div class="tsd2"><div class="dir ${up ? 'up' : 'dn'}"><small>方向</small><b>${up ? '做多 📈' : '做空 📉'}</b></div><div class="per"><small>週期</small><b>${TFL[tf] || tf}</b></div></div>` +
    `<div class="tsdx"><small>訊號時間</small><b>${ymdhm(t.t0)}</b><span class="${st[1]}">${esc(st[0])}${res}</span></div>` +
    `<div class="tsdx big"><small>${t.wait ? (t.k === 'lux' ? '掛單價（回踩 OB 成交）' : '觸發價格（回測 OB 收回才進場）') : '觸發價格'}</small><b>${fmtP(t.e)}</b></div>` +
    `<div class="tsd3"><div class="sl"><small>建議止損</small><b>${fmtP(t.open ? (t.stop ?? t.sl) : t.sl)}</b></div><div class="tp"><small>建議止盈</small><b>${tp ? fmtP(tp) : exitN}</b>${multi ? `<em>${t.tps.slice(1).map((x, j) => `TP${j + 2} ${fmtP(x)}`).join(' · ')}${t.k === 'f7p' || t.k === 'lux' ? '（TP1 出一半後保本）' : ''}</em>` : ''}</div><div class="rr"><small>R:R</small><b>${rr}</b></div></div>` +
    tsBoard(t) + `</div><a class="tsorder ${bad ? 'bad' : ''}" href="${tradeUrl(t.s)}" target="_blank" rel="noopener">⚡ 快速下單</a>`);
  $('#mbox').classList.add('tsdm');
  SG.detId = id;
  setTimeout(() => { if (SG.detId === id && !$('#modal').hidden) { const b = $('#tsBoard'); if (b) b.outerHTML = tsBoard(t); } }, 2500);   // 散戶多空比抓到了就補上
}
function tsShare(id) {
  const t = SG.byId.get(id); if (!t) return;
  const tp = t.tps && t.tps.length > 1 ? `TP1 ${fmtP(t.tps[0])} / TP2 ${fmtP(t.tps[1])} / TP3 ${fmtP(t.tps[2])}` : t.tp ? `止盈 ${fmtP(t.tp)}` : '';
  const txt = `${nm(t.s)} ${t.d > 0 ? '做多' : '做空'}（${LABN[t.k].split('（')[0]} · ${TFL[labTf(t.k)] || labTf(t.k)}）\n觸發 ${fmtP(t.e)}｜止損 ${fmtP(t.sl)}${tp ? '｜' + tp : ''}\n訊號時間 ${ymdhm(t.t0)} · ${tsStatus(t)[0]}\n— HODL 24/7 數據雷達`;
  if (navigator.share) navigator.share({ text: txt }).catch(() => { });
  else navigator.clipboard?.writeText(txt).then(() => toastMsg('趨勢訊號', t.s, '已複製訊號內容'), () => toastMsg('趨勢訊號', t.s, '複製失敗'));
}

// ---------- 倉位計算機（右側抽屜，照數據獵手）----------
// 倉位價值＝止損金額 ÷ 止損距離；建議槓桿讓止損只用掉約一半保證金（離強平還有緩衝）
const CALC = { lev: null, sym: '' };
function openCalc(o = {}) {
  const c = LS.get('hh_calc', {}), num = v => v == null || v === '' || !isFinite(+v) ? '' : String(+(+v).toPrecision(6));
  CALC.lev = null; CALC.sym = o.sym || '';
  $('#dwp').innerHTML = `<div class="dwh"><button class="dwx" data-act="dwclose" aria-label="返回">‹</button><div><small data-act="dwhelp">交易管家 · 功能說明</small><h3>倉位計算機</h3></div><button class="dwx" data-act="dwclose" aria-label="關閉">×</button></div>` +
    `<div class="dwb"><p class="dwi">輸入帳戶資金與止損距離，計算這筆交易可承受的倉位。${o.sym ? `<br><b>${esc(nm(o.sym))}</b> ${o.d > 0 ? '做多' : '做空'}${o.k ? `（${esc(LABN[o.k].split('（')[0])}）` : ''}` : ''}</p>` +
    `<p class="dwhelp" hidden>止損金額＝帳戶資金 × 單筆風險；倉位價值＝止損金額 ÷ 止損距離。槓桿只決定要放多少保證金，不會改變這筆最多虧多少。建議槓桿讓止損大約用掉一半保證金，離強平還有緩衝（強平價是粗估，沒算維持保證金）。</p>` +
    `<div class="dwg"><label>帳戶資金（USDT）<input id="dwBal" inputmode="decimal" value="${(+c.bal || 1000).toLocaleString('en-US')}"></label><label>單筆風險（%）<input id="dwRisk" inputmode="decimal" value="${num(c.risk ?? 1)}"></label>` +
    `<label>進場價格<input id="dwEn" inputmode="decimal" value="${num(o.e)}"></label><label>止損價格<input id="dwSl" inputmode="decimal" value="${num(o.sl)}"></label></div>` +
    `<div class="dwl"><div class="dwl1"><div><b>實際使用槓桿</b><small>最終下單採用的數值</small></div><button class="dwsug" data-act="dwsug">建議 <b id="dwSug">—</b></button></div>` +
    `<div class="dwl2"><span id="dwLev">—</span><div><button data-act="dwstep" data-v="1" aria-label="加 1">^</button><button data-act="dwstep" data-v="-1" aria-label="減 1">v</button></div></div>` +
    `<input type="range" id="dwRange" min="1" max="100" step="1" value="10"><div class="dwt"><span>1x</span><span>25x</span><span>50x</span><span>75x</span><span>100x</span></div>` +
    `<div class="dwq">${[5, 10, 20, 50].map(v => `<button data-act="dwlev" data-v="${v}">${v}x</button>`).join('')}<button data-act="dwsug">同建議</button></div>` +
    `<p class="dwn">幣種槓桿上限若小於建議值，請降低槓桿調整</p>` +
    `<div class="dwr"><span>成本（保證金）</span><b class="gd" id="dwMar">—</b></div><div class="dwr"><span>止損金額</span><b id="dwLoss">—</b></div>` +
    `<div class="dwr two"><div><span>止損 / 保證金</span><b id="dwPct">—</b></div><div><span>距離強平緩衝</span><b id="dwBuf">—</b></div></div></div>` +
    `<div class="dws"><div><small>建議倉位價值</small><b id="dwVal">—</b></div><div><small>止損距離</small><b id="dwDist">—</b></div><div><small>實際槓桿</small><b id="dwLv2">—</b></div></div>` +
    `<p class="dwnote" id="dwNote">—</p></div>` +
    (o.sym ? `<a class="dwgo" href="${tradeUrl(o.sym)}" target="_blank" rel="noopener">前往下單 ↗</a>` : '');
  $('#dw').hidden = false;
  for (const id of ['dwBal', 'dwRisk', 'dwEn', 'dwSl']) $('#' + id).addEventListener('input', calcUpd);
  $('#dwRange').addEventListener('input', e => { CALC.lev = +e.target.value; calcUpd(); });
  calcUpd();
}
function calcUpd() {
  const v = id => +String($('#' + id).value).replace(/,/g, '') || 0, bal = v('dwBal'), risk = v('dwRisk'), en = v('dwEn'), sl = v('dwSl');
  LS.set('hh_calc', { ...LS.get('hh_calc', {}), bal, risk });
  const dist = en > 0 && sl > 0 && en !== sl ? Math.abs(en - sl) / en : 0, loss = bal * risk / 100, val = dist ? loss / dist : 0;
  const sug = dist ? Math.max(1, Math.min(100, Math.floor(.5 / dist))) : 0, lev = Math.max(1, Math.min(100, CALC.lev ?? (sug || 10))), pct = dist * lev * 100;
  const buf = !dist ? ['—', ''] : pct <= 50 ? ['更安全', 'up'] : pct <= 75 ? ['尚可', 'gd'] : pct < 100 ? ['偏危險', 'wn'] : ['止損前會先強平', 'dn'];
  const U = x => x ? `${Math.round(x).toLocaleString('en-US')} <small>USDT</small>` : '—';
  $('#dwSug').textContent = sug ? sug + 'x' : '—'; $('#dwLev').textContent = lev + 'x'; $('#dwRange').value = lev;
  $('#dwRange').style.setProperty('--p', ((lev - 1) / 99 * 100).toFixed(1) + '%');
  $('#dwMar').innerHTML = val ? `${(val / lev).toLocaleString('en-US', { maximumFractionDigits: 1 })} <small>USDT</small>` : '—';
  $('#dwLoss').innerHTML = loss ? `${(+loss.toFixed(2)).toLocaleString('en-US')} <small>USDT</small>` : '—';
  $('#dwPct').textContent = dist ? pct.toFixed(1) + '%' : '—'; $('#dwPct').className = buf[1];
  $('#dwBuf').textContent = buf[0]; $('#dwBuf').className = buf[1];
  $('#dwVal').innerHTML = U(val); $('#dwDist').textContent = dist ? (dist * 100).toFixed(2) + '%' : '—'; $('#dwLv2').textContent = lev + 'x';
  $('#dwNote').textContent = dist ? `${en > sl ? '做多' : '做空'} · 風險金額佔保證金 ${pct.toFixed(1)}%` : '輸入進場價格和止損價格';
  document.querySelectorAll('#dwp .dwq button[data-act=dwlev]').forEach(b => b.classList.toggle('on', +b.dataset.v === lev));
}
function closeCalc() { $('#dw').hidden = true; }
// 進行中的單：狀態跟著即時價格跳（碰到停損／止盈先標出來）
function sgTickUI() {
  if (S.view !== 'dash' || S.tab !== 'trend') return;
  document.querySelectorAll('#t-trend [data-tsst]').forEach(e => { const t = SG.byId.get(e.dataset.tsst); if (!t || !t.open) return; const [x, c] = tsStatus(t); e.textContent = x; e.className = c; });
}

// ---------- 行情圖總覽（照數據獵手的 /chart 頁）----------
// 市值：CoinGecko（免金鑰，有附來源）；恐懼貪婪：Alternative.me；其他全部用交易所的即時資料自己算
const MX = {
  tf: LS.get('hh_mxtf', '24h'), sk: 'mc', sd: -1, q: '', pg: 0,
  cg: LS.get('hh_cg', null), mc: null, mcAt: 0, cgBusy: false, cgErr: '',
  fng: LS.get('hh_fng365', null), btc: null,
  k5s: {}, fillBusy: false, snap: [], cool: {}, ver: 1, feedVer: 0,
  mev: LS.get(KEY('hh_mev'), []),
  lq: LS.get(KEY('hh_liq24'), { h: {}, on: {} }), lqDirty: false, lqSaved: 0,
  hf: { r: 30, i: null, btc: false },
};
for (const e of MX.mev) { const k = e.s + e.type; if (!MX.cool[k]) MX.cool[k] = { t: e.t, m: e.mag || 0 }; }
const MXU = { mup: '#86dcae', mdn: '#f0919d' };
const wsUp = () => DEMO || Date.now() - (MS.lastMsg || 0) < 30e3;
// 1000PEPE → PEPE（價格要除以 1000 才對得上）
const baseOf = s => { const b = nm(s), m = b.match(/^(1000000|1000|1M)([A-Z].*)$/); return m ? [m[2], m[1] === '1000' ? 1e3 : 1e6] : [b, 1]; };
const isCoin = s => (S.info[s]?.ut || 'COIN') === 'COIN';
const pcs = x => x == null || !isFinite(x) ? '—' : x === 0 ? '0%' : (x > 0 ? '+' : '') + (+x.toFixed(2)) + '%';
const ppS = x => x == null || !isFinite(x) ? '' : (x > 0 ? '+' : '') + (+x.toFixed(2)) + ' pp';
const shS = x => x == null ? '—' : (+x.toFixed(1)) + '%';
const fB = (v, cur = '$') => { if (v == null || !isFinite(v)) return '—'; const a = Math.abs(v), [d, u] = a >= 1e12 ? [1e12, 'T'] : a >= 1e9 ? [1e9, 'B'] : a >= 1e6 ? [1e6, 'M'] : a >= 1e3 ? [1e3, 'K'] : [1, '']; return cur + (+(v / d).toFixed(2)) + u; };
const wan = v => v >= 1e8 ? (+(v / 1e8).toFixed(2)) + ' 億' : (v >= 1e6 ? Math.round(v / 1e4) : +(v / 1e4).toFixed(1)) + ' 萬';
const mxN = (p, s) => {
  if (p == null || !isFinite(p)) return '—';
  const a = Math.abs(p), d = Math.min(8, S.info[s]?.p ?? (a >= 1000 ? 1 : a >= 1 ? 4 : 6));
  return (+p.toFixed(d)).toLocaleString('en-US', { maximumFractionDigits: d });
};
const tpe = t => { try { const f = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(t)).map(x => [x.type, x.value])); return `${f.month}/${f.day} ${f.hour}:${f.minute}`; } catch { return mdhm(t); } };
const ymd = ts => new Date(ts * 1000).toISOString().slice(0, 10).replace(/-/g, '/');

// ---- 市值（CoinGecko）----
const CGB = () => PX === '' ? '/cg/' : 'https://api.coingecko.com/api/v3/';
async function cgGet(path) {
  if (DEMO) return Mock.cg(path);
  if (PX !== '') {        // 直接連：免金鑰每分鐘只給 5 次左右，自己排隊
    const w = (MX.cgLast || 0) + 13e3 - Date.now(); if (w > 0) await new Promise(r => setTimeout(r, w));
    MX.cgLast = Date.now();
  }
  const r = await fetch(CGB() + path);
  if (!r.ok) throw new Error(r.status === 429 ? 'CoinGecko 請求太頻繁（429）' : 'CoinGecko ' + r.status);
  return r.json();
}
async function cgLoad(force) {
  if (MX.cgBusy || (!force && MX.cg && Date.now() - MX.cg.at < 15 * 60e3)) return;
  MX.cgBusy = true; MX.cgErr = '';
  const old = MX.cg, coins = [], row = c => [String(c.symbol || '').toUpperCase(), +c.current_price || 0, +c.market_cap || 0, c.market_cap_change_24h == null ? null : +c.market_cap_change_24h];
  let glob = old?.glob || null, stable = old?.stable || null, done = 0;
  const pub = () => { MX.cg = { at: Date.now(), coins: coins.length >= (old?.coins.length || 0) * .9 ? [...coins] : old.coins, glob, stable }; mcIndex(); renderMkt(); };
  try {
    for (let p = 1; p <= 4; p++) {
      const L = await cgGet(`coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=${p}`);
      for (const c of L) if (c.market_cap > 0) coins.push(row(c));
      done = p;
      if (p === 1) {
        try { const g = (await cgGet('global')).data, n = +g.total_market_cap.usd, ch = +g.market_cap_change_percentage_24h_usd; glob = { now: n, ago: n / (1 + ch / 100) }; } catch (e) { console.warn(e); }
        try { const L2 = await cgGet('coins/markets?vs_currency=usd&category=stablecoins&order=market_cap_desc&per_page=100&page=1'); stable = { now: sum(L2.map(c => +c.market_cap || 0)), ago: sum(L2.map(c => (+c.market_cap || 0) - (+c.market_cap_change_24h || 0))) }; } catch (e) { console.warn(e); }
        pub();
      }
      if (L.length < 250) break;
    }
    pub(); LS.set('hh_cg', MX.cg);
  } catch (e) {
    MX.cgErr = e.message;
    if (done) { pub(); MX.cg.at = Date.now() - 12 * 60e3; LS.set('hh_cg', MX.cg); }   // 拿到一部分：先用，3 分鐘後補
  } finally { MX.cgBusy = false; renderMkt(); }
}
// 交易所合約 → CoinGecko 幣（同代號好幾個的話，挑價格對得上的、市值最大的）
function mcIndex() {
  const by = {};
  for (const c of MX.cg?.coins || []) (by[c[0]] || (by[c[0]] = [])).push(c);
  MX.mc = {};
  const best = {};   // 同一個幣有兩種合約（例如 PEPE 跟 1000PEPE）的話，市值只算在成交額大的那個
  for (const s of S.okSet || []) {
    if (!isCoin(s)) continue;
    const [b, mult] = baseOf(s), L = by[b]; if (!L) continue;
    const px = (S.live[s] || S.tick[s]?.last || 0) / mult;
    const c = px ? L.find(c => c[1] > 0 && Math.abs(px / c[1] - 1) < .3) : L[0];
    const q = S.tick[s]?.qv || 0;
    if (c && (!best[b] || q > best[b][1])) best[b] = [s, q, c];
  }
  for (const [s, , c] of Object.values(best)) MX.mc[s] = { mc: c[2], mc0: c[3] == null ? null : c[2] - c[3] };
  MX.mcAt = Date.now();
}

// ---- 恐懼貪婪一年份 + BTC 日線 ----
async function fngHist(force) {
  if (!force && MX.fng && Date.now() - MX.fng.at < 3600e3) return;
  try {
    const j = DEMO ? Mock.fng365() : await (await fngGet(365)).json();
    MX.fng = { at: Date.now(), d: j.data.map(x => [+x.timestamp, +x.value, x.value_classification || '']).filter(x => x[0] && isFinite(x[1])).sort((a, b) => a[0] - b[0]) };
    LS.set('hh_fng365', MX.fng); MX.fngErr = '';
  } catch (e) { MX.fngErr = e.message; }
}
async function btcDaily() {
  if (MX.btc && Date.now() - MX.btc.at < 3600e3) return MX.btc;
  const k = await A.k('BTCUSDT', '1d', 366);
  MX.btc = { at: Date.now(), m: Object.fromEntries(k.map(r => [new Date(+r[0]).toISOString().slice(0, 10), +r[4]])) };
  return MX.btc;
}
const FZN = { 'Extreme Fear': '極度恐懼', Fear: '恐懼', Neutral: '中性', Greed: '貪婪', 'Extreme Greed': '極度貪婪' };
const FZ = [['極度恐懼', '#d9798c', 0, 25], ['恐懼', '#c48a62', 25, 47], ['中性', '#9b968a', 47, 55], ['貪婪', '#76b597', 55, 76], ['極度貪婪', '#3f9a6a', 76, 101]];
const fzOf = (v, c) => FZ.find(z => z[0] === FZN[c]) || FZ.find(z => v >= z[2] && v < z[3]) || FZ[2];

// ---- 1 小時漲跌：名單裡的用 5 分 K，其他的在背景補（開著這頁才補）----
function ch1(s) {
  const p = S.live[s]; if (!p) return null;
  const m = S.m[s]; if (m) return m.w['1h'].p;
  const k = MX.k5s[s]; if (!k || Date.now() - k.at > 15 * 60e3) return null;
  const tgt = Date.now() - 3600e3; let ref = null;
  for (const [t, c] of k.c) if (t <= tgt) ref = c;
  return ref ? pct(ref, p) : null;
}
async function mxFill() {
  if (MX.fillBusy || DEMO || !S.okSet) return;
  const now = Date.now(), need = [...S.okSet].filter(s => isCoin(s) && !S.m[s] && S.live[s] && (!MX.k5s[s] || now - MX.k5s[s].at > 5 * 60e3));
  if (!need.length) return;
  MX.fillBusy = true;
  try { await pool(need, OKX ? 4 : 5, async s => { const k = await A.k(s, '5m', 14); MX.k5s[s] = { at: Date.now(), c: k.map(r => [+r[6], +r[4]]) }; }); }
  finally { MX.fillBusy = false; }
}

// ---- 行情異動：60 秒急漲急跌、OI 1 小時大變化、BTC/ETH 大行情 ----
function mxEv(s, type, txt, mag, cool, kind) {
  const k = s + type, c = MX.cool[k], now = Date.now();
  if (c && now - c.t < cool && Math.abs(mag) < Math.abs(c.m) + (type === 'oi' ? 5 : 3)) return;
  MX.cool[k] = { t: now, m: mag };
  MX.mev.unshift({ t: now, s, type, txt, mag, kind });
  MX.mev = MX.mev.filter(e => e.t >= now - 864e5).slice(0, 200);
  LS.set(KEY('hh_mev'), MX.mev); MX.ver++;
}
function mxWatch() {
  if (!S.okSet) return;
  const now = Date.now(), snap = {};
  for (const s of S.okSet) if (S.live[s] && isCoin(s)) snap[s] = S.live[s];
  MX.snap.push([now, snap]);
  while (MX.snap.length && now - MX.snap[0][0] > 75e3) MX.snap.shift();
  const old = MX.snap.find(x => now - x[0] <= 63e3 && now - x[0] >= 55e3);
  if (old && wsUp()) for (const s in snap) {
    const o = old[1][s]; if (!o) continue;
    const d = pct(o, snap[s]);
    if (Math.abs(d) >= 3 && (S.tick[s]?.qv || 0) >= 1e6)
      mxEv(s, 'px', `${A.name}合約監測：${s} (${baseOf(s)[0]}) 在過去 60 秒內${d > 0 ? '上漲' : '下跌'} ${Math.abs(d).toFixed(1)}%。`, d, 10 * 60e3);
  }
  for (const m of Object.values(S.m)) {
    const o = m.w['1h'].oi, p = m.w['1h'].p;
    if (Math.abs(o) < 10 || m.oiu < 1e6) continue;
    const kind = o > 0 ? (p >= 0 ? '多頭進場' : '空頭進場') : (p >= 0 ? '空頭回補' : '多頭平倉');
    const mc = MX.mc?.[m.sym]?.mc, px = S.live[m.sym] || m.price, c24 = S.o24[m.sym] ? pct(S.o24[m.sym], px) : 0;
    mxEv(m.sym, 'oi', `[${m.sym}] ${kind}：${A.name}未平倉合約量 ${sg(o, 1)}%，過去 1 小時價格${p >= 0 ? '上漲' : '下跌'} ${Math.abs(p).toFixed(1)}%，未平倉合約量 ${wan(m.oiu)}美元${mc ? `，OI/市值 ${(m.oiu / mc * 100).toFixed(1)}%` : ''}，24 小時 ${sg(c24, 1)}%`, o, 30 * 60e3, kind);
  }
  for (const [s, th] of [['BTCUSDT', 1], ['ETHUSDT', 1.5]]) {
    const m = S.m[s]; if (!m) continue;
    const p = m.w['15m'].p;
    if (Math.abs(p) >= th) mxEv(s, 'big', `${nm(s)} 15 分鐘內${p > 0 ? '上漲' : '下跌'} ${Math.abs(p).toFixed(2)}%，現報 ${mxN(S.live[s] || m.price, s)} USDT。`, p, 30 * 60e3);
  }
  if (wsUp()) { const b = Math.floor(now / 3e5) * 3e5; if (!MX.lq.on[b]) { MX.lq.on[b] = 1; MX.lqDirty = true; } }
  if (MX.lqDirty && now - MX.lqSaved > 20e3) lqSave();
  if (S.view === 'mkt') mxFill();
}

// ---- 強平：交易所推播自己累計（每 5 分鐘一格，留 24 小時，存在這台電腦）----
function liqAdd(s, t, long, usd) {
  if (!(usd > 0) || !s) return;
  const b = Math.floor(t / 3e5) * 3e5, H = MX.lq.h[s] || (MX.lq.h[s] = {}), x = H[b] || (H[b] = [0, 0]);
  x[long ? 0 : 1] += usd; MX.lqDirty = true;
}
function lqSave() {
  const cut = Date.now() - 864e5;
  for (const s of Object.keys(MX.lq.h)) { const H = MX.lq.h[s]; for (const b of Object.keys(H)) if (+b < cut) delete H[b]; if (!Object.keys(H).length) delete MX.lq.h[s]; }
  for (const b of Object.keys(MX.lq.on)) if (+b < cut) delete MX.lq.on[b];
  LS.set(KEY('hh_liq24'), MX.lq); MX.lqDirty = false; MX.lqSaved = Date.now();
}

// ---- 畫面 ----
function mxRows() {
  if (MX.cg && MX.mcAt < MX.cg.at) mcIndex();
  const R = [];
  for (const s of S.okSet || []) {
    if (!isCoin(s)) continue;
    const p = S.live[s] || S.tick[s]?.last, o = S.o24[s]; if (!p) continue;
    const mc = MX.mc?.[s];
    const g = XG.at ? xgOf(s) : null;
    R.push({ s, n: nm(s), b: baseOf(s)[0], p, c24: o ? pct(o, p) : S.tick[s]?.chg24 ?? null, c1: ch1(s), mc: mc?.mc ?? null, mc0: mc?.mc0 ?? null, qv: g?.qv || S.tick[s]?.qv || 0 });
  }
  return R;
}
const ICO = { BTC: ['#e8901a', '#fff', 'B'], ETH: ['#5865c7', '#fff', 'Ξ'], SOL: ['#2d6a55', '#eafff6', 'S'], USDT: ['#26a17b', '#fff', 'T'] };
const mxIco = b => { const c = ICO[b]; return `<i class="mxi"${c ? ` style="background:${c[0]};color:${c[1]}"` : ''}>${esc(c ? c[2] : (b[0] || '?'))}</i>`; };
const mxCol = (c, tf) => {
  if (c == null) return '#2a2824';
  if (c === 0) return '#433f36';
  const t = Math.min(1, Math.pow(Math.abs(c) / (tf === '1h' ? 4 : 12), .8)), mix = (a, b) => Math.round(a + (b - a) * t);
  return c > 0 ? `rgb(${mix(33, 40)},${mix(74, 150)},${mix(55, 96)})` : `rgb(${mix(74, 160)},${mix(32, 44)},${mix(40, 64)})`;
};

function mxBuild() {
  const v = $('#v-mkt');
  if (v.dataset.b) return;
  v.dataset.b = 1;
  v.insertAdjacentHTML('beforeend', `
<div class="mxtop"><h1 class="mxt">行情圖</h1><button class="mxbtc" data-act="chart" data-s="BTCUSDT">開啟 BTC 行情圖 <span aria-hidden="true">↗</span></button></div>
<div class="mxbar"><div class="mxtf" id="mxTf"></div><div class="mxq"><span id="mxAt"></span><button data-act="mxre"><span aria-hidden="true">↻</span> 重新整理</button></div></div>
<div class="mxs" id="mxStats"></div>
<div class="mxg1"><div class="mxc" id="mxHeat"></div><div class="mxc" id="mxRank"></div><div class="mxc"><div class="mxch"><div><h3>行情異動</h3><small>價格異動 · 加密重大行情 · OI 異動</small></div></div><div class="mxfeed" id="mxFeed"></div></div></div>
<div class="mxg2"><div class="mxc"><div class="mxch"><div><h3>幣種行情</h3><small id="mxTn"></small></div><label class="mxsr"><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8.5" cy="8.5" r="6"/><path d="m13 13 5 5"/></svg><input id="mxQ" placeholder="搜尋幣種" autocomplete="off" aria-label="搜尋幣種"></label></div><div class="mxtw" id="mxTbl"></div></div><div class="mxc" id="mxLiq"></div></div>`);
}

function renderMkt() {
  if (S.view !== 'mkt') return;
  mxBuild();
  const R = mxRows(), tf = MX.tf, key = tf === '1h' ? 'c1' : 'c24', TL = tf === '1h' ? '1H' : '24H';
  $('#mxTf').innerHTML = ['1h', '24h'].map(k => `<button data-act="mxtf" data-k="${k}" class="${tf === k ? 'on' : ''}">${k.toUpperCase()}</button>`).join('');
  $('#mxAt').textContent = `${A.name} 報價時間 ${tpe(MS.lastMsg || S.lastScan || Date.now())}（台北）`;
  renderMxStats(R, key, TL);
  renderMxHeat(R, key, TL);
  renderMxRank(R, key, TL);
  renderMxFeed();
  renderMxTbl(R);
  renderMxLiq();
}

function renderMxStats(R, key, TL) {
  const W = R.filter(r => r.mc), tot = sum(W.map(r => r.mc)), C = W.filter(r => r.mc0 > 0);
  const totC = sum(C.map(r => r.mc)), tot0 = sum(C.map(r => r.mc0)), chg = tot0 ? pct(tot0, totC) : null;
  const sh = b => { const r = W.find(x => x.b === b); return r ? [r.mc / tot * 100, r.mc0 && tot0 ? r.mc / totC * 100 - r.mc0 / tot0 * 100 : null] : [null, null]; };
  const [bS, bP] = sh('BTC'), [eS, eP] = sh('ETH'), g = MX.cg?.glob, st = MX.cg?.stable;
  const sS = g && st ? st.now / g.now * 100 : null, sP = g && st && g.ago ? sS - st.ago / g.ago * 100 : null;
  const pp = x => x == null ? '' : `<i class="${cls(x)}">${ppS(x)}</i>`;
  const cgNote = !MX.cg ? (MX.cgErr ? `市值抓不到：${esc(MX.cgErr)}，稍後自動重試` : '市值載入中（CoinGecko）…') : MX.cgErr ? `更新失敗，先用 ${hm(MX.cg.at)} 的市值` : '';
  const s1 = `<small class="mxl">收錄幣種市值</small><div class="mxbig">${W.length ? fB(tot) : '$—'}</div>
    <div class="mxsub">共 ${W.length || R.length} 個幣種 <small>· 市值 <a href="https://www.coingecko.com" target="_blank" rel="noopener">CoinGecko</a></small></div>
    <div class="mxsub">24H 市值變化 ${chg == null ? '—' : `<b class="${cls(chg)}">${pcs(chg)}</b>`} <small>可比較 ${C.length} 幣種</small></div>
    ${cgNote ? `<div class="mxsub mxw">${cgNote}</div>` : ''}
    <div class="mxhr"></div>
    <div class="mxkv"><div><small>BTC 市值占比</small><p><b>${shS(bS)}</b>${pp(bP)}</p></div><div><small>ETH 市值占比</small><p><b>${shS(eS)}</b>${pp(eP)}</p></div></div>
    <div class="mxkv"><div><small>全市場穩定幣市值占比</small><p><b class="sm">${sS == null ? '—' : (+sS.toFixed(2)) + '%'}</b>${pp(sP)}</p></div></div>`;

  const F = MX.fng?.d, last = F && F[F.length - 1];
  let s2 = `<div class="mxfh"><small class="mxl">恐懼與貪婪指數</small></div><p class="mxsub">${MX.fngErr ? '恐懼貪婪指數抓不到：' + esc(MX.fngErr) : '載入中…'}</p>`;
  if (last) {
    const z = fzOf(last[1], last[2]), back = n => F[F.length - 1 - n];
    const cell = (l, x) => { if (!x) return `<div><small>${l}</small><p>—</p></div>`; const zz = fzOf(x[1], x[2]); return `<div><small>${l}</small><p><b style="color:${zz[1]}">${x[1]}</b> <i style="color:${zz[1]}">${zz[0]}</i></p></div>`; };
    const sp = F.slice(-30);
    s2 = `<div class="mxfh"><small class="mxl">恐懼與貪婪指數</small><button class="mxlk" data-act="mxfng">歷史 <span aria-hidden="true">↗</span></button></div>
      <div class="mxfg">${fngGauge(last[1])}<div><div class="mxbig" style="color:${z[1]}">${last[1]}</div><b style="color:${z[1]}">${z[0]}</b><small class="mxd">${ymd(last[0])} · 日值</small></div></div>
      <div class="mxf3">${cell('昨天', back(1))}${cell('7 天前', back(7))}${cell('30 天前', back(30))}</div>
      <div class="mxsp" aria-hidden="true">${sp.map(x => `<i style="height:${Math.max(2, x[1] / 100 * 14)}px;background:${fzOf(x[1], x[2])[1]}"></i>`).join('')}</div>`;
  }

  const V = R.filter(r => r[key] != null), up = V.filter(r => r[key] > 0).length, dn = V.filter(r => r[key] < 0).length, n = R.length || 1;
  const fill = key === 'c1' && V.length < R.length * .95 ? `<div class="mxsub mxw">1H 資料補齊中 ${V.length}/${R.length}…</div>` : '';
  const s3 = `<small class="mxl">${TL} 漲跌</small><div class="mxbig mxud">${up} <span aria-hidden="true">↑</span> / ${dn} <span aria-hidden="true">↓</span></div>
    <div class="mxubar"><i style="width:${up / n * 100}%;background:${MXU.mup}"></i><i style="width:${dn / n * 100}%;background:${MXU.mdn}"></i></div>
    <div class="mxsub">共 ${R.length} 個幣種</div>${fill}<div class="mxhr"></div>
    <div class="mxkv"><div><small>上漲比例</small><p><b class="up big">${shS(up / n * 100)}</b></p></div><div><small>下跌比例</small><p><b class="dn big">${shS(dn / n * 100)}</b></p></div></div>`;
  $('#mxStats').innerHTML = `<div>${s1}</div><div>${s2}</div><div>${s3}</div>`;
}
function fngGauge(v) {
  const cx = 60, cy = 58, r = 46, P = a => [cx + r * Math.cos(a * Math.PI / 180), cy - r * Math.sin(a * Math.PI / 180)];
  const seg = FZ.map(z => {
    const a0 = 180 - z[2] * 1.8 - (z[2] ? 1.6 : 0), a1 = 180 - Math.min(100, z[3]) * 1.8 + (z[3] < 101 ? 1.6 : 0), [x0, y0] = P(a0), [x1, y1] = P(a1), on = v >= z[2] && v < z[3];
    return `<path d="M${x0.toFixed(1)} ${y0.toFixed(1)}A${r} ${r} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)}" stroke="${z[1]}" stroke-opacity="${on ? 1 : .3}" stroke-width="9" fill="none"/>`;
  }).join('');
  const a = (180 - v * 1.8) * Math.PI / 180, nx = cx + 34 * Math.cos(a), ny = cy - 34 * Math.sin(a);
  return `<svg class="mxga" viewBox="0 0 120 66" role="img" aria-label="恐懼貪婪 ${v}">${seg}<line x1="${cx}" y1="${cy}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" stroke="#f1ede6" stroke-width="2.4" stroke-linecap="round"/><circle cx="${cx}" cy="${cy}" r="4" fill="#f1ede6"/></svg>`;
}

function renderMxHeat(R, key, TL) {
  const el = $('#mxHeat'), hasMc = R.some(r => r.mc);
  const top = [...R].filter(r => hasMc ? r.mc : r.qv).sort((a, b) => hasMc ? b.mc - a.mc : b.qv - a.qv).slice(0, 12);
  if (!el.dataset.b) { el.dataset.b = 1; el.innerHTML = `<div class="mxch"><div><h3>市值熱圖</h3><small id="mxHs"></small></div></div><div class="mxhm" id="mxHm"></div><div class="mxleg"><span>下跌</span><i class="lr"></i><span>持平</span><i class="lg"></i><span>上漲</span></div>`; }
  $('#mxHs').textContent = hasMc ? `市值前 12 · 面積為市值，顏色為 ${TL} 漲跌幅` : `成交額前 12（市值還沒載入）· 顏色為 ${TL} 漲跌幅`;
  const box = $('#mxHm'), W = box.clientWidth || 600, H = box.clientHeight || 360;
  if (!top.length) { box.innerHTML = '<p class="mxe">載入中…</p>'; return; }
  const cells = squarify(top.map(r => ({ r, v: hasMc ? r.mc : r.qv })), 0, 0, W, H);
  box.innerHTML = cells.map(c => {
    const r = c.r, ch = r[key], wid = [...r.n].length * .62, fs = Math.max(10, Math.min(56, Math.sqrt(c.w * c.h) / 5.2, (c.w - 18) / Math.max(1.2, wid)));
    const showN = c.w >= 26 && c.h >= 16 && fs * wid <= c.w - 4, showP = c.h > fs * 2.3 && c.w > 54, showPx = showP && c.h > fs * 2.3 + 46 && c.w > 150, left = c.w >= 150 && c.h >= 110;
    return `<button class="mxtile${left ? ' l' : ''}" data-act="chart" data-s="${r.s}" style="left:${c.x}px;top:${c.y}px;width:${c.w}px;height:${c.h}px;background:${mxCol(ch, MX.tf)}" title="${esc(r.n)} ${pcs(ch)}" aria-label="${esc(r.n)} ${pcs(ch)}">
      ${showN ? `<b style="font-size:${fs.toFixed(0)}px">${esc(r.n)}</b>` : ''}${showP ? `<span style="font-size:${Math.max(11, fs * .55).toFixed(0)}px">${pcs(ch)}</span>` : ''}${showPx ? `<small>${mxN(r.p, r.s)} USDT</small>` : ''}</button>`;
  }).join('');
}

function renderMxRank(R, key, TL) {
  const V = R.filter(r => r[key] != null).sort((a, b) => b[key] - a[key]), g = V.slice(0, 6), l = V.slice(-6).reverse();
  const col = (h, L) => `<div><div class="mxrh">${h}</div>${L.map(r => `<button class="mxrr" data-act="chart" data-s="${r.s}"><b>${esc(r.n)}</b><span class="${cls(r[key])}">${pcs(r[key])}</span></button>`).join('') || '<p class="mxe">—</p>'}</div>`;
  $('#mxRank').innerHTML = `<div class="mxch"><div><h3>漲跌排行</h3><small>依 ${TL} 漲跌幅排序</small></div></div><div class="mxrk">${col('漲幅榜', g)}${col('跌幅榜', l)}</div>`;
}

const EVK = { k5: '價格異動', p15: '價格異動', fast: '價格異動', oi: 'OI 異動', vol: '量能異動' };
function renderMxFeed() {
  let sig = 0; for (const E of Object.values(S.ev)) sig += E.length + (E[0] ? E[0].t % 99991 : 0);
  const v = MX.ver + ':' + sig;
  if (MX.feedVer === v && $('#mxFeed').childElementCount) return;
  MX.feedVer = v;
  const cut = Date.now() - 864e5, L = MX.mev.map(e => ({ ...e, lab: e.type === 'px' ? '價格異動' : e.type === 'oi' ? 'OI 異動' : '重大行情' }));
  for (const [s, E] of Object.entries(S.ev)) for (const e of E) if (e.t >= cut && EVK[e.type])
    L.push({ t: e.t, s, type: 'a', lab: EVK[e.type], mag: e.dir === 'up' ? 1 : -1, txt: `${A.name}合約監測：${s} (${baseOf(s)[0]}) ${e.why}${e.price ? `，當時 ${mxN(e.price, s)}` : ''}。` });
  L.sort((a, b) => b.t - a.t);
  $('#mxFeed').innerHTML = L.slice(0, 80).map(e => {
    const dot = e.type === 'oi' ? (e.mag > 0 ? `<i class="mxdot ${/空頭/.test(e.kind) ? 'r' : 'g'}" aria-hidden="true"></i>` : `<i class="mxtri ${/多頭/.test(e.kind) ? 'r' : 'g'}" aria-hidden="true">${/多頭/.test(e.kind) ? '▼' : '▲'}</i>`) : '';
    return `<button class="mxev" data-act="chart" data-s="${e.s}"><time>${hms(e.t)}</time><div><p class="mxek">${e.lab}${e.type === 'oi' ? ` <b>${esc(baseOf(e.s)[0])}</b>` : ''}</p><p>${dot}${esc(e.txt)}</p></div></button>`;
  }).join('') || `<p class="mxe">還沒有異動。開著網頁時會即時記下：60 秒內漲跌超過 3%、OI 1 小時變化超過 10%、BTC／ETH 15 分鐘大行情（保留 24 小時）。</p>`;
}

const MXC = [['n', '幣種'], ['p', '價格'], ['c24', '24H'], ['c1', '1H'], ['mc', '市值'], ['qv', '24H 成交額']];
function renderMxTbl(R) {
  R = R || mxRows();
  const q = MX.q.trim().toUpperCase(), k = MX.sk, d = MX.sd;
  let L = q ? R.filter(r => r.n.includes(q) || r.b.includes(q)) : R;
  L = [...L].sort((a, b) => (a[k] == null) - (b[k] == null) || (k === 'n' ? a.n.localeCompare(b.n) * d : (a[k] - b[k]) * d));
  const per = 12, pages = Math.max(1, Math.ceil(L.length / per)); MX.pg = Math.min(MX.pg, pages - 1);
  const P = L.slice(MX.pg * per, MX.pg * per + per);
  $('#mxTn').textContent = `${A.name} USDT 永續${XG.at ? ' · 24H 成交額為幣安＋OKX＋Bybit 加總' : OKX ? ' · 24H 成交額為估算' : ''}`;
  $('#mxTbl').innerHTML = `<table class="mxt2"><thead><tr>${MXC.map(([c, l]) => `<th><button data-act="mxsort" data-k="${c}" class="${k === c ? 'on' : ''}">${l}${k === c ? ` <span aria-hidden="true">${d < 0 ? '↓' : '↑'}</span>` : ''}</button></th>`).join('')}</tr></thead><tbody>${P.map(r =>
    `<tr data-act="chart" data-s="${r.s}"><td><span class="mxcn">${mxIco(r.b)}<b>${esc(r.n)}</b></span></td><td>${mxN(r.p, r.s)}</td><td class="${cls(r.c24)}">${pcs(r.c24)}</td><td class="${cls(r.c1)}">${pcs(r.c1)}</td><td>${fB(r.mc)}</td><td>${r.qv ? fB(r.qv, '') + ' USDT' : '—'}</td></tr>`).join('') || `<tr><td colspan="6" class="mxe">${q ? '找不到 ' + esc(q) : '載入中…'}</td></tr>`}</tbody></table>
    <div class="mxpg"><small>${L.length ? `${MX.pg * per + 1}–${MX.pg * per + P.length}` : 0} / 共 ${L.length} 個幣種</small><span><button data-act="mxpg" data-k="-1" ${MX.pg ? '' : 'disabled'}>上一頁</button><button data-act="mxpg" data-k="1" ${MX.pg < pages - 1 ? '' : 'disabled'}>下一頁</button></span></div>`;
}

function renderMxLiq() {
  const cut = Date.now() - 864e5, T = [];
  for (const [s, H] of Object.entries(MX.lq.h)) { let l = 0, sh = 0; for (const [b, x] of Object.entries(H)) if (+b >= cut) { l += x[0]; sh += x[1]; } if (l + sh) T.push({ s, l, sh, t: l + sh }); }
  T.sort((a, b) => b.t - a.t);
  const cov = Object.keys(MX.lq.on).filter(b => +b >= cut).length * 5 / 60, n = T.length;
  $('#mxLiq').innerHTML = `<div class="mxch"><div><h3>24H 清算排行</h3><small>幣安＋OKX＋Bybit 強平推播 · ${n} 個幣種 · ${tpe(Date.now())}</small></div></div>
    <table class="mxt2 mxlq"><thead><tr><th>幣種</th><th>多單清算</th><th>空單清算</th><th>合計</th></tr></thead><tbody>${T.slice(0, 5).map(r =>
      `<tr${S.okSet?.has(r.s) ? ` data-act="chart" data-s="${r.s}"` : ''}><td><span class="mxcn">${mxIco(baseOf(r.s)[0])}<b>${esc(nm(r.s))}</b></span></td><td>${fB(r.l)}</td><td>${fB(r.sh)}</td><td>${fB(r.t)}</td></tr>`).join('') || '<tr><td colspan="4" class="mxe">還沒收到強平單。</td></tr>'}</tbody></table>
    <p class="mxnote">本機自己累計：近 24 小時內這個網頁開著約 ${cov < 1 ? Math.round(cov * 60) + ' 分鐘' : cov.toFixed(1) + ' 小時'}。幣安每個幣每秒只推一筆強平（OKX、Bybit 比較完整），關掉網頁的時間也收不到，所以金額會比 CoinGlass 小，拿來看「哪個幣在爆」就好。</p>`;
}

// ---- 恐懼貪婪歷史視窗 ----
async function openFngHist() {
  openModal('<p class="mxe">載入中…</p>');
  $('#mbox').classList.add('fngm');
  await fngHist();
  MX.hf.i = null; renderFngHist();
  if (MX.hf.btc) btcDaily().then(() => { if (!$('#modal').hidden && $('#fhSvg')) renderFngHist(); }).catch(() => { });
}
function fhData() { const F = MX.fng?.d || []; return F.slice(-MX.hf.r); }
function renderFngHist() {
  const F = fhData(), n = F.length;
  if (!n) { $('#mbox').innerHTML = `<div class="mh"><h2 class="sec">恐懼與貪婪指數歷史</h2><button class="x" data-act="close" aria-label="關閉">×</button></div><p class="mxe">抓不到資料${MX.fngErr ? '：' + esc(MX.fngErr) : ''}</p>`; return; }
  const i = MX.hf.i ?? n - 1, Wd = 880, Ht = 300, L = 40, Rr = MX.hf.btc ? 58 : 12, T = 10, B = 8, pw = Wd - L - Rr, ph = Ht - T - B, bw = pw / n;
  const y = v => T + ph - v / 100 * ph;
  const grid = [0, 25, 50, 75, 100].map(v => `<line x1="${L}" x2="${Wd - Rr}" y1="${y(v)}" y2="${y(v)}" stroke="#2a2925"/><text x="${L - 10}" y="${y(v) + 4}" text-anchor="end">${v}</text>`).join('');
  const bars = F.map((x, k) => `<rect x="${(L + k * bw + bw * .14).toFixed(2)}" y="${y(x[1]).toFixed(1)}" width="${Math.max(.8, bw * .72).toFixed(2)}" height="${(x[1] / 100 * ph).toFixed(1)}" fill="${fzOf(x[1], x[2])[1]}"/>`).join('');
  let line = '';
  if (MX.hf.btc && MX.btc) {
    const P = F.map(x => MX.btc.m[new Date(x[0] * 1000).toISOString().slice(0, 10)] ?? null), V = P.filter(v => v != null);
    if (V.length > 1) {
      const lo = Math.min(...V), hi = Math.max(...V), yb = v => T + ph - (v - lo) / (hi - lo || 1) * ph * .92 - ph * .04;
      let d = '', pen = false; P.forEach((v, k) => { if (v == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${(L + k * bw + bw / 2).toFixed(1)} ${yb(v).toFixed(1)}`; pen = true; });
      line = `<path d="${d}" fill="none" stroke="#e7c873" stroke-width="1.6"/><text x="${Wd - Rr + 8}" y="${yb(hi) + 4}" class="r">${fB(hi, '')}</text><text x="${Wd - Rr + 8}" y="${yb(lo) + 4}" class="r">${fB(lo, '')}</text>`;
    }
  }
  const vs = F.map(x => x[1]), hiV = Math.max(...vs), loV = Math.min(...vs), hiX = F[vs.lastIndexOf(hiV)], loX = F[vs.lastIndexOf(loV)];
  const dist = FZ.map(z => [z, F.filter(x => fzOf(x[1], x[2]) === z).length / n * 100]);
  $('#mbox').innerHTML = `<div class="mh fhh"><h2 class="sec">恐懼與貪婪指數歷史</h2><button class="x" data-act="close" aria-label="關閉">×</button></div>
    <small class="mu">${n} 筆日值</small>
    <div class="fhbar"><b id="fhInfo"></b><label class="fhck"><input type="checkbox" id="fhBtc" ${MX.hf.btc ? 'checked' : ''}> 疊加 BTC 價格</label><div class="mxtf fhr">${[[30, '30 天'], [90, '90 天'], [365, '1 年']].map(([r, l]) => `<button data-act="mxfr" data-k="${r}" class="${MX.hf.r === r ? 'on' : ''}">${l}</button>`).join('')}</div></div>
    <svg id="fhSvg" class="fhsvg" viewBox="0 0 ${Wd} ${Ht}" preserveAspectRatio="none" role="img" aria-label="恐懼貪婪指數長條圖">${grid}${bars}<rect id="fhHi" fill="none" stroke="#fff" stroke-width="1.5"/>${line}</svg>
    <div class="fhd" style="padding-left:${L / Wd * 100}%;padding-right:${Rr / Wd * 100}%"><small>${ymd(F[0][0])}</small><small>${ymd(F[n - 1][0])}</small></div>
    <div style="padding-left:${(L - 8) / Wd * 100}%;padding-right:${Math.max(0, Rr - 8) / Wd * 100}%"><input type="range" id="fhR" class="fhrng" min="0" max="${n - 1}" value="${i}" aria-label="選擇日期"></div>
    <div class="fhlg"><span><i class="fhsw"></i>恐懼與貪婪指數</span>${line ? '<span><i class="fhln"></i>BTC 價格（右軸）</span>' : MX.hf.btc ? '<span class="mu">BTC 價格載入中…</span>' : ''}</div>
    <div class="fhst"><div><small>區間最高</small><b>${hiV} · ${ymd(hiX[0])}</b></div><div><small>區間最低</small><b>${loV} · ${ymd(loX[0])}</b></div><div><small>區間平均</small><b>${(+mean(vs).toFixed(1))}</b></div></div>
    <b class="fhdh">區間情緒分布</b>
    <div class="fhdb">${dist.map(([z, p]) => p ? `<i style="width:${p}%;background:${z[1]}"></i>` : '').join('')}</div>
    <div class="fhdl">${dist.map(([z, p]) => `<span><i style="background:${z[1]}"></i>${z[0]} ${p.toFixed(1)}%</span>`).join('')}</div>
    <small class="mu">指數 <a href="https://alternative.me/crypto/fear-and-greed-index/" target="_blank" rel="noopener">Alternative.me</a></small>`;
  fhPick(i);
}
function fhPick(i) {
  const F = fhData(), n = F.length; if (!n) return;
  i = Math.max(0, Math.min(n - 1, i)); MX.hf.i = i;
  const x = F[i], z = fzOf(x[1], x[2]), Wd = 880, L = 40, Rr = MX.hf.btc ? 58 : 12, T = 10, ph = 282, bw = (Wd - L - Rr) / n, hi = $('#fhHi'), r = $('#fhR');
  $('#fhInfo').textContent = `${ymd(x[0])} · ${x[1]} · ${z[0]}`;
  if (hi) { hi.setAttribute('x', (L + i * bw + bw * .14).toFixed(2)); hi.setAttribute('width', Math.max(1.5, bw * .72).toFixed(2)); hi.setAttribute('y', (T + ph - x[1] / 100 * ph).toFixed(1)); hi.setAttribute('height', (x[1] / 100 * ph).toFixed(1)); }
  if (r) { r.value = i; r.style.setProperty('--p', (n > 1 ? i / (n - 1) * 100 : 100) + '%'); }
}
document.addEventListener('mousemove', e => {
  const s = e.target.closest && e.target.closest('#fhSvg'); if (!s) return;
  const b = s.getBoundingClientRect(), n = fhData().length, L = 40, Rr = MX.hf.btc ? 58 : 12, x = (e.clientX - b.left) / b.width * 880;
  fhPick(Math.floor((x - L) / ((880 - L - Rr) / n)));
});
document.addEventListener('input', e => {
  if (e.target.id === 'fhR') fhPick(+e.target.value);
  if (e.target.id === 'mxQ') { MX.q = e.target.value; MX.pg = 0; renderMxTbl(); }
});
document.addEventListener('change', e => {
  if (e.target.id === 'fhBtc') { MX.hf.btc = e.target.checked; renderFngHist(); if (MX.hf.btc) btcDaily().then(() => { if (!$('#modal').hidden && $('#fhSvg')) renderFngHist(); }).catch(err => { MX.hf.btc = false; toastMsg('BTC 價格', '', '抓不到日線：' + err.message); }); }
});
function mxAct(act, k) {
  if (act === 'mxtf') { MX.tf = k; LS.set('hh_mxtf', k); renderMkt(); }
  else if (act === 'mxsort') { if (MX.sk === k) MX.sd = -MX.sd; else { MX.sk = k; MX.sd = k === 'n' ? 1 : -1; } MX.pg = 0; renderMxTbl(); }
  else if (act === 'mxpg') { MX.pg = Math.max(0, MX.pg + +k); renderMxTbl(); }
  else if (act === 'mxre') { cgLoad(true); fngHist(true).then(renderMkt); MX.k5s = {}; mxFill(); renderMkt(); }
  else if (act === 'mxfng') openFngHist();
  else if (act === 'mxfr') { MX.hf.r = +k; MX.hf.i = null; renderFngHist(); }
  else return false;
  return true;
}
addEventListener('pagehide', () => { if (MX.lqDirty) lqSave(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && MX.lqDirty) lqSave(); });
let mxRz; addEventListener('resize', () => { clearTimeout(mxRz); mxRz = setTimeout(() => { if (S.view === 'mkt') renderMkt(); }, 200); });

// ---------- 三家交易所合併（幣安＋OKX＋Bybit）----------
// 價格、K 線、評分還是用右上角選的那一家；持倉 OI、24H 成交額、強平三家加總，資金費率三家並列
const XGN = { B: '幣安', O: 'OKX', Y: 'Bybit' }, XGK = ['B', 'O', 'Y'];
const XG = {
  E: { B: { ok: 0, at: 0, err: '' }, O: { ok: 0, at: 0, err: '' }, Y: { ok: 0, at: 0, err: '' } },
  c: {}, at: 0, busy: false, hist: {}, bOi: {}, bOiAt: 0, fO: {}, frOAt: 0, ct: {}, ySyms: new Set(), ws: {}, pm: { n: -1, m: {} },
};
const PRIM = () => OKX ? 'O' : 'B';
// 各家合約名稱統一成幣名：1000PEPEUSDT、PEPEUSDT、SHIB1000USDT → PEPE、SHIB
const bkey = s => { const b = String(s).replace(/USDT$/, ''), m = b.match(/^(1000000|100000|10000|1000|100|1M)([A-Z].*)$/); return m ? m[2] : b.replace(/(?<=[A-Z])(1000|10000)$/, ''); };
function pmap() {   // 幣名 → 主要來源的合約
  const n = S.okSet ? S.okSet.size : 0;
  if (XG.pm.n !== n) {
    const m = {};
    for (const s of S.okSet || []) if (isCoin(s)) { const b = bkey(s); if (!m[b] || (S.tick[s]?.qv || 0) > (S.tick[m[b]]?.qv || 0)) m[b] = s; }
    XG.pm = { n, m };
  }
  return XG.pm.m;
}
// 三所合併：走同一套 xfetch（直連／本機轉接／Cloudflare 轉接）
async function xget(ex, path) {
  const r = await xfetch(ex, path);
  if (!r.ok) throw new Error(`${XGN[ex]} ${r.status}`);
  const j = await r.json();
  if (ex === 'O') { if (j.code !== '0') throw new Error('OKX ' + (j.msg || j.code)); return j.data; }
  if (ex === 'Y') { if (j.retCode !== 0) throw new Error('Bybit ' + (j.retMsg || j.retCode)); return j.result; }
  return j;
}
const xgOk = ex => Object.assign(XG.E[ex], { ok: 1, at: Date.now(), err: '' });
const xgFail = (ex, e) => { XG.E[ex].ok = 0; XG.E[ex].err = e.message || String(e); console.warn('[三所]', XGN[ex], e); };

async function xgB(put) {
  try {
    const [T, F] = await Promise.all([xget('B', '/fapi/v1/ticker/24hr'), xget('B', '/fapi/v1/premiumIndex')]);
    const px = {}, byB = {};
    for (const t of T) if (/USDT$/.test(t.symbol)) { px[t.symbol] = +t.lastPrice; byB[bkey(t.symbol)] = byB[bkey(t.symbol)] || t.symbol; put('B', t.symbol, { px: +t.lastPrice, qv: +t.quoteVolume }); }
    for (const f of F) if (px[f.symbol]) put('B', f.symbol, { fr: +f.lastFundingRate });
    if (Date.now() - XG.bOiAt > 5 * 60e3) {           // OI 幣安只能一檔一檔查：每 5 分鐘一輪，只查主要來源前 200 大
      XG.bOiAt = Date.now();
      const L = [...new Set(S.uni.map(s => byB[bkey(s)]).filter(Boolean))];
      await pool(L, 4, async s => { try { const r = await xget('B', '/fapi/v1/openInterest?symbol=' + s); XG.bOi[s] = +r.openInterest; } catch { } });
    }
    for (const s in XG.bOi) if (px[s]) put('B', s, { oi: XG.bOi[s] * px[s] });
    xgOk('B');
  } catch (e) { xgFail('B', e); }
}
async function xgO(put, onlyOi) {
  try {
    if (!onlyOi && !Object.keys(XG.ct).length) for (const x of await xget('O', '/api/v5/public/instruments?instType=SWAP')) XG.ct[x.instId] = +x.ctVal || 1;
    const [T, I] = await Promise.all([onlyOi ? [] : xget('O', '/api/v5/market/tickers?instType=SWAP'), xget('O', '/api/v5/public/open-interest?instType=SWAP')]);
    const last = {};
    for (const t of T) { const s = osym(t.instId); if (!s) continue; last[t.instId] = +t.last; put('O', s, { px: +t.last, qv: +t.volCcy24h * +t.last }); }
    for (const o of I) { const s = osym(o.instId); if (!s) continue; const p = last[o.instId] || S.live[s] || S.tick[s]?.last, usd = +o.oiUsd || (p ? +o.oiCcy * p : 0); if (usd) put('O', s, { oi: usd }); }
    if (!onlyOi) {
      if (Date.now() - XG.frOAt > 5 * 60e3) {
        XG.frOAt = Date.now();
        try { for (const f of await xget('O', '/api/v5/public/funding-rate?instId=ANY')) { const s = osym(f.instId); if (s) XG.fO[bkey(s)] = +f.fundingRate; } }
        catch {   // 不支援一次全拿：前 200 大一檔一檔查
          const want = new Set(S.uni.map(bkey)), ids = Object.keys(last).filter(id => want.has(bkey(osym(id))));
          await pool(ids, 3, async id => { try { const f = (await xget('O', '/api/v5/public/funding-rate?instId=' + id))[0]; if (f) XG.fO[bkey(osym(id))] = +f.fundingRate; } catch { } });
        }
      }
      for (const b in XG.fO) put('O', b + 'USDT', { fr: XG.fO[b] });
    }
    xgOk('O');
  } catch (e) { xgFail('O', e); }
}
async function xgY(put) {
  try {
    const r = await xget('Y', '/v5/market/tickers?category=linear');
    for (const t of r.list || []) {
      if (!/USDT$/.test(t.symbol)) continue;
      XG.ySyms.add(t.symbol);
      put('Y', t.symbol, { px: +t.lastPrice, qv: +t.turnover24h, oi: +t.openInterestValue || null, fr: t.fundingRate === '' || t.fundingRate == null ? null : +t.fundingRate });
    }
    xgOk('Y'); xgYSub();
  } catch (e) { xgFail('Y', e); }
}
const xHash = s => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };
const xRng = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
function xgDemo(put) {
  for (const s of S.okSet || []) {
    const t = S.tick[s], m = S.m[s]; if (!t) continue;
    const r = xRng(xHash(s + 'xg')), px = S.live[s] || t.last, oi = m ? m.oiu : t.qv * .3, f = S.fund[s] ?? 1e-4;
    put('B', s, { px, qv: t.qv, oi, fr: f });
    if (r() < .92) put('O', s, { px: px * (1 + (r() - .5) * 4e-4), qv: t.qv * (.4 + r() * .4), oi: oi * (.3 + r() * .5), fr: f + (r() - .5) * 2e-4 });
    if (r() < .95) put('Y', s, { px: px * (1 + (r() - .5) * 4e-4), qv: t.qv * (.3 + r() * .4), oi: oi * (.25 + r() * .45), fr: f + (r() - .5) * 2e-4 });
  }
  XGK.forEach(xgOk);
}
async function xgPoll() {
  if (XG.busy || !S.okSet || !S.uni.length) return;
  XG.busy = true;
  try {
    const P = PRIM(), C = {}, put = (ex, s, o) => { const b = bkey(s), x = C[b] || (C[b] = {}); x[ex] = Object.assign(x[ex] || {}, o); };
    if (DEMO) xgDemo(put);
    else {
      for (const s of S.okSet) {                          // 主要來源：用已經有的即時資料
        if (!isCoin(s)) continue;
        const t = S.tick[s]; if (!t) continue;
        put(P, s, { px: S.live[s] || t.last, qv: t.qv, fr: S.fund[s] ?? null, ...(S.m[s] ? { oi: S.m[s].oiu } : {}) });
      }
      await Promise.all([P !== 'B' ? xgB(put) : null, P !== 'O' ? xgO(put) : xgO(put, true), xgY(put)]);
      XGK.forEach(ex => { if (ex !== P && !XG.E[ex].ok && Date.now() - XG.E[ex].at < 10 * 60e3) for (const [b, x] of Object.entries(XG.c)) if (x[ex]) (C[b] || (C[b] = {}))[ex] = x[ex]; });   // 一家暫時失敗：10 分鐘內先用舊的
      XG.E[P] = { ok: 1, at: Date.now(), err: '' };
    }
    XG.c = C; XG.at = Date.now();
    if (S.view === 'dash') { renderOiRank(); if (S.tab === 'list') renderList(); }
    const now = XG.at, want = new Set(S.uni.map(bkey));   // 每 5 分鐘記一筆各家 OI，算 1 小時變化
    for (const b of want) {
      const x = C[b]; if (!x) continue;
      const H = XG.hist[b] || (XG.hist[b] = []), last = H[H.length - 1];
      if (last && now - last[0] < 4.5 * 60e3) continue;
      H.push([now, Object.fromEntries(XGK.filter(e => x[e]?.oi).map(e => [e, x[e].oi]))]);
      while (H.length > 15) H.shift();
    }
  } finally { XG.busy = false; }
}
// 某個幣的三家合計
function xgOf(sym) {
  const x = XG.c[bkey(sym)]; if (!x) return null;
  const ex = XGK.filter(e => x[e]), oiEx = ex.filter(e => x[e].oi), qvEx = ex.filter(e => x[e].qv);
  return { x, ex, oi: oiEx.length ? sum(oiEx.map(e => x[e].oi)) : null, oiN: oiEx.length, qv: qvEx.length ? sum(qvEx.map(e => x[e].qv)) : null, qvN: qvEx.length };
}
function xgOi1h(sym) {   // 三家 OI 1 小時變化（只比兩個時間點都有資料的交易所）
  const H = XG.hist[bkey(sym)]; if (!H || H.length < 2) return null;
  const cur = H[H.length - 1], old = [...H].reverse().find(h => cur[0] - h[0] >= 55 * 60e3); if (!old) return null;
  const ex = XGK.filter(e => cur[1][e] && old[1][e]); if (!ex.length) return null;
  return pct(sum(ex.map(e => old[1][e])), sum(ex.map(e => cur[1][e])));
}
const frS = f => f == null || !isFinite(f) ? '—' : (f * 100).toFixed(4) + '%';
function xgStat() {
  const ok = XGK.filter(e => XG.E[e].ok && Date.now() - XG.E[e].at < 5 * 60e3);
  return { n: ok.length, txt: XGK.map(e => `${XGN[e]}${ok.includes(e) ? '✓' : '✕'}${XG.E[e].err ? '（' + XG.E[e].err + '）' : ''}`).join('　') };
}

// 強平：主要來源的推播已經有了，另外兩家自己連
const XWS = {
  B: ['wss://fstream.binance.com/market/ws/!forceOrder@arr', 'wss://fstream.binance.com/ws/!forceOrder@arr'],
  O: ['wss://ws.okx.com:8443/ws/v5/public', 'wss://wsaws.okx.com:8443/ws/v5/public'],
  Y: ['wss://stream.bybit.com/v5/public/linear'],
};
function xgLiq(ex, exSym, t, long, usd) {
  if (!(usd > 0) || !isFinite(usd)) return;
  const b = bkey(exSym), s = pmap()[b] || (b + 'USDT'), now = Date.now();
  const L = D.liq[s] || (D.liq[s] = []);
  L.push({ t, long, usd, ex });
  while (L.length && L[0].t < now - 3600e3) L.shift();
  liqAdd(s, t, long, usd);
}
function xgWs(ex) {
  if (DEMO) return;
  const st = XG.ws[ex] || (XG.ws[ex] = { w: null, i: 0, last: 0, ping: null, subs: new Set(), got: false });
  if (st.w && st.w.readyState <= 1) return;
  let w;
  try { w = st.w = new WebSocket(XWS[ex][st.i % XWS[ex].length]); } catch { return setTimeout(() => xgWs(ex), 10e3); }
  st.subs = new Set(); st.got = false;
  w.onopen = () => {
    st.last = Date.now();
    if (ex === 'O') w.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'liquidation-orders', instType: 'SWAP' }] }));
    if (ex === 'Y') xgYSub();
    clearInterval(st.ping);
    st.ping = setInterval(() => { try { if (ex === 'O') w.send('ping'); else if (ex === 'Y') w.send(JSON.stringify({ op: 'ping' })); } catch { } }, 20e3);
  };
  w.onmessage = e => {
    st.last = Date.now();
    if (e.data === 'pong') return;
    let m; try { m = JSON.parse(e.data); } catch { return; }
    st.got = true;
    if (ex === 'B') { for (const x of Array.isArray(m) ? m : [m]) { const o = x.o || x.data?.o; if (o) xgLiq('B', o.s, +o.T || Date.now(), o.S === 'SELL', (+o.z || +o.q) * (+o.ap || +o.p)); } }
    else if (ex === 'O') {
      if (m.arg?.channel !== 'liquidation-orders' || !m.data) return;
      for (const o of m.data) { const s = osym(o.instId); if (!s) continue; const ct = XG.ct[o.instId] || 1; for (const d of o.details || []) xgLiq('O', s, +d.ts || Date.now(), d.posSide === 'long' || (d.posSide !== 'short' && d.side === 'sell'), +d.sz * ct * +d.bkPx); }
    } else if (ex === 'Y') {
      if (!m.topic || !m.topic.startsWith('allLiquidation.') || !m.data) return;
      for (const d of m.data) xgLiq('Y', d.s, +d.T || Date.now(), d.S === 'Buy', +d.v * +d.p);   // Buy＝多單被強平
    }
  };
  w.onclose = () => { clearInterval(st.ping); if (st.w !== w) return; if (!st.got) st.i++; setTimeout(() => xgWs(ex), 5e3); };
  w.onerror = () => { };
}
function xgYSub() {   // Bybit 要一檔一檔訂：主要來源前 200 大裡 Bybit 也有的
  const st = XG.ws.Y; if (!st || !st.w || st.w.readyState !== 1 || !XG.ySyms.size) return;
  const want = new Set(S.uni.map(bkey)), add = [...XG.ySyms].filter(s => want.has(bkey(s)) && !st.subs.has(s));
  for (let i = 0; i < add.length; i += 10) {
    const g = add.slice(i, i + 10);
    try { st.w.send(JSON.stringify({ op: 'subscribe', args: g.map(s => 'allLiquidation.' + s) })); g.forEach(s => st.subs.add(s)); } catch { }
  }
}
function xgTick() {
  if (!S.okSet || !S.uni.length) return;
  if (Date.now() - XG.at > 60e3) xgPoll().catch(e => console.warn(e));
  if (!DEMO) for (const ex of XGK) if (ex !== PRIM()) xgWs(ex);
}
// 三所數據卡（行情圖右側「全部／評分」）
const xgOiTd = sym => { const g = XG.at ? xgOf(sym) : null; return g && g.oi ? `${fmtU(g.oi)}${g.oiN < 3 ? ` <small class="mu">${g.oiN} 家</small>` : ''}` : '—'; };
const xgFrTd = sym => { const g = XG.at ? xgOf(sym) : null; if (!g) return '—'; return XGK.map(e => { const f = g.x[e]?.fr; return `<span class="${f == null ? 'mu' : cls(f)}" title="${XGN[e]}">${f == null ? '—' : (f * 100).toFixed(3)}</span>`; }).join('<i>/</i>'); };
function xgCard(sym) {
  const g = xgOf(sym);
  if (!g) return XG.at ? '' : `<div class="dlc"><h4>三所數據</h4><p class="mu">幣安、OKX、Bybit 的數據載入中…</p></div>`;
  const liq = (D.liq[sym] || []).filter(x => x.t > Date.now() - 3600e3), lq = e => sum(liq.filter(x => (x.ex || PRIM()) === e).map(x => x.usd));
  const o1 = xgOi1h(sym);
  const rows = XGK.map(e => { const v = g.x[e]; return `<tr${v ? ` title="${XGN[e]} 價格 ${fmtP(v.px)}"` : ''}><td>${XGN[e]}${e === PRIM() ? ' <small class="mu">主要</small>' : ''}</td>${v ? `<td class="${cls(v.fr)}">${frS(v.fr)}</td><td>${v.oi ? fmtU(v.oi) : '—'}</td><td>${v.qv ? fmtU(v.qv) : '—'}</td>` : '<td colspan="3" class="mu">沒有這檔合約</td>'}<td>${lq(e) ? fmtU(lq(e)) : '—'}</td></tr>`; }).join('');
  return `<div class="dlc xgc"><h4>三所數據 <small class="mu">幣安＋OKX＋Bybit</small></h4>
    <div class="scroll"><table class="tbl xgt"><thead><tr><th>交易所</th><th>資金費率</th><th>持倉 OI</th><th>24H 成交額</th><th>1H 強平</th></tr></thead><tbody>${rows}
    <tr class="xgsum"><td>合計</td><td></td><td>${g.oi ? fmtU(g.oi) : '—'}${o1 == null ? '' : ` <small class="${cls(o1)}">1H ${sg(o1)}%</small>`}</td><td>${g.qv ? fmtU(g.qv) : '—'}</td><td>${liq.length ? fmtU(sum(liq.map(x => x.usd))) : '—'}</td></tr></tbody></table></div>
    <p class="mu xgn">價格、K 線、評分用${A.name}；OI、成交額、強平三家加總${o1 == null ? '，OI 1 小時變化要開著網頁約 1 小時才算得出來' : ''}。</p></div>`;
}

// ---------- 示範資料（連不到交易所時用）----------
const Mock = (() => {
  const names = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'LINK', 'AVAX', 'SUI', 'LTC', 'NEAR', 'DOT', 'TRX', 'BCH', 'UNI', 'AAVE', 'ARB', 'OP', 'APT', 'TIA', 'INJ', 'SEI', 'WLD', 'ENA', 'ONDO', 'HYPE', 'TAO', 'FET', 'JUP', 'STRK', 'LDO', 'CRV', 'ETC', 'FIL', 'ATOM', 'HBAR', 'WIF', 'PEPE', 'XLM'];
  const P0 = { BTC: 47700, ETH: 1463, SOL: 57.9, BNB: 620, XRP: 1.42, DOGE: .121, ADA: .125, LINK: 7.2, AVAX: 5.83, SUI: .58, LTC: 38.7, NEAR: 2.54, DOT: .535, TRX: .327, BCH: 185 };
  const hot = { SUI: 1, ENA: 1, WIF: 1, ONDO: .5 }, cold = { NEAR: 1, STRK: 1 };
  const twSer = {};
  const hash = s => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };
  const rng = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const p0 = n => P0[n] || +(0.05 + rng(hash(n))() * 20).toPrecision(4);
  const bucket = () => Math.floor(Date.now() / 60e3);
  function series(n, iv, len) {
    const r = rng(hash(n + iv) ^ bucket()), step = iv === '1d' ? 3 : iv === '1h' ? .9 : .35;
    const ms = { '1m': 6e4, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1h': 36e5, '2h': 72e5, '4h': 144e5, '6h': 216e5, '8h': 288e5, '12h': 432e5, '1d': 864e5, '1w': 6048e5, '1M': 2592e6 }[iv] || 3e5;
    const t0 = Math.floor(Date.now() / ms) * ms - (len - 1) * ms;
    const out = []; let c = p0(n);
    const tr = hot[n] ? 1 : cold[n] ? -1 : 0, mag = hot[n] || cold[n] || 0;
    for (let i = 0; i < len; i++) {
      let ch = (r() - .5) * 2 * step / 100;
      if (iv === '5m' && i >= len - 12) ch += tr * mag * .004;
      if (iv === '5m' && i === len - 1) ch += tr * mag * .02;
      const o = c; c = c * (1 + ch);
      const v = (500 + r() * 500) * (iv === '1h' ? 12 : iv === '1d' ? 288 : 1) * (iv === '5m' && i >= len - 12 && tr ? 3 : 1);
      const tb = v * (tr ? (tr > 0 ? .66 : .34) : .44 + r() * .12);
      const hi = Math.max(o, c) * (1 + r() * step / 200), lo = Math.min(o, c) * (1 - r() * step / 200);
      out.push([t0 + i * ms, o, hi, lo, c, v, t0 + (i + 1) * ms - 1, v * c, 100, tb, tb * c, 0]);
    }
    return out;
  }
  const q = (path, k) => new URLSearchParams(path.split('?')[1]).get(k);
  return {
    get(path) {
      const n = (q(path, 'symbol') || '').replace(/USDT$/, '');
      if (path.startsWith('/fapi/v1/exchangeInfo')) return { symbols: names.map(x => ({ symbol: x + 'USDT', contractType: 'PERPETUAL', quoteAsset: 'USDT', status: 'TRADING', pricePrecision: p0(x) >= 1000 ? 1 : p0(x) >= 1 ? 4 : 6, quantityPrecision: 0, underlyingType: x === 'XAU' ? 'COMMODITY' : 'COIN' })) };
      if (path.startsWith('/fapi/v1/ticker/24hr')) return names.map((x, i) => { const r = rng(hash(x))(); const c = hot[x] ? 6 + r * 8 : cold[x] ? -5 - r * 4 : (r - .5) * 8; return { symbol: x + 'USDT', lastPrice: String(p0(x)), openPrice: String(p0(x) / (1 + c / 100)), priceChangePercent: c.toFixed(2), quoteVolume: String(1e9 / (i + 1)), volume: String(1e9 / (i + 1) / p0(x)) }; });
      if (path.startsWith('/fapi/v1/premiumIndex')) return names.map(x => ({ symbol: x + 'USDT', lastFundingRate: String(hot[x] ? .0006 : cold[x] ? -.0002 : (rng(hash(x + 'f'))() - .4) * .0003) }));
      if (path.startsWith('/fapi/v1/klines')) return series(n, q(path, 'interval'), +q(path, 'limit'));
      if (path.startsWith('/futures/data/openInterestHist')) {
        const len = +q(path, 'limit'), r = rng(hash(n + 'oi') ^ bucket()), tr = hot[n] ? 1 : cold[n] ? 1 : 0; let v = 1e6;
        const t0 = Math.floor(Date.now() / 3e5) * 3e5 - (len - 1) * 3e5;
        return Array.from({ length: len }, (_, i) => { v *= 1 + (r() - .5) * .004 + (i >= len - 12 ? tr * .005 : 0); return { timestamp: t0 + i * 3e5, sumOpenInterest: String(v), sumOpenInterestValue: String(v * p0(n)) }; });
      }
      if (path.startsWith('/futures/data/topLongShortPositionRatio')) return [{ longShortRatio: String(hot[n] ? 1.35 : cold[n] ? .8 : .9 + rng(hash(n + 't'))() * .4) }];
      if (path.startsWith('/futures/data/globalLongShortAccountRatio')) return [{ longShortRatio: String(hot[n] ? .92 : cold[n] ? 1.6 : 1 + rng(hash(n + 'g'))() * 1.2) }];
      if (path.startsWith('/fapi/v1/ping')) return {};
      throw new Error('mock ' + path);
    },
    news() {
      const now = Date.now();
      return [['動區', 'SUI 生態 TVL 創新高，鏈上活躍地址週增 18%'], ['鏈新聞', '比特幣現貨 ETF 連三日淨流出，市場情緒轉弱'], ['區塊客', 'ENA 公布新一季回購計畫'], ['動區', '以太坊開發者確認下次升級時程'], ['鏈新聞', 'NEAR 基金會調整生態補助方案'],
        ['區塊客', '幣安合約將下架多個 USDⓈ-M 永續合約'], ['動區', '聯準會會議紀要：多數官員支持放緩降息步調，美股三大指數收黑'], ['鏈新聞', '某 DeFi 協議遭駭客攻擊，損失約 1,200 萬美元'], ['區塊客', 'Stani Kulechov 表示只有 $AAVE 存在；Aavenomics 3.0 將升級回購機制'], ['動區', '加密貨幣市場 24 小時爆倉逾 5 億美元，多單占七成']]
        .concat([['Bybit 公告', 'WIF 永續合約即將上線，最高 50 倍槓桿', 'ann'], ['KuCoin 公告', 'KuCoin 將下架部分交易對', 'ann'], ['Yahoo 股市', '輝達財報前夕 費半指數震盪'], ['Cointelegraph', 'Bitcoin ETFs see third day of outflows as BTC slips below $48K'], ['Bitget 公告', 'Bitget 上線 ENA/USDT 現貨交易', 'ann']])
        .map(([src, title, kind], i) => ({ src, title, kind: kind || 'news', link: 'https://example.com/' + i, t: now - i * 37 * 60e3, desc: kind || i % 3 === 2 ? '' : '這是示範用的新聞摘要：' + title + '。實際資料會顯示新聞網站 RSS 提供的前言，點「閱讀原文」看全文。' }));
    },
    fng() { return { data: Array.from({ length: 31 }, (_, i) => ({ value: String([7, 5, 6, 8, 9, 9, 11, 9][i] || 28) })) }; },
    fng365() {
      const day = Math.floor(Date.now() / 864e5) * 864e5, r = rng(7), cl = v => v < 25 ? 'Extreme Fear' : v < 47 ? 'Fear' : v < 55 ? 'Neutral' : v < 76 ? 'Greed' : 'Extreme Greed';
      return { data: Array.from({ length: 365 }, (_, i) => { const k = 364 - i, base = k > 330 ? 8 : k > 300 ? 25 : k > 220 ? 12 : k > 150 ? 35 : k > 90 ? 22 : k > 40 ? 66 : 50; const v = Math.max(3, Math.min(95, Math.round(base + (r() - .5) * 14))); return { value: String(i === 0 ? 6 : v), value_classification: cl(i === 0 ? 6 : v), timestamp: String((day - i * 864e5) / 1000) }; }) };
    },
    cg(path) {
      if (path.startsWith('global')) return { data: { total_market_cap: { usd: 1.66e12 }, market_cap_change_percentage_24h_usd: -1.8 } };
      if (path.includes('category=stablecoins')) return [{ symbol: 'usdt', market_cap: 1.86e11, market_cap_change_24h: 3e8 }, { symbol: 'usdc', market_cap: 6.96e10, market_cap_change_24h: -1e8 }];
      if (!/[?&]page=1(&|$)/.test(path)) return [];
      const MC = { BTC: 9.39e11, ETH: 1.78e11, BNB: 5.86e10, XRP: 4.94e10, SOL: 3.42e10, TRX: 2.65e10, DOGE: 1.81e10, HYPE: 1.48e10, ADA: 4.6e9, LINK: 5.5e9, BCH: 3.7e9, SUI: 2.1e9, XLM: 3.2e9, LTC: 2.9e9, HBAR: 2.4e9, AVAX: 2.5e9 };
      return names.map(n => ({ symbol: n.toLowerCase(), current_price: p0(n), market_cap: MC[n] || Math.round(3e8 + rng(hash(n + 'mc'))() * 1.5e9), market_cap_change_24h: (MC[n] || 1e9) * ((rng(hash(n + 'c'))() - .55) * .06) })).sort((a, b) => b.market_cap - a.market_cap);
    },
    hl() {
      const list = 'NVDA AMD MU INTC SKHYNIX SNDK TSM AVGO AAPL MSFT GOOGL META TSLA AMZN ORCL SPY QQQ SOXL SOXS TQQQ EWY XAU XAG CL BZ NG MSTR COIN HOOD CRCL ANTHROPIC SPCX OPENAI MINIMAX ZHIPU SP500 XYZ100 BABA NIO KORU EUR JPY'.split(' ');
      const ctx = list.map((n, i) => { const r = rng(hash(n)), p = 5 + r() * 500, c = (r() - .45) * 8; return { markPx: String(p), prevDayPx: String(p / (1 + c / 100)), dayNtlVlm: String(3e8 / (i + 1) * (.5 + r())), openInterest: String(1e5 / p), funding: '0.0000125' }; });
      return [['xyz', [{ universe: list.map(n => ({ name: 'xyz:' + n })) }, ctx]]];
    },
    twDay(code, ym) {   // 一檔 24 個月的假日 K（固定種子，最後一天接近示範報價）
      if (!twSer[code]) {
        const r = rng(hash('k' + code)), y = +(10 + rng(hash(code))() * 990).toFixed(2), out = [];
        let p = 1, t = new Date(Date.now() + 8 * 3600e3); t.setUTCMonth(t.getUTCMonth() - 24);
        for (; t.toISOString().slice(0, 10) < new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); t = new Date(t.getTime() + 864e5)) {
          const w = t.getUTCDay(); if (w === 0 || w === 6) continue;
          const o = p * (1 + (r() - .5) * .01), c = o * (1 + (r() - .48) * .035), h = Math.max(o, c) * (1 + r() * .012), l = Math.min(o, c) * (1 - r() * .012);
          out.push([t.toISOString().slice(0, 10), o, h, l, c, Math.round(2000 + r() * 30000)]); p = c;
        }
        const k = y / p, rd = v => Math.round(v * k * 100) / 100;
        twSer[code] = out.map(([d, o, h, l, c, v]) => [d, rd(o), rd(h), rd(l), rd(c), v, Math.round(v * 1000 * c * k)]);
      }
      return twSer[code].filter(x => x[0].slice(0, 7).replace('-', '') === ym);
    },
    tw(ex) {
      return {
        msgArray: ex.split('|').map(x => {
          const [mk, rest] = x.split('_'), c = rest.replace('.tw', ''), r = rng(hash(c) ^ bucket());
          const y = c === 't00' ? 23150 : c === 'o00' ? 262 : +(10 + rng(hash(c))() * 990).toFixed(2), z = +(y * (1 + (r() - .45) * .06)).toFixed(2);
          return { c, n: TW0.find(t => t.c === c)?.n || c, ex: mk, z: String(z), y: String(y), v: String(Math.round(500 + r() * 40000)), t: '13:30:00', d: '20261214' };
        }),
      };
    },
    tick() {
      if (Math.random() < .5) { const n = names[Math.floor(Math.random() * 12)]; xgLiq('BOY'[Math.floor(Math.random() * 3)], n + 'USDT', Date.now(), Math.random() < .6, p0(n) * (5 + Math.random() * 400) * (n === 'BTC' ? 3 : 1)); }
      for (const n of names) {
        const s = n + 'USDT', A = D.k5[s], b = A && A.length > 1 ? +A[A.length - 2][4] : p0(n), k = hot[n] ? .004 : cold[n] ? -.004 : 0;
        const p = S.live[s] = b * (1 + k + (Math.random() - .5) * .002); if (!S.o24[s]) S.o24[s] = b / 1.015;
        if (A && A.length) { const r = A[A.length - 1]; r[4] = p; r[2] = Math.max(+r[2], p); r[3] = Math.min(+r[3], p); }
      }
    },
  };
})();

// ---------- 啟動 ----------
(async () => {
  document.querySelectorAll('[data-act="src"]').forEach(b => b.classList.toggle('on', b.dataset.k === SRC.id));
  renderTfs(); renderCar(); renderAlerts(); calc();
  await pickBase();
  A.connect();
  if (DEMO) setInterval(Mock.tick, 2000);
  loadNews().then(() => { if (S.tab === 'news') renderNews(); if (S.view === 'chart') renderMo(); });
  setInterval(() => loadNews().then(() => { if (S.tab === 'news') renderNews(); }), 5 * 60e3);
  await scan();
  setInterval(() => { if (Date.now() >= S.nextScan && !S.scanning) scan(); }, 5e3);
  setInterval(fastLoop, CFG.fastMs);
  setInterval(live, CFG.liveMs);
  setInterval(pollOI, OKX ? 15e3 : 60e3);
  setInterval(() => { if (!S.scanning) renderTicker(); }, 1e3);
  setInterval(stockLoop, 2e3);
  setInterval(mxWatch, 5e3);
  setInterval(sgTick, 15e3); setTimeout(sgTick, 5e3); setInterval(sgTickUI, 3e3);
  setInterval(xgTick, 5e3);
})();
// 股票頁：搜尋、加自選、下拉選單、視窗大小
document.addEventListener('input', e => { if (e.target.id === 'usQ') { S.usQ = e.target.value; S.usFocus = true; renderUS(); } });
document.addEventListener('focusout', e => { if (e.target.id === 'usQ') S.usFocus = false; });
document.addEventListener('change', e => {
  if (e.target.id === 'secOrd') { S.sec.ord = e.target.value; renderSector(); }
  if (e.target.id === 'hmGrp') { S.hm.grp = e.target.value; renderHeat(); }
});
document.addEventListener('submit', async e => {
  if (!e.target.matches('.twadd')) return;
  e.preventDefault();
  const c = ($('#twAdd').value || '').trim().toUpperCase();
  if (!/^[0-9]{4}[0-9A-Z]{0,2}$/.test(c)) return toastMsg('台股', '', '代號格式不對，例如 2330、00878');
  if (twList().some(t => t.c === c)) return toastMsg('台股', '', `${c} 已經在清單裡`);
  try {
    for (const ex of ['tse', 'otc']) {
      const m = ((await twget(`${ex}_${c}.tw`)).msgArray || [])[0];
      if (m && m.c) { LS.set('hh_tw', [...LS.get('hh_tw', []), { c, n: m.n || c, ex }]); applyTW(m); renderTW(); return; }
    }
    toastMsg('台股', '', `找不到 ${c}（興櫃股票查不到）`);
  } catch (err) { toastMsg('台股', '', `加入失敗：${err.message}`); }
});
let rzT; addEventListener('resize', () => { clearTimeout(rzT); rzT = setTimeout(() => { if (S.view === 'dash' && S.tab === 'heat') renderHeat(); }, 200); });

// 放在 GitHub Pages（https）時才註冊：可以加到手機主畫面、開得比較快；電腦 start.bat 不用
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
}
