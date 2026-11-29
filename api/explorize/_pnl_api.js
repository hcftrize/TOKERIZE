// GET /api/explorize/pnl?address=0x…   or   ?cluster=0x…(id)   [&price=0.0123]
// Is this wallet (or cluster) profitable when it trades RIZE? Whole history, never a period. See _pnl.js for the method.
// Answers { ok, known, trades, realized_usd, realized_rize, unrealized_usd, unrealized_rize, price } (figures as strings; null = unknown).
const { query, fail, parseAddress } = require("./_db");
const { loadStates, result, lastPrice, pack } = require("./_pnl");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "method_not_allowed" });
  const q = req.query || {};
  try {
    let wallets;
    if (q.cluster != null && q.cluster !== "") {
      const id = String(q.cluster).toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(id)) return res.status(400).json({ error: "bad_cluster" });
      const m = await query("SELECT wallet FROM cluster_wallets WHERE cluster_id = $1", [id]);
      if (!m.rows.length) return res.status(404).json({ error: "not_found" });
      wallets = m.rows.map((r) => Buffer.from(r.wallet));
    } else {
      const a = parseAddress(q.address);
      if (!a) return res.status(400).json({ error: "bad_address" });
      wallets = [a];
    }
    let P = q.price && /^\d{1,9}(\.\d{1,12})?$/.test(String(q.price)) && Number(q.price) > 0 ? Number(q.price) : null;
    if (!P) P = await lastPrice();
    const st = (await loadStates(new Map([["x", wallets]]))).get("x");
    res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=60");
    return res.status(200).json({ ok: true, ...pack(result(st, P)), price: P });
  } catch (err) {
    if (err && err.code === "42P01" && /cluster_wallets/.test(String(err.message))) return res.status(404).json({ error: "not_found" });
    return fail(res, err);
  }
};
