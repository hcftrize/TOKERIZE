// Trading profit of a wallet (or of a cluster, all its wallets read as one), over its WHOLE history of trades: it never depends on
// the period chosen in the dashboard. Built from the `trades` table (side buy | sell, RIZE and the dollars of each trade).
// The leading underscore keeps Vercel from exposing this file as an endpoint.
//
// Method (average price, trades in the order they happened). The wallet has a position in RIZE made by its trades alone, and the
// average price of that position:
//   - a trade in the direction of the position (or the first one) moves the average price;
//   - a SELL that closes a bought position (a long) makes a REALIZED gain in dollars:      quantity x (sell price - average price);
//   - a BUY that closes a sold position (RIZE that came from elsewhere, sold, then bought back) makes a REALIZED gain in RIZE:
//       quantity x (average sell price - buy price) / buy price                (the RIZE kept by buying back cheaper, or lost);
//   - what is still open is UNREALIZED, at the current price P:
//       a bought position:  quantity x (P - average price) dollars;
//       a sold position:    quantity x (average sell price - P) / P  RIZE.
// Arbitrage is left out (it nets to zero). A trade without a dollar value is skipped.
// "Unknown" (known = false): no trade with a dollar value, or only sells (RIZE that came from elsewhere, with no purchase to compare to).
const { query } = require("./_db");
const { heavyQuery } = require("./_flows");

function run(trades) {                                   // trades: [{ side, r (RIZE), u (USD) }] in chronological order
  let q = 0, p = 0, ru = 0, rr = 0, n = 0, buys = 0, sells = 0;
  for (const t of trades) {
    if (!(t.r > 0) || !(t.u > 0)) continue;
    n++;
    const dir = t.side === "buy" ? 1 : -1, price = t.u / t.r;
    if (dir > 0) buys++; else sells++;
    if (q === 0 || Math.sign(q) === dir) {               // the position grows (or starts)
      p = (Math.abs(q) * p + t.r * price) / (Math.abs(q) + t.r); q += dir * t.r;
      continue;
    }
    const m = Math.min(t.r, Math.abs(q));                // the trade closes part (or all) of the position, maybe more
    if (q > 0) ru += m * (price - p);                    // a bought position closed by a sell: dollars
    else rr += (m * (p - price)) / price;                // a sold position closed by a buy: RIZE
    q += dir * m;
    const rest = t.r - m;
    if (rest > 0) { q = dir * rest; p = price; }         // it went through zero: the rest opens the opposite position
    else if (Math.abs(q) < 1e-9) { q = 0; p = 0; }
  }
  return { n, buys, sells, q, p, ru, rr };
}

// P = current price (USD per RIZE). Numbers, or nulls when unknown.
function result(st, P) {
  const known = st.n > 0 && st.buys > 0 && P > 0;
  if (!known) return { known: false, trades: st.n, realized_usd: null, realized_rize: null, unrealized_usd: null, unrealized_rize: null };
  const open = st.q > 0 ? { u: st.q * (P - st.p), r: 0 } : st.q < 0 ? { u: 0, r: (-st.q * (st.p - P)) / P } : { u: 0, r: 0 };
  return { known: true, trades: st.n, realized_usd: st.ru, realized_rize: st.rr, unrealized_usd: open.u, unrealized_rize: open.r,
           position_rize: st.q, average_price: st.p || null };
}

// groups: Map key -> Buffer[] (the wallets read as one). Returns Map key -> state ({ n, buys, ... }).
async function loadStates(groups) {
  const owner = new Map(), out = new Map(), all = [];
  for (const [key, wallets] of groups) {
    out.set(key, []);
    for (const w of wallets) { owner.set(w.toString("hex"), key); all.push(w); }
  }
  const states = new Map();
  if (all.length) {
    const r = await heavyQuery(
      `SELECT encode(trader, 'hex') AS w, side, (rize / 1e18)::float8 AS r, usd::float8 AS u
         FROM trades WHERE trader = ANY($1::bytea[]) AND side IN ('buy','sell') AND usd IS NOT NULL
        ORDER BY block_time, block_number, tx_hash LIMIT 400000`, [all]);
    for (const x of r.rows) { const k = owner.get(x.w); if (k !== undefined) out.get(k).push({ side: x.side, r: x.r, u: x.u }); }
  }
  for (const [k, list] of out) states.set(k, run(list));
  return states;
}

// the latest priced trade, when the caller has no live price
async function lastPrice() {
  const r = await query("SELECT price_usd::float8 AS p FROM trades WHERE price_usd > 0 ORDER BY block_time DESC LIMIT 1");
  return r.rows[0] ? r.rows[0].p : null;
}

const fmt = (v) => (v == null ? null : Number(v.toFixed(6)).toString());
// the four figures as strings (or null), ready for the answer
function pack(res) {
  return { known: res.known, trades: res.trades, realized_usd: fmt(res.realized_usd), realized_rize: fmt(res.realized_rize),
           unrealized_usd: fmt(res.unrealized_usd), unrealized_rize: fmt(res.unrealized_rize) };
}

module.exports = { run, result, loadStates, lastPrice, pack };
