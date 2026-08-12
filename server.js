// ============================================================================
// Lean Terminal — standalone Gamma X backend
//
// Synthesized from 5 uploaded reference repos (documented honestly in README):
//   - freqtrade: time-relative stop/target framing (stoploss_from_open,
//     decaying ROI-style target) — adapted into structural SL/target below.
//   - backtrader: position-sizing kept as its own isolated concern (simple
//     fixed-lot here, since this is options-buying, not equity sizing).
//   - TradingAgents: the STRUCTURE of independent "analysts" debating into
//     one final call with a confidence tier — their analysts are LLM calls
//     (too slow/costly for a 15-30s live poll), so this reimplements the same
//     structure with fast quantitative analysts instead.
//   - real-time-data-client: generic WebSocket wrapper, not broker-specific —
//     only its reconnect/backoff idea is echoed in the frontend's polling.
//   - FinRL: a deep-RL training pipeline, not portable into a live Node
//     service at all — not used here (see README for why).
//
// Five independent analysts each score -100..+100 (bearish..bullish) with a
// one-line reason. Weighted sum -> leanScore. Cross-analyst agreement ->
// quality/confidence. direction = CALL/PUT only once leanScore clears a
// threshold; otherwise WAITING.
// ============================================================================

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { authenticator } = require('otplib');
const webpush = require('web-push');

const app = express();
app.use(cors());
app.use(express.json());

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const API_KEY = process.env.API_KEY;
const CLIENT_CODE = process.env.CLIENT_CODE;
const PIN = process.env.PIN;
const TOTP_SECRET = process.env.TOTP_SECRET;
const PORT = process.env.PORT || 3000;
const BASE = 'https://apiconnect.angelbroking.com';

const INDEX_CONFIG = {
  NIFTY:     { exch: 'NSE', token: '99926000', name: 'NIFTY',     optExch: 'NFO', step: 50 },
  BANKNIFTY: { exch: 'NSE', token: '99926009', name: 'BANKNIFTY', optExch: 'NFO', step: 100 },
  SENSEX:    { exch: 'BSE', token: '99919000', name: 'SENSEX',    optExch: 'BFO', step: 100 },
};

// ---------------------------------------------------------------------------
// IST time helpers (Render runs UTC; Angel One + market hours are IST)
// ---------------------------------------------------------------------------
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function nowIST() {
  return new Date(Date.now() + IST_OFFSET_MS);
}

// ---------------------------------------------------------------------------
// Auth — single-flight login lock (prevents the 403 "exceeding access rate"
// that happens when several requests each try to log in at once on cold start)
// ---------------------------------------------------------------------------
const session = { jwtToken: null, refreshToken: null, loggedInAt: 0 };

const headers = () => ({
  'Content-Type': 'application/json',
  'Accept': 'application/json',
  'X-UserType': 'USER',
  'X-SourceID': 'WEB',
  'X-ClientLocalIP': '127.0.0.1',
  'X-ClientPublicIP': '127.0.0.1',
  'X-MACAddress': '00:00:00:00:00:00',
  'X-PrivateKey': API_KEY,
  'Authorization': `Bearer ${session.jwtToken}`,
});

async function login() {
  const totp = authenticator.generate(TOTP_SECRET);
  const { data } = await axios.post(
    `${BASE}/rest/auth/angelbroking/user/v1/loginByPassword`,
    { clientcode: CLIENT_CODE, password: PIN, totp },
    { headers: { ...headers(), Authorization: undefined }, timeout: 15000 }
  );
  if (!data?.data?.jwtToken) throw new Error('Login failed: ' + JSON.stringify(data));
  session.jwtToken = data.data.jwtToken;
  session.refreshToken = data.data.refreshToken;
  session.loggedInAt = Date.now();
  console.log('[auth] logged in', new Date().toISOString());
}

let loginInFlight = null;
async function loginOnce() {
  if (!loginInFlight) loginInFlight = login().finally(() => { loginInFlight = null; });
  return loginInFlight;
}

async function ensureSession() {
  if (!session.jwtToken || Date.now() - session.loggedInAt > 6 * 60 * 60 * 1000) await loginOnce();
}

async function smartApiCall(method, url, body) {
  await ensureSession();
  try {
    const { data } = await axios({ method, url: `${BASE}${url}`, data: body, headers: headers(), timeout: 15000 });
    if (data?.errorcode === 'AG8001' || data?.message === 'Invalid Token') {
      await loginOnce();
      const retry = await axios({ method, url: `${BASE}${url}`, data: body, headers: headers(), timeout: 15000 });
      return retry.data;
    }
    return data;
  } catch (err) {
    if (err.response?.status === 403 || err.response?.status === 401) {
      await loginOnce();
      const { data } = await axios({ method, url: `${BASE}${url}`, data: body, headers: headers(), timeout: 15000 });
      return data;
    }
    throw err;
  }
}

function fmtDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

async function getCandles(exch, token, interval, fromDate, toDate) {
  const params = { exchange: exch, symboltoken: token, interval, fromdate: fmtDate(fromDate), todate: fmtDate(toDate) };
  const data = await smartApiCall('POST', '/rest/secure/angelbroking/historical/v1/getCandleData', params);
  if (data && data.status === false) {
    console.warn('[getCandles] Angel API error:', JSON.stringify(params), '->', JSON.stringify(data));
  }
  return (data?.data || []).map((r) => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] }));
}

async function getLTP(exch, token, symbol) {
  const data = await smartApiCall('POST', '/rest/secure/angelbroking/order/v1/getLTP', {
    exchange: exch, tradingsymbol: symbol, symboltoken: token,
  });
  return data?.data?.ltp;
}

// ---------------------------------------------------------------------------
// Scrip master + option chain OI (same pattern as Sweep/ZoneLiq terminals)
// ---------------------------------------------------------------------------
let scripMaster = [];
let scripMasterFetchedAt = 0;

async function ensureScripMaster() {
  if (scripMaster.length && Date.now() - scripMasterFetchedAt < 24 * 60 * 60 * 1000) return;
  const { data } = await axios.get(
    'https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json',
    { timeout: 60000 }
  );
  scripMaster = data;
  scripMasterFetchedAt = Date.now();
  console.log('[scripmaster] loaded', scripMaster.length, 'instruments');
}

function nearestExpiryOptions(underlyingName, optExch) {
  const today = nowIST(); today.setUTCHours(0, 0, 0, 0);
  const rows = scripMaster.filter((r) => r.name === underlyingName && r.exch_seg === optExch && r.instrumenttype === 'OPTIDX');
  const expiries = [...new Set(rows.map((r) => r.expiry))]
    .map((e) => ({ e, d: new Date(e) }))
    .filter((x) => x.d >= today)
    .sort((a, b) => a.d - b.d);
  if (!expiries.length) return { rows: [], expiry: null };
  const nearest = expiries[0].e;
  return { rows: rows.filter((r) => r.expiry === nearest), expiry: nearest };
}

async function getQuotesBulk(exch, tokens) {
  const chunks = [];
  for (let i = 0; i < tokens.length; i += 50) chunks.push(tokens.slice(i, i + 50));
  const all = [];
  for (const chunk of chunks) {
    const data = await smartApiCall('POST', '/rest/secure/angelbroking/market/v1/quote/', {
      mode: 'FULL', exchangeTokens: { [exch]: chunk },
    });
    if (data?.data?.fetched) all.push(...data.data.fetched);
  }
  return all;
}

async function getNearAtmChain(indexKey, spot, range = 6) {
  const cfg = INDEX_CONFIG[indexKey];
  await ensureScripMaster();
  const { rows, expiry } = nearestExpiryOptions(cfg.name, cfg.optExch);
  if (!rows.length || !spot) return { expiry, atmRows: [], quotes: [] };
  const atmRows = rows.filter((r) => Math.abs(r.strike / 100 - spot) <= cfg.step * range);
  const tokens = atmRows.map((r) => r.token);
  const quotes = tokens.length ? await getQuotesBulk(cfg.optExch, tokens) : [];
  return { expiry, atmRows, quotes };
}

// ---------------------------------------------------------------------------
// Indicators
// ---------------------------------------------------------------------------
function atr(candles, period = 14) {
  if (candles.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    trs.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }
  const win = trs.slice(-period);
  return win.reduce((s, v) => s + v, 0) / (win.length || 1);
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// ---------------------------------------------------------------------------
// Analysts — each returns { score: -100..100, reason: string }
// ---------------------------------------------------------------------------

// 1. Momentum analyst (freqtrade-style: simple % move over a short lookback)
function momentumAnalyst(candles) {
  if (candles.length < 8) return { score: 0, reason: 'Momentum: not enough candles yet' };
  const recent = candles.slice(-8);
  const pct = ((recent.at(-1).c - recent[0].c) / recent[0].c) * 100;
  const score = clamp(pct * 400, -100, 100);
  return { score, reason: `Spot momentum ${pct >= 0 ? 'up' : 'down'} ${Math.abs(pct).toFixed(2)}% over last 8 candles` };
}

// 2. Order-flow analyst: up-candle range*volume vs down-candle range*volume
function orderFlowAnalyst(candles) {
  if (candles.length < 6) return { score: 0, reason: 'Order flow: not enough candles yet' };
  const recent = candles.slice(-10);
  let buyPressure = 0, sellPressure = 0;
  for (const c of recent) {
    const weight = (c.h - c.l) * (c.v || 1);
    if (c.c >= c.o) buyPressure += weight; else sellPressure += weight;
  }
  const total = buyPressure + sellPressure || 1;
  const skew = (buyPressure - sellPressure) / total; // -1..1
  const score = clamp(skew * 100, -100, 100);
  const control = score > 0 ? 'buyers' : 'sellers';
  return { score, reason: `Order flow: ${control} in control (${Math.abs(score).toFixed(0)}/100 pressure skew)` };
}

// 3. OI skew analyst: Call OI vs Put OI near ATM (heavy call OI = resistance/
//    bearish lean, heavy put OI = support/bullish lean — standard NSE reading)
function oiSkewAnalyst(atmRows, quotes) {
  if (!quotes.length) return { score: 0, reason: 'OI skew: option chain unavailable' };
  const byToken = Object.fromEntries(atmRows.map((r) => [r.token, r]));
  let callOI = 0, putOI = 0;
  for (const q of quotes) {
    const meta = byToken[q.symbolToken];
    if (!meta || !q.opnInterest) continue;
    if (meta.symbol.endsWith('CE')) callOI += q.opnInterest; else putOI += q.opnInterest;
  }
  if (!callOI && !putOI) return { score: 0, reason: 'OI skew: no OI data yet' };
  const pcr = putOI / (callOI || 1);
  // pcr > 1.2 -> put-heavy -> bullish lean; pcr < 0.8 -> call-heavy -> bearish lean
  const score = clamp((pcr - 1) * 120, -100, 100);
  return { score, reason: `OI skew: PCR ${pcr.toFixed(2)} near ATM (${pcr > 1 ? 'put-heavy, support-leaning' : 'call-heavy, resistance-leaning'})` };
}

// 4. Level analyst: proximity to round number / VWAP — mirrors "price AT a
//    level -> breakout or support/resistance context" framing
function levelAnalyst(candles, spot, step) {
  if (candles.length < 5) return { score: 0, reason: 'Level: not enough candles yet' };
  const roundLevel = Math.round(spot / step) * step;
  const distPct = ((spot - roundLevel) / spot) * 100;
  let pvSum = 0, vSum = 0;
  for (const c of candles) { const tp = (c.h + c.l + c.c) / 3; pvSum += tp * (c.v || 1); vSum += (c.v || 1); }
  const vwap = vSum ? pvSum / vSum : spot;
  const aboveVwap = spot > vwap;
  const nearRound = Math.abs(distPct) < 0.05;
  let score = aboveVwap ? 20 : -20;
  let context = aboveVwap ? 'above VWAP' : 'below VWAP';
  if (nearRound) {
    score += aboveVwap ? 15 : -15;
    context += `, sitting right at round number ${roundLevel} — breakout/rejection point`;
  }
  return { score: clamp(score, -100, 100), reason: `Price ${context}` };
}

// 5. Volatility regime — confidence modulator only, not a direction driver
//    (higher-than-average ATR = trend more likely to follow through, so
//    agreement between other analysts is trusted more)
function volatilityRegime(candles) {
  if (candles.length < 20) return { ratio: 1, reason: 'Volatility: not enough candles yet' };
  const shortAtr = atr(candles.slice(-14), 14);
  const longAtr = atr(candles.slice(-40), 20) || shortAtr;
  const ratio = longAtr ? shortAtr / longAtr : 1;
  const label = ratio > 1.15 ? 'expanding (breakout-favoring)' : ratio < 0.85 ? 'compressed (mean-reversion-favoring)' : 'normal';
  return { ratio, reason: `Volatility ${label}` };
}

// ---------------------------------------------------------------------------
// Aggregation — TradingAgents-style "independent analysts -> one verdict",
// implemented quantitatively instead of via LLM debate.
// ---------------------------------------------------------------------------
const WEIGHTS = { momentum: 0.30, orderFlow: 0.25, oiSkew: 0.25, level: 0.20 };
const LEAN_THRESHOLD = 15; // |leanScore| below this -> WAITING

function aggregate(analysts, volRegime) {
  const leanScore = clamp(
    analysts.momentum.score * WEIGHTS.momentum +
    analysts.orderFlow.score * WEIGHTS.orderFlow +
    analysts.oiSkew.score * WEIGHTS.oiSkew +
    analysts.level.score * WEIGHTS.level,
    -100, 100
  );

  // Agreement: how many of the 4 directional analysts point the same way as leanScore
  const dirSign = Math.sign(leanScore) || 1;
  const scores = [analysts.momentum.score, analysts.orderFlow.score, analysts.oiSkew.score, analysts.level.score];
  const agree = scores.filter((s) => Math.sign(s) === dirSign && Math.abs(s) > 5).length;
  const agreementRatio = agree / scores.length;

  let quality = clamp(Math.round(agreementRatio * 70 + Math.abs(leanScore) * 0.3), 0, 100);
  if (volRegime.ratio > 1.15) quality = clamp(quality + 8, 0, 100);
  if (volRegime.ratio < 0.85) quality = clamp(quality - 8, 0, 100);

  const confidence = quality >= 60 ? 'HIGH' : quality >= 30 ? 'MEDIUM' : 'LOW';
  const direction = leanScore > LEAN_THRESHOLD ? 'CALL' : leanScore < -LEAN_THRESHOLD ? 'PUT' : 'WAITING';

  return { leanScore: Math.round(leanScore), quality, confidence, direction };
}

// ---------------------------------------------------------------------------
// Structural entry / SL / target — freqtrade's stoploss_from_open /
// decaying-ROI IDEA, adapted: stop and target expressed as index-point
// distances from ATR, i.e. relative to entry, not a fixed number.
// ---------------------------------------------------------------------------
function planTrade(direction, spot, atrVal) {
  if (direction === 'WAITING' || !atrVal) return null;
  const stopDistance = Math.round(atrVal * 1.0);
  const targetDistance = Math.round(atrVal * 1.8); // ~1.8R structural first target
  const sl = direction === 'CALL' ? spot - stopDistance : spot + stopDistance;
  const target = direction === 'CALL' ? spot + targetDistance : spot - targetDistance;
  return {
    entry: Math.round(spot),
    sl: Math.round(sl),
    target: Math.round(target),
    stopDistance, targetDistance,
    note: 'Structural SL/target from ATR (freqtrade-style, relative to entry). Your standard premium exit ladder (SL -35%, book half at 2x, trail 30% from peak) still applies on the option leg — use whichever is hit first.',
  };
}

// ---------------------------------------------------------------------------
// Core compute
// ---------------------------------------------------------------------------
function isMarketHoursIST() {
  const t = nowIST();
  const mins = t.getUTCHours() * 60 + t.getUTCMinutes();
  return mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30;
}

async function computeSignal(indexKey, tf) {
  const cfg = INDEX_CONFIG[indexKey];
  const interval = tf === 30 ? 'THIRTY_MINUTE' : tf === 15 ? 'FIFTEEN_MINUTE' : 'THREE_MINUTE';
  const now = nowIST();
  const from = new Date(now); from.setUTCHours(9, 15, 0, 0);
  const candles = await getCandles(cfg.exch, cfg.token, interval, from, now);
  const spot = candles.length ? candles.at(-1).c : await getLTP(cfg.exch, cfg.token, cfg.name);

  const { atmRows, quotes, expiry } = await getNearAtmChain(indexKey, spot).catch(() => ({ atmRows: [], quotes: [], expiry: null }));

  const analysts = {
    momentum: momentumAnalyst(candles),
    orderFlow: orderFlowAnalyst(candles),
    oiSkew: oiSkewAnalyst(atmRows, quotes),
    level: levelAnalyst(candles, spot, cfg.step),
  };
  const volRegime = volatilityRegime(candles);
  const agg = aggregate(analysts, volRegime);
  const atrVal = atr(candles, 14);
  const trade = planTrade(agg.direction, spot, atrVal);

  const reasons = [analysts.momentum.reason, analysts.orderFlow.reason, analysts.oiSkew.reason, analysts.level.reason, volRegime.reason];

  // marketLikelyClosed reflects actual IST wall-clock hours, NOT just whether
  // candles came back — Angel's historical API still returns today's earlier
  // candles for hours after close, which previously made the app claim
  // "market open" on stale data long after 3:30pm.
  const marketOpen = isMarketHoursIST();

  return {
    index: indexKey, tf, spot: spot ? Math.round(spot) : null, expiry,
    marketLikelyClosed: !marketOpen,
    stale: marketOpen && candles.length === 0,
    leanScore: agg.leanScore, quality: agg.quality, confidence: agg.confidence, direction: agg.direction,
    reasons, trade,
    updatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Web push (alarm-style)
// ---------------------------------------------------------------------------
const subscriptions = [];
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:you@example.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
}
async function pushAlert(title, body) {
  await Promise.allSettled(subscriptions.map((sub) => webpush.sendNotification(sub, JSON.stringify({ title, body })).catch(() => {})));
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get('/', (req, res) => res.json({ ok: true, service: 'Lean Terminal backend', note: 'API only — the app calls /signal. See /health.' }));
app.get('/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));
app.get('/vapid-public-key', (req, res) => res.json({ key: process.env.VAPID_PUBLIC_KEY || null }));
app.post('/subscribe', (req, res) => { subscriptions.push(req.body); res.json({ ok: true }); });

app.get('/signal', async (req, res) => {
  try {
    const indexKey = (req.query.index || 'NIFTY').toUpperCase();
    const tf = Number(req.query.tf) || 3;
    if (!INDEX_CONFIG[indexKey]) return res.status(400).json({ error: 'unknown index' });
    const result = await computeSignal(indexKey, tf);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Background poller — fires an alarm the moment confidence crosses HIGH on a
// non-WAITING direction (i.e. an actual actionable signal, not just noise)
// ---------------------------------------------------------------------------
const lastAlerted = {};
async function pollOnce() {
  if (!isMarketHoursIST()) return;

  for (const indexKey of Object.keys(INDEX_CONFIG)) {
    try {
      const result = await computeSignal(indexKey, 3);
      const key = `${indexKey}-3`;
      const actionable = result.direction !== 'WAITING' && result.confidence === 'HIGH';
      const sig = `${result.direction}-${result.confidence}-${Math.floor(Date.now() / (10 * 60 * 1000))}`; // dedupe within 10min windows
      if (actionable && lastAlerted[key] !== sig) {
        lastAlerted[key] = sig;
        await pushAlert(
          `${indexKey}: ${result.direction} side — ${result.confidence} confidence`,
          `Lean ${result.leanScore} · quality ${result.quality}/100 · spot ${result.spot}`
        );
      }
    } catch (e) {
      console.warn(`[poll] ${indexKey} failed:`, e.message);
    }
  }
}
setInterval(pollOnce, 30 * 1000);

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

app.listen(PORT, () => console.log(`Lean Terminal backend running on :${PORT}`));
