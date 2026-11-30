// What each wallet bought, sold, sent to an exchange and withdrew from one, over a period. Shared by the Analysis Dashboard
// (analysis.js) and the cluster pages (clusters.js). The leading underscore keeps Vercel from exposing this file as an endpoint.
//
//   buy / sell   the trades table (side buy | sell, by trader). USD = the dollar value recorded for the trade, the reference
//                price when the trade has none. Arbitrage is left out: it nets to zero.
//   cex in/out   the plain transfers that go to / come from an address labelled cex | exchange (the "reconciled" CEX IN and
//                CEX OUT lines: the plumbing of trades, liquidity moves and bridges is left out, so are moves between two
//                exchange addresses and the zero address). USD = RIZE x the reference price.
//   reference price   the one the page sends (the live RIZE price); else the price of the latest priced trade.
const { Pool } = require("pg");

let pool = null;
function getPool() {
  if (pool) return pool;
  const url = process.env.EXPLORIZE_DATABASE_URL;
  if (!url) { const e = new Error("EXPLORIZE_DATABASE_URL is not set"); e.code = "NO_DB_URL"; throw e; }
  pool = new Pool({ connectionString: url, max: 2, idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000 });
  pool.on("error", () => {});
  return pool;
}
// Same as _db.query (one read-only transaction) with a longer time limit: a long period is a heavy aggregate.
async function heavyQuery(sql, params = [], ms = 9000) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1000, Math.min(ms, 20000)) | 0}`);
    const r = await client.query(sql, params);
    await client.query("COMMIT");
    return r;
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* connection already gone */ }
    throw e;
  } finally { client.release(); }
}

// ISO date-time or YYYY-MM-DD (UTC) -> ISO string | null (empty) | false (not understood)
function parseWhen(v, end) {
  if (v == null || String(v).trim() === "") return null;
  const s = String(v).trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(s + (end ? "T23:59:59.999Z" : "T00:00:00.000Z")) : new Date(s);
  return isNaN(d.getTime()) ? false : d.toISOString();
}

// A plain transfer (alias t): not part of a trade, a liquidity move or a bridge message.
const PLUMBING_T = `NOT EXISTS (SELECT 1 FROM trades x WHERE x.chain_id = t.chain_id AND x.tx_hash = t.tx_hash)
        AND NOT EXISTS (SELECT 1 FROM liquidity_events y WHERE y.chain_id = t.chain_id AND y.tx_hash = t.tx_hash)
        AND NOT EXISTS (SELECT 1 FROM ccip_messages c WHERE c.source_chain_id = t.chain_id AND c.source_tx = t.tx_hash)
        AND NOT EXISTS (SELECT 1 FROM ccip_messages c WHERE c.dest_chain_id = t.chain_id AND c.dest_tx = t.tx_hash)`;

// SQL text of the CTEs `cex`, `px`, `ev` (one row per source row: w, buy_r, buy_u, sell_r, sell_u, cin_r, cout_r; raw RIZE, USD).
// `add(value)` appends a parameter and returns its $n. opts: { from, to, price, only: Buffer[] | null }
function evCtes(add, opts) {
  const zero = "decode('" + "00".repeat(20) + "','hex')";
  const tf = (col) => [opts.from ? `${col} >= ${add(opts.from)}::timestamptz` : "", opts.to ? `${col} <= ${add(opts.to)}::timestamptz` : ""].filter(Boolean);
  const only = (col) => (opts.only ? [`${col} = ANY(${add(opts.only)}::bytea[])`] : []);
  const where = (arr) => (arr.length ? " AND " + arr.join(" AND ") : "");
  const price = opts.price ? `${add(opts.price)}::numeric` : "NULL::numeric";
  const plumbing = PLUMBING_T;
  return `
    cex AS (SELECT COALESCE(array_agg(DISTINCT address), '{}'::bytea[]) AS a FROM labels WHERE category IN ('cex','exchange')),
    px AS (SELECT COALESCE(${price}, (SELECT price_usd FROM trades WHERE price_usd > 0 ORDER BY block_time DESC LIMIT 1)) AS p),
    ev AS (
      SELECT t.trader AS w,
             SUM(t.rize) FILTER (WHERE t.side = 'buy') AS buy_r,
             SUM(COALESCE(t.usd, t.rize * px.p / 1e18)) FILTER (WHERE t.side = 'buy') AS buy_u,
             SUM(t.rize) FILTER (WHERE t.side = 'sell') AS sell_r,
             SUM(COALESCE(t.usd, t.rize * px.p / 1e18)) FILTER (WHERE t.side = 'sell') AS sell_u,
             NULL::numeric AS cin_r, NULL::numeric AS cout_r
        FROM trades t, px WHERE t.side IN ('buy','sell') AND t.trader IS NOT NULL${where([...tf("t.block_time"), ...only("t.trader")])}
       GROUP BY t.trader
      UNION ALL
      SELECT t.from_addr, NULL, NULL, NULL, NULL, SUM(t.amount), NULL
        FROM transfers t, cex WHERE t.to_addr = ANY(cex.a) AND NOT t.from_addr = ANY(cex.a) AND t.from_addr <> ${zero} AND t.amount > 0
         AND ${plumbing}${where([...tf("t.block_time"), ...only("t.from_addr")])}
       GROUP BY t.from_addr
      UNION ALL
      SELECT t.to_addr, NULL, NULL, NULL, NULL, NULL, SUM(t.amount)
        FROM transfers t, cex WHERE t.from_addr = ANY(cex.a) AND NOT t.to_addr = ANY(cex.a) AND t.to_addr <> ${zero} AND t.amount > 0
         AND ${plumbing}${where([...tf("t.block_time"), ...only("t.to_addr")])}
       GROUP BY t.to_addr
    )`;
}

// The columns every answer carries, from the summed raw values (a = alias of the summed row, p = the reference price)
const FLOW_COLS = (a = "a") => `
  round(${a}.buy_r / 1e18, 4)::text AS buy_rize, round(${a}.buy_u, 2)::text AS buy_usd,
  round(${a}.sell_r / 1e18, 4)::text AS sell_rize, round(${a}.sell_u, 2)::text AS sell_usd,
  round((${a}.buy_r - ${a}.sell_r) / 1e18, 4)::text AS net_rize, round(${a}.buy_u - ${a}.sell_u, 2)::text AS net_usd,
  round(${a}.cin_r / 1e18, 4)::text AS cex_in_rize, round(${a}.cin_r * px.p / 1e18, 2)::text AS cex_in_usd,
  round(${a}.cout_r / 1e18, 4)::text AS cex_out_rize, round(${a}.cout_r * px.p / 1e18, 2)::text AS cex_out_usd,
  round((${a}.cout_r - ${a}.cin_r) / 1e18, 4)::text AS cex_net_rize, round((${a}.cout_r - ${a}.cin_r) * px.p / 1e18, 2)::text AS cex_net_usd`;
// the sums of a group (NULL = nothing: counted as 0)
const SUMS = `COALESCE(SUM(buy_r),0) AS buy_r, COALESCE(SUM(buy_u),0) AS buy_u, COALESCE(SUM(sell_r),0) AS sell_r, COALESCE(SUM(sell_u),0) AS sell_u,
              COALESCE(SUM(cin_r),0) AS cin_r, COALESCE(SUM(cout_r),0) AS cout_r`;

module.exports = { heavyQuery, parseWhen, evCtes, FLOW_COLS, SUMS, PLUMBING_T };
