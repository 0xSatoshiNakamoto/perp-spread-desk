// Volatility desk configuration.
//
// WORKER_BASE lets the ticker box resolve ANY symbol live. Browsers cannot call a
// market-data host directly — none of them send an Access-Control-Allow-Origin header —
// so the request goes through the repo's own Cloudflare Worker, which adds one.
//
// Leave it empty and the site still works: it reads the nightly watchlist data instead,
// and the ticker box covers every symbol in vol/tickers.json.
//
// To switch it on: deploy the worker (Actions -> "Deploy watcher"), then paste its
// address here, without a trailing slash. It looks like
//   https://perp-spread-watch.<your-cloudflare-subdomain>.workers.dev
export const WORKER_BASE = "";

// Nightly data, written by .github/workflows/vol-data.yml to the `data` branch.
// raw.githubusercontent.com serves with permissive CORS, so the page can read it directly.
export const DATA_BRANCH_BASE =
  "https://raw.githubusercontent.com/0xSatoshiNakamoto/perp-spread-desk/data/vol";

// Seed data committed alongside the site, used when the data branch has nothing yet
// and as the offline fallback.
export const SEED_BASE = "./data";

// Pricing defaults
export const DEFAULTS = {
  rate: 4.0,            // risk-free, percent
  divYield: 0.0,        // dividend or borrow cost, percent
  window: 60,           // estimator lookback, trading days
  lambda: 0.94,         // EWMA decay
  horizonDays: 30,      // the desk screen's standard horizon
  models: ["Close-to-close", "Yang-Zhang", "EWMA", "GARCH(1,1)"],
};
