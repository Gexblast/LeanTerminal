# Lean Terminal

Standalone Gamma X PWA + backend. Shows CALL/PUT side, a lean score, a
quality/confidence score, and a bullet list of *why* — same visual language
as your EPM Terminal screenshots, but this is a fresh build with its own
scoring engine synthesized from the 5 repos you uploaded.

## What actually came from each repo (honest accounting)

| Repo | What was usable | What wasn't |
|---|---|---|
| **freqtrade** | `stoploss_from_open()` idea — stop/target expressed *relative to entry*, not a fixed number. Also the "ROI decays over time" concept, simplified into a single ATR-based structural target here. | Its actual strategy code is crypto/OHLCV-only, not options-aware — not copied directly. |
| **backtrader** | The idea of keeping position-sizing as an isolated, swappable concern. | Its Sizers are equity/futures position sizing — not applicable to options-buying, so sizing was kept simple (not ported). |
| **TradingAgents** | The *structure*: several independent analysts each produce an opinion, and a manager aggregates them into one call with a confidence tier. That's exactly what `aggregate()` in `server.js` does. | Their analysts are LLM calls (news/fundamentals/sentiment agents) — too slow and costly to run every 20-30s live. Reimplemented the same structure with 5 fast quantitative analysts (momentum, order flow, OI skew, level, volatility regime) instead. |
| **real-time-data-client** | Nothing broker-specific — it's a generic WebSocket subscribe/unsubscribe wrapper for an unrelated service. Only the reconnect-on-drop *idea* is echoed in the frontend's 20s polling loop. | Not usable as-is (wrong protocol, wrong service). |
| **FinRL** | Nothing directly portable. It's a deep-RL *training* pipeline (PPO/A2C over historical data) — turning that into a live 24/7 Node signal service would need a whole separate training+serving pipeline, which is out of scope here. Skipped honestly rather than faking a connection to it. | — |

## How the verdict is built
1. **Momentum** — % move over the last 8 candles.
2. **Order flow** — up-candle vs down-candle (range × volume) pressure, last 10 candles.
3. **OI skew** — Put/Call OI ratio near ATM from the live option chain (put-heavy → bullish lean, call-heavy → bearish lean).
4. **Level** — price vs VWAP, plus proximity to the nearest round number.
5. **Volatility regime** — short vs longer ATR ratio; doesn't drive direction, only nudges the confidence score (expanding vol → trust the other 4 more; compressed vol → trust them less).

`leanScore` = weighted sum of 1-4 (−100..+100). `quality` = how many of the
4 directional analysts agree, adjusted by the volatility regime. Direction
is CALL/PUT only once `|leanScore|` clears a threshold (15) — otherwise WAITING.

**Structural trade plan**: entry = current spot, SL/target = 1.0×ATR /
1.8×ATR from entry (freqtrade-style, relative not fixed). Your usual premium
exit ladder (SL −35%, book half at 2x, trail 30% from peak) still applies on
the actual option leg — use whichever is hit first.

## Setup
1. `cp .env.example .env`, fill in `API_KEY`, `CLIENT_CODE`, `PIN`, `TOTP_SECRET`.
2. VAPID keys for push alarms are already generated and in `.env.example` — no extra step.
3. New GitHub repo → new Render service (root = this folder, build `npm install`, start `npm start`).
4. New Netlify site for `public/` — standalone installable PWA, own `lean_backend_url` localStorage key.
5. First launch asks for the backend URL (⚙ URL button in the header any time after).
6. "Enable Signal Alarms" turns on push notifications (vibrating, stays on screen till dismissed) for HIGH-confidence CALL/PUT signals, even with the app closed. "Test" just plays a local beep to confirm sound works.

## Known limits / things to sanity-check
- Weights (momentum 30%, order flow 25%, OI skew 25%, level 20%) and the
  lean threshold (15) are reasonable starting points, not backtested against
  your data — the five numbers at the top of `server.js` (`WEIGHTS`,
  `LEAN_THRESHOLD`) are the ones to tune once you've watched it live for a
  few sessions.
- Order-flow analyst uses `range × volume` as a buy/sell-pressure proxy since
  Angel's historical candle API doesn't give a true bid/ask-volume split —
  it's a reasonable proxy, not an exact one.
- Like your other terminals, this is a decision-support read of live data,
  not a signal that removes the need for your own judgment before entering.
