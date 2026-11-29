// GET /api/explorize/analysis    the leaderboard of the Analysis Dashboard ("Market Pressure Identifyer")
//   agg=buy_cexout   TOP BUY + CEX OUT        buy + cex_out
//      sell_cexin    TOP SELL + CEX IN        sell + cex_in
//      buy_pressure  TOP BUY PRESSURE         (buy - sell) + (cex_out - cex_in)
//      sell_pressure TOP SELL PRESSURE        the opposite
//      cex_in        TOP CEX IN               cex_in
//      cex_out       TOP CEX OUT              cex_out
//   unit=rize|usd   what the ranking adds up (default rize); every line carries both
//   by=wallet|cluster   one line per wallet (default) or per cluster (clusters: see indexer/clusters.py)
//   from=… to=…     ISO date-time or YYYY-MM-DD (UTC); none = all time
//   price=0.0123    the live RIZE price, to value the exchange flows in USD (default: the latest priced trade)
//   page=1  limit=25 (max 100)
// Only lines with a positive score are listed. Answers { items, total, page, pages, meta }.
const { fail } = require("./_db");
const { heavyQuery, parseWhen, evCtes, FLOW_COLS, SUMS } = require("./_flows");
const { query } = require("./_db");
const { loadStates, result, pack } = require("./_pnl");

const AGGS = {
  buy_cexout:    { r: "a.buy_r + a.cout_r",                   u: "a.buy_u + a.cout_r * px.p / 1e18" },
  sell_cexin:    { r: "a.sell_r + a.cin_r",                   u: "a.sell_u + a.cin_r * px.p / 1e18" },
  buy_pressure:  { r: "(a.buy_r - a.sell_r) + (a.cout_r - a.cin_r)", u: "(a.buy_u - a.sell_u) + (a.cout_r - a.cin_r) * px.p / 1e18" },
  sell_pressure: { r: "(a.sell_r - a.buy_r) + (a.cin_r - a.cout_r)", u: "(a.sell_u - a.buy_u) + (a.cin_r - a.cout_r) * px.p / 1e18" },
  cex_in:        { r: "a.cin_r",                              u: "a.cin_r * px.p / 1e18" },
  cex_out:       { r: "a.cout_r",                             u: "a.cout_r * px.p / 1e18" },
};

module.exports = async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "method_not_allowed" });
  const q = req.query || {};
  const agg = String(q.agg || "buy_cexout").toLowerCase();
  if (!AGGS[agg]) return res.status(400).json({ error: "bad_agg" });
  const unit = String(q.unit || "rize").toLowerCase();
  if (!["rize", "usd"].includes(unit)) return res.status(400).json({ error: "bad_unit" });
  const by = String(q.by || "wallet").toLowerCase();
  if (!["wallet", "cluster"].includes(by)) return res.status(400).json({ error: "bad_by" });
  const from = parseWhen(q.from, false); if (from === false) return res.status(400).json({ error: "bad_from" });
  const to = parseWhen(q.to, true); if (to === false) return res.status(400).json({ error: "bad_to" });
  if (from && to && from > to) return res.status(400).json({ error: "bad_range" });
  const price = q.price != null && q.price !== "" ? String(q.price).trim() : null;
  if (price && !(/^\d{1,9}(\.\d{1,12})?$/.test(price) && Number(price) > 0)) return res.status(400).json({ error: "bad_price" });
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 25, 1), 100);
  const page = Math.min(Math.max(parseInt(q.page, 10) || 1, 1), 100000);

  const params = [];
  const add = (v) => { params.push(v); return "$" + params.length; };
  const ctes = evCtes(add, { from, to, price, only: null });
  const score = AGGS[agg][unit === "usd" ? "u" : "r"];
  const grouped = by === "cluster"
    ? `SELECT cw.cluster_id AS k, ${SUMS} FROM ev JOIN cluster_wallets cw ON cw.wallet = ev.w GROUP BY cw.cluster_id`
    : `SELECT encode(w, 'hex') AS k, ${SUMS} FROM ev GROUP BY w`;
  const join = by === "cluster"
    ? `JOIN clusters c ON c.cluster_id = a.k`
    : `LEFT JOIN LATERAL (SELECT label, category, logo FROM labels WHERE address = decode(a.k, 'hex') ORDER BY chain_id LIMIT 1) lb ON true`;
  const offset = (page - 1) * limit;
  const sql = `
    WITH ${ctes},
    a AS (${grouped}),
    s AS (SELECT a.*, ${score} AS score FROM a, px WHERE true)
    SELECT ${by === "cluster" ? "a.k AS address, c.cluster_id AS id," : "'0x' || a.k AS address,"}
           ${by === "cluster" ? "c.name, c.members, round(c.held / 1e18, 4)::text AS held_rize, c.basis, '0x' || encode(c.main, 'hex') AS main," : "lb.label, lb.category, lb.logo,"}
           ${FLOW_COLS("a")},
           round(a.score ${unit === "usd" ? "" : "/ 1e18"}, ${unit === "usd" ? 2 : 4})::text AS score,
           (SELECT p FROM px)::text AS price, COUNT(*) OVER() AS total
      FROM s a CROSS JOIN px ${join}
     WHERE a.score > 0
     ORDER BY a.score DESC, a.k
     LIMIT ${limit} OFFSET ${offset}`;
  try {
    const r = await heavyQuery(sql, params);
    const total = r.rows.length ? Number(r.rows[0].total) : (offset > 0 ? null : 0);
    const items = r.rows.map((x, i) => { const { total: _t, ...rest } = x; return { rank: offset + i + 1, ...rest }; });
    // Trading profit of every line of the page: whole history, whatever the period above (see _pnl.js)
    if (items.length) {
      const groups = new Map();
      if (by === "cluster") {
        const m = await query("SELECT cluster_id, wallet FROM cluster_wallets WHERE cluster_id = ANY($1::text[])", [items.map((x) => x.id)]);
        for (const x of items) groups.set(x.id, []);
        for (const w of m.rows) groups.get(w.cluster_id).push(Buffer.from(w.wallet));
      } else for (const x of items) groups.set(x.address, [Buffer.from(x.address.slice(2), "hex")]);
      const P = Number(items[0].price);
      const st = await loadStates(groups);
      for (const x of items) Object.assign(x, { pnl: pack(result(st.get(by === "cluster" ? x.id : x.address), P)) });
    }
    res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=60");
    return res.status(200).json({
      ok: true, items, total, page, pages: total == null ? null : Math.max(1, Math.ceil(total / limit)),
      meta: { agg, unit, by, from, to, price: items.length ? items[0].price : null },
    });
  } catch (err) {
    if (err && err.code === "42P01" && by === "cluster") return res.status(200).json({ ok: true, built: false, items: [], total: 0, page: 1, pages: 1, meta: { agg, unit, by, from, to } });
    return fail(res, err);
  }
};
