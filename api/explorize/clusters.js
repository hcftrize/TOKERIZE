// GET /api/explorize/clusters
//   (no view)            the list of clusters, biggest holders first:  page=1 limit=50 (max 100)
//   view=cluster&id=0x…  one cluster: what its wallets hold, bought, sold, sent to and took from exchanges (all time), wallet by wallet
// Clusters are built by the indexer (indexer/clusters.py): wallets that one wallet fed with RIZE through plain transfers.
const { query, fail, parseAddress } = require("./_db");
const { heavyQuery, evCtes, FLOW_COLS, SUMS } = require("./_flows");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "method_not_allowed" });
  const q = req.query || {};
  try {
    if (String(q.view || "") === "cluster") return await one(q, res);
    const limit = Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 100);
    const page = Math.min(Math.max(parseInt(q.page, 10) || 1, 1), 100000);
    const offset = (page - 1) * limit;
    const [rows, meta] = await Promise.all([
      query(`SELECT cluster_id AS id, name, '0x' || encode(main, 'hex') AS main, members, (held / 1e18)::text AS held, basis,
                    COUNT(*) OVER() AS total FROM clusters ORDER BY held DESC, cluster_id LIMIT $1 OFFSET $2`, [limit, offset]),
      query("SELECT updated_at, summary FROM clusters_meta WHERE id = 1"),
    ]);
    const total = rows.rows.length ? Number(rows.rows[0].total) : 0;
    res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=120");
    return res.status(200).json({
      ok: true, built: meta.rows.length > 0, total, page, pages: Math.max(1, Math.ceil(total / limit)),
      meta: meta.rows[0] ? { updated_at: meta.rows[0].updated_at } : null,
      items: rows.rows.map((r, i) => ({ rank: offset + i + 1, id: r.id, name: r.name, main: r.main, members: r.members, held: r.held, basis: r.basis })),
    });
  } catch (err) {
    if (err && err.code === "42P01") return res.status(200).json({ ok: true, built: false, total: 0, page: 1, pages: 1, items: [], meta: null });
    return fail(res, err);
  }
};

async function one(q, res) {
  const id = parseAddress(q.id);
  if (!id) return res.status(400).json({ error: "bad_id" });
  const c = await query("SELECT cluster_id, name, '0x' || encode(main, 'hex') AS main, members, (held / 1e18)::text AS held, basis FROM clusters WHERE cluster_id = $1",
    ["0x" + Buffer.from(id).toString("hex")]);
  if (!c.rows.length) return res.status(404).json({ error: "not_found" });
  const cl = c.rows[0];
  const mem = await query("SELECT wallet FROM cluster_wallets WHERE cluster_id = $1", [cl.cluster_id]);
  const wallets = mem.rows.map((r) => Buffer.from(r.wallet));
  const params = [];
  const add = (v) => { params.push(v); return "$" + params.length; };
  const price = q.price && /^\d{1,9}(\.\d{1,12})?$/.test(String(q.price)) && Number(q.price) > 0 ? String(q.price) : null;
  const ctes = evCtes(add, { from: null, to: null, price, only: wallets });
  const w = add(wallets);
  const r = await heavyQuery(`
    WITH ${ctes},
    a AS (SELECT encode(w, 'hex') AS k, ${SUMS} FROM ev GROUP BY w),
    m AS (SELECT encode(x, 'hex') AS k FROM unnest(${w}::bytea[]) x)
    SELECT '0x' || m.k AS address, lb.label, lb.category, lb.logo,
           round(COALESCE((SELECT SUM(balance) FROM holder_balances h WHERE h.addr = decode(m.k, 'hex')), 0) / 1e18, 4)::text AS held_rize,
           ${FLOW_COLS("f")}
      FROM m CROSS JOIN px
      LEFT JOIN (SELECT k, buy_r, buy_u, sell_r, sell_u, cin_r, cout_r FROM a) f0 ON f0.k = m.k
      CROSS JOIN LATERAL (SELECT COALESCE(f0.buy_r,0) AS buy_r, COALESCE(f0.buy_u,0) AS buy_u, COALESCE(f0.sell_r,0) AS sell_r, COALESCE(f0.sell_u,0) AS sell_u,
                                 COALESCE(f0.cin_r,0) AS cin_r, COALESCE(f0.cout_r,0) AS cout_r) f
      LEFT JOIN LATERAL (SELECT label, category, logo FROM labels WHERE address = decode(m.k, 'hex') ORDER BY chain_id LIMIT 1) lb ON true
     ORDER BY (SELECT SUM(balance) FROM holder_balances h WHERE h.addr = decode(m.k, 'hex')) DESC NULLS LAST, m.k`, params);
  const num = (k) => r.rows.reduce((s, x) => s + parseFloat(x[k] || 0), 0);
  const totals = {
    held_rize: num("held_rize"), buy_rize: num("buy_rize"), buy_usd: num("buy_usd"), sell_rize: num("sell_rize"), sell_usd: num("sell_usd"),
    cex_in_rize: num("cex_in_rize"), cex_in_usd: num("cex_in_usd"), cex_out_rize: num("cex_out_rize"), cex_out_usd: num("cex_out_usd"),
  };
  totals.net_rize = totals.buy_rize - totals.sell_rize; totals.net_usd = totals.buy_usd - totals.sell_usd;
  totals.cex_net_rize = totals.cex_out_rize - totals.cex_in_rize; totals.cex_net_usd = totals.cex_out_usd - totals.cex_in_usd;
  res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=120");
  return res.status(200).json({
    ok: true, cluster: { id: cl.cluster_id, name: cl.name, main: cl.main, members: cl.members, basis: cl.basis },
    totals, wallets: r.rows,
  });
}
