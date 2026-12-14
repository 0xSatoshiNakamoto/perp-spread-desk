#!/usr/bin/env node
// Fetches daily OHLC for the watchlist in vol/tickers.json and writes one JSON file per symbol.
//
//   node vol/fetch-data.mjs --out DIR [--symbols AAPL,MSFT] [--range 5y]
//
// Output: DIR/<SYMBOL>.json  = {symbol, name, currency, updated, rows: [[date,o,h,l,c], ...]} oldest first
//         DIR/index.json     = manifest the site reads to populate the ticker box
//
// Only the public chart endpoint is used: no account, no key, no session cookie.
// Rows with a missing open/high/low/close are dropped rather than interpolated — a
// fabricated bar would quietly corrupt every volatility estimate downstream.

import fs from "node:fs/promises";
import path from "node:path";

const UA = "Mozilla/5.0 (compatible; perp-spread-desk/vol-lab; +https://github.com/0xSatoshiNakamoto/perp-spread-desk)";
const arg = (k, d) => {
  const i = process.argv.indexOf(k);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchOne(symbol, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`;
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const res = j?.chart?.result?.[0];
      if (!res?.timestamp) throw new Error("no timestamps in response");
      const q = res.indicators.quote[0];
      const rows = [];
      for (let i = 0; i < res.timestamp.length; i++) {
        const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
        if (![o, h, l, c].every(v => typeof v === "number" && isFinite(v) && v > 0)) continue;
        if (h < l) continue;                                   // malformed bar
        const d = new Date(res.timestamp[i] * 1000).toISOString().slice(0, 10);
        rows.push([d, +o.toFixed(4), +h.toFixed(4), +l.toFixed(4), +c.toFixed(4)]);
      }
      rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      // drop duplicate dates, keeping the last
      const seen = new Map();
      for (const row of rows) seen.set(row[0], row);
      const clean = [...seen.values()];
      if (clean.length < 60) throw new Error(`only ${clean.length} usable bars`);
      return {
        symbol: res.meta.symbol || symbol,
        name: res.meta.longName || res.meta.shortName || symbol,
        currency: res.meta.currency || "USD",
        exchange: res.meta.fullExchangeName || "",
        updated: new Date().toISOString(),
        rows: clean,
      };
    } catch (e) {
      last = e;
      await sleep(900 * (attempt + 1));
    }
  }
  throw last;
}

const out = arg("--out", "vol/data");
const range = arg("--range", "5y");
const extra = (arg("--symbols", "") || "").split(/[,\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean);

const cfg = JSON.parse(await fs.readFile(new URL("./tickers.json", import.meta.url), "utf8"));
const watchlist = [...new Set([...Object.values(cfg.groups).flat(), ...extra])];

await fs.mkdir(out, { recursive: true });
const manifest = [];
const failed = [];

for (const sym of watchlist) {
  try {
    const d = await fetchOne(sym, range);
    await fs.writeFile(path.join(out, `${sym}.json`), JSON.stringify(d));
    const group = Object.entries(cfg.groups).find(([, v]) => v.includes(sym))?.[0] || "Ad hoc";
    manifest.push({
      symbol: sym, name: d.name, group, bars: d.rows.length,
      from: d.rows[0][0], to: d.rows[d.rows.length - 1][0], last: d.rows[d.rows.length - 1][4],
    });
    console.log(`ok    ${sym.padEnd(6)} ${String(d.rows.length).padStart(5)} bars  ${d.rows[0][0]} .. ${d.rows[d.rows.length - 1][0]}`);
  } catch (e) {
    failed.push(sym);
    console.log(`FAIL  ${sym.padEnd(6)} ${e.message}`);
  }
  await sleep(350);                                            // be a polite client
}

manifest.sort((a, b) => a.symbol < b.symbol ? -1 : 1);
await fs.writeFile(path.join(out, "index.json"),
  JSON.stringify({ updated: new Date().toISOString(), range, count: manifest.length, symbols: manifest }, null, 1));

console.log(`\n${manifest.length} written to ${out}${failed.length ? `, ${failed.length} failed: ${failed.join(", ")}` : ""}`);
// A partial run is still useful; only fail the job if nothing at all came back.
if (!manifest.length) process.exitCode = 1;
