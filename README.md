# Perp Spread Desk

Live cross-venue analytics for perpetual futures on **Hyperliquid** (every dex), **Lighter** and **Variational**:
prices side by side, funding spreads, divergence history with every episode timestamped, and an event feed
that logs when a gap opens or closes.

Live site: https://0xsatoshinakamoto.github.io/perp-spread-desk/

## Opportunity map

`map.js` draws every asset listed on 2+ venues as a planet orbiting in rings by asset type
(stocks, indices, FX, commodities, pre-IPO, crypto). Planet size = opportunities the scanner found;
colour = the fill gap right now (green fillable, amber fillable under the entry level or on an old quote,
grey inside the spreads); moons = venues. Drag to turn, scroll or pinch to zoom, click for live details.
Plain 2D canvas with a small perspective projection, no 3D library.

## Volatility desk

`vol/` is a second, self-contained page at
**https://0xsatoshinakamoto.github.io/perp-spread-desk/vol/** for option valuation and volatility
research. Same conventions as the rest of the site: one page, plain ES modules, no build step, no keys.

**Measuring volatility.** Eight estimators run at once over the same window — close-to-close, zero-mean,
Parkinson, Garman-Klass, Rogers-Satchell, Yang-Zhang, EWMA, and a GARCH(1,1) fitted by maximum likelihood
in the browser. Each is shown with a standard error, because the honest output is a range. The page measures
what share of each asset's variance arrives overnight and dims the three range estimators when that share is
large: they only see the intraday session, so on a metal ETF they read roughly half of the truth, while on a
single stock they are fine.

**Pricing.** Black-Scholes on the forward, every Greek including vanna, volga and charm, an implied-vol
solver, and three clocks — calendar, trading-day and a volatility-time clock that lets you weight event days.
Picking different models gives different prices; the spread between them is displayed as the headline number
rather than hidden behind an average.

**The surface** is generated, not fitted to quotes the page does not have. It takes the asset's own measured
skewness and excess kurtosis, aggregates them to each expiry (skew shrinks as 1/√n, excess kurtosis as 1/n),
prices each strike through a Gram-Charlier expansion, and inverts back through Black-Scholes. Every expiry is
checked for static arbitrage and the moments are damped until the price curve is clean; where the expansion
still bends the wrong way in the wing, the page says so instead of drawing it.

**The desk screen** ranks the whole watchlist on one day's data: realized volatility, where it sits in that
asset's own historical cone, the GARCH forecast and how far it disagrees with today, term-structure slope and
inversions, 25-delta skew, and vol-of-vol. Type implied volatilities from your broker into the last column
and it becomes a variance-risk-premium screen. There is no option chain in the repo, so that column is the
only place real market implied volatility enters — the page will not invent it.

### Data

Browsers cannot call a market-data host directly; none send the CORS header that would allow it. So:

- `.github/workflows/vol-data.yml` runs after the US close on weekdays, fetches daily OHLC for every symbol in
  `vol/tickers.json`, and commits it to the **`data` branch** under `vol/` — the same split the order-book
  recorder uses, so data commits never touch the site. The page reads it from `raw.githubusercontent.com`,
  which does serve with permissive CORS, and falls back to the seed committed in `vol/data/`.
- **Add a symbol:** edit `vol/tickers.json`. For a one-off, run the workflow by hand from the Actions tab and
  type the symbol into the input.
- **Any symbol, live:** the worker exposes `GET /vol/chart/<SYMBOL>` with CORS. Deploy it, then set
  `WORKER_BASE` in `vol/config.js`. Left empty, the page works from the watchlist alone.
- **Anything else:** paste `Date,Open,High,Low,Close` CSV straight into the sidebar.

### Checking the maths

`node vol/engine.test.mjs` re-runs the reference checks: all eight estimators against independently computed
values, every Greek against a central finite difference, implied vol round-tripping to 1e-6, Gram-Charlier
reducing exactly to Black-Scholes at zero moments, and the generated surface being free of static arbitrage.

## Arb scanner

Eight rule-based agents run in the browser and follow a gap-trading rule:
1. **Enter** when the *fillable* gap reaches the entry level (default 10 bps): selling your size into the rich
   venue's bids and buying it from the cheap venue's asks. Gaps between mid prices that are only the spreads are
   thrown out.
2. Count it only if the gap **lasts** long enough to act on (default 1 hour), acting after a reaction delay (15 min).
3. **Close** when the gap shrinks to the exit level (3 bps) or flips, by the deadline (same day by default);
   optionally ride a flip with a trailing give-back.
4. **Costs** come from the live order books: market orders pay taker fees and walk the book for your size,
   limit orders pay maker fees (and may not fill on a thin book).

Agents: pair finder → history → session tagger → opportunity spotter → quality guard (one-venue spikes,
stale books, crypto / pre-IPO risk) → order-book checker → trade simulator → analyst (verdicts and a
daily summary of the last three days). A live panel prices gaps open right now off both books.
Live views, alerts and the "Right now" panel all rank by the fill gap (sell at the bid, buy at the ask), not mid prices.
Results use last-trade candle prices plus today's books; check the live books before trading. Funding is not included.

- Hyperliquid and Lighter stream over WebSocket (about one update per second); Variational is polled every 5 s.
- Everything runs in the browser: one `index.html`, no build step, no server, no API keys.
- Code lives in `app.js`. To add an exchange, copy the `TEMPLATE` adapter near the top of `app.js`, add it to `VENUES`,
  and add the exchange's `https://` / `wss://` address to `connect-src` in the Content-Security-Policy line of `index.html`.

## Security

- No accounts, wallets, keys or user data: the page only reads public market data.
- Content-Security-Policy allows only this site's own `app.js`, the pinned chart library, and the listed exchange APIs.
- The chart library is pinned to an exact version with a Subresource Integrity hash.
- Every value received from an exchange is escaped before it is shown.

Variational quotes can be 20–80 s old; quotes older than the "Max quote age" setting are left out of gap numbers.
Pre-IPO markets price off each venue's own order book, so their gaps are not guaranteed to close.

## X bot

`bot/run.mjs` runs the same scanner without a browser and writes a thread for readers new to the idea:
what it scans, the best fillable gap of the last 12 hours step by step (prices on both venues, the trade,
when it closed, gap captured minus costs), and what was thrown out (spread-only gaps, gaps on venues
that traded less than the trade size). Times in the posts are UTC.

Slots are 06:00 and 18:00 UTC (`SLOT_HOURS` in `bot/run.mjs`, plus the crons in
`.github/workflows/x-posts.yml`). GitHub starts scheduled runs late or drops them, so each slot gets a
run every 15 minutes for 4 hours: the first posts, the rest see the slot in `bot/history.json` and stop.
Book costs are the median of the saved order-book checks per pair (`bot/costs.json`), so one odd
snapshot can't swing a result. Without the `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN` and
`X_ACCESS_SECRET` repository secrets it only prints the posts. Test locally with `node bot/run.mjs`
(never posts) or a past slot with `SLOT_AT=2026-11-10T18:30Z node bot/run.mjs`.
