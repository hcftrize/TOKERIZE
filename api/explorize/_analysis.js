// GET /api/explorize/analysis    the leaderboard of the Analysis Dashboard ("Market Pressure Detector")
//   agg=buy_cexout   TOP BUY + CEX OUT        (buy - sell) + (cex_out - cex_in)   net buyers who also take RIZE off the exchanges
//      sell_cexin    TOP SELL + CEX IN        the opposite                        net sellers who also bring RIZE to the exchanges
//      buy_pressure  TOP BUY PRESSURE         buy - sell                          the biggest net buyers
//      sell_pressure TOP SELL PRESSURE        sell - buy                          the biggest net sellers
//      cex_in        TOP CEX IN               cex_in
//      cex_out       TOP CEX OUT              cex_out
//   unit=rize|usd   what the ranking adds up (default rize); every line carries both
//   by=wallet|clusters   one line per wallet (default), or "with clusters": the wallets of a cluster added up into one line, every
//                        other wallet kept as its own line (clusters: see indexer/clusters.py)
//   from=… to=…     ISO date-time or YYYY-MM-DD (UTC); none = all time
//   price=0.0123    the live RIZE price, to value the exchange flows in USD (default: the latest priced trade)
//   page=1  limit=25 (max 100)
// Only lines with a positive score are listed. Answers { items, total, page, pages, meta }.
const { fail } = require("./_db");
const { heavyQuery, parseWhen, evCtes, FLOW_COLS, SUMS, PLUMBING_T } = require("./_flows");

const AGGS = {
  buy_cexout:    { r: "(a.buy_r - a.sell_r) + (a.cout_r - a.cin_r)", u: "(a.buy_u - a.sell_u) + (a.cout_r - a.cin_r) * px.p / 1e18" },
  sell_cexin:    { r: "(a.sell_r - a.buy_r) + (a.cin_r - a.cout_r)", u: "(a.sell_u - a.buy_u) + (a.cin_r - a.cout_r) * px.p / 1e18" },
  buy_pressure:  { r: "a.buy_r - a.sell_r",                          u: "a.buy_u - a.sell_u" },
  sell_pressure: { r: "a.sell_r - a.buy_r",                          u: "a.sell_u - a.buy_u" },
  cex_in:        { r: "a.cin_r",                                     u: "a.cin_r * px.p / 1e18" },
  cex_out:       { r: "a.cout_r",                                    u: "a.cout_r * px.p / 1e18" },
};

module.exports = async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "method_not_allowed" });
  const q = req.query || {};
  const agg = String(q.agg || "buy_cexout").toLowerCase();
  if (!AGGS[agg]) return res.status(400).json({ error: "bad_agg" });
  const unit = String(q.unit || "rize").toLowerCase();
  if (!["rize", "usd"].includes(unit)) return res.status(400).json({ error: "bad_unit" });
  let by = String(q.by || "wallet").toLowerCase();
  if (by === "cluster") by = "clusters";
  if (!["wallet", "clusters"].includes(by)) return res.status(400).json({ error: "bad_by" });
  const from = parseWhen(q.from, false); if (from === false) return res.status(400).json({ error: "bad_from" });
  const to = parseWhen(q.to, true); if (to === false) return res.status(400).json({ error: "bad_to" });
  if (from && to && from > to) return res.status(400).json({ error: "bad_range" });
  const price = q.price != null && q.price !== "" ? String(q.price).trim() : null;
  if (price && !(/^\d{1,9}(\.\d{1,12})?$/.test(price) && Number(price) > 0)) return res.status(400).json({ error: "bad_price" });
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 25, 1), 100);
  const page = Math.min(Math.max(parseInt(q.page, 10) || 1, 1), 100000);

  const offset = (page - 1) * limit;
  const score = AGGS[agg][unit === "usd" ? "u" : "r"];

  // by = wallet:   one line per wallet.
  // by = clusters: the wallets of a cluster are added up into ONE line (the cluster); every wallet that is in no cluster keeps its own line.
  function build(mode) {
    const params = [];
    const add = (v) => { params.push(v); return "$" + params.length; };
    const ctes = evCtes(add, { from, to, price, only: null });
    // "with clusters": a cluster is shown as ONE line when, in the period,
    //   - at least two of its wallets were active (bought, sold, or moved RIZE to / from an exchange), or
    //   - one of its wallets was active AND moved RIZE (a plain transfer) to or from another wallet of the same cluster: the RIZE went on
    //     to the rest of the cluster inside the window, so the line is the cluster's.
    // With a single active wallet that kept everything to itself, that wallet keeps its own line.
    const tm = (col) => [from ? `${col} >= ${add(from)}::timestamptz` : "", to ? `${col} <= ${add(to)}::timestamptz` : ""].filter(Boolean).map((x) => " AND " + x).join("");
    const mvCte = mode === "clusters" ? `,
      mv AS (SELECT DISTINCT z.w FROM (
               SELECT t.from_addr AS w FROM transfers t
                 JOIN cluster_wallets a ON a.wallet = t.from_addr JOIN cluster_wallets b ON b.wallet = t.to_addr AND b.cluster_id = a.cluster_id
                WHERE t.from_addr <> t.to_addr AND t.amount > 0 AND ${PLUMBING_T}${tm("t.block_time")}
               UNION ALL
               SELECT t.to_addr FROM transfers t
                 JOIN cluster_wallets a ON a.wallet = t.to_addr JOIN cluster_wallets b ON b.wallet = t.from_addr AND b.cluster_id = a.cluster_id
                WHERE t.from_addr <> t.to_addr AND t.amount > 0 AND ${PLUMBING_T}${tm("t.block_time")}) z)` : "";
    const grouped = mode === "clusters"
      ? `SELECT CASE WHEN x.is_cluster THEN x.cluster_id ELSE '0x' || encode(x.w, 'hex') END AS k, x.is_cluster, COUNT(*) AS active, ${SUMS}
           FROM (SELECT p.*, cw.cluster_id,
                        (cw.cluster_id IS NOT NULL AND (COUNT(*) OVER (PARTITION BY cw.cluster_id) >= 2 OR p.moved)) AS is_cluster
                   FROM (SELECT w, ${SUMS}, EXISTS (SELECT 1 FROM mv WHERE mv.w = ev.w) AS moved FROM ev GROUP BY w) p
                   LEFT JOIN cluster_wallets cw ON cw.wallet = p.w) x
          GROUP BY 1, 2`
      : `SELECT '0x' || encode(w, 'hex') AS k, false AS is_cluster, 1 AS active, ${SUMS} FROM ev GROUP BY w`;
    const sql = `
      WITH ${ctes}${mvCte},
      a AS (${grouped}),
      s AS (SELECT a.*, ${score} AS score FROM a, px)
      SELECT a.k AS address, a.is_cluster, c.cluster_id AS id, c.name, c.members, a.active::int AS active_wallets, c.basis, '0x' || encode(c.main, 'hex') AS main,
             lb.label, lb.category, lb.logo,
             ${FLOW_COLS("a")},
             round(a.score ${unit === "usd" ? "" : "/ 1e18"}, ${unit === "usd" ? 2 : 4})::text AS score,
             (SELECT p FROM px)::text AS price, COUNT(*) OVER() AS total
        FROM s a CROSS JOIN px
        ${mode === "clusters" ? "LEFT JOIN clusters c ON a.is_cluster AND c.cluster_id = a.k" : "LEFT JOIN clusters c ON false"}
        LEFT JOIN LATERAL (SELECT label, category, logo FROM labels WHERE NOT a.is_cluster AND address = decode(substr(a.k, 3), 'hex') ORDER BY chain_id LIMIT 1) lb ON true
       WHERE a.score > 0
       ORDER BY a.score DESC, a.k
       LIMIT ${limit} OFFSET ${offset}`;
    return { sql, params };
  }
  try {
    let clustersBuilt = true, r;
    try { const b = build(by); r = await heavyQuery(b.sql, b.params); }
    catch (err) {
      if (!(err && err.code === "42P01" && by === "clusters")) throw err;
      clustersBuilt = false; by = "wallet";                  // the cluster tables do not exist yet: plain wallets
      const b = build(by); r = await heavyQuery(b.sql, b.params);
    }
    const total = r.rows.length ? Number(r.rows[0].total) : (offset > 0 ? null : 0);
    const items = r.rows.map((x, i) => { const { total: _t, ...rest } = x; return { rank: offset + i + 1, ...rest }; });
    res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=60");
    return res.status(200).json({
      ok: true, items, total, page, pages: total == null ? null : Math.max(1, Math.ceil(total / limit)),
      meta: { agg, unit, by, from, to, price: items.length ? items[0].price : null, clusters_built: clustersBuilt },
    });
  } catch (err) { return fail(res, err); }
};
