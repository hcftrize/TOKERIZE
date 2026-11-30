// GET /api/explorize/group?kind=cluster&id=0x…   or   ?kind=entity&name=Kraken      [&view=history]
// The RIZE chart (held + bonded) of a GROUP of wallets (a cluster or an entity): the same curve as a single wallet (wallet?view=history),
// added up over every address of the group. RIZE that moves between two addresses of the group nets out. One point per day, every chain
// together, rebuilt from the transfers. Same answer shape as the wallet history: { ok, approximate, points: [{ t, balance }] }.
const { query, fail } = require("./_db");
const { GOVERNANCE, HISTORY_SQL, balanceSeries } = require("./_bonds");
const { heavyQuery } = require("./_flows");
const { resolveParty } = require("./_party");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "method_not_allowed" });
  const q = req.query || {};
  const kind = String(q.kind || "").toLowerCase();
  try {
    let addrs = [];
    if (kind === "cluster") {
      const id = String(q.id || "").toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(id)) return res.status(400).json({ error: "bad_id" });
      const m = await query("SELECT wallet FROM cluster_wallets WHERE cluster_id = $1", [id]);
      addrs = m.rows.map((r) => Buffer.from(r.wallet));
    } else if (kind === "entity") {
      const name = String(q.name || "").trim();
      if (!name || name.length > 60) return res.status(400).json({ error: "bad_name" });
      const p = await resolveParty("entity:" + name);
      addrs = p && p.addrs ? p.addrs : [];
    } else return res.status(400).json({ error: "bad_kind" });
    if (!addrs.length) return res.status(404).json({ error: "not_found" });

    const [r, bn] = await Promise.all([
      heavyQuery(HISTORY_SQL, [addrs, GOVERNANCE]),
      query("SELECT COALESCE(SUM(bonded + queued), 0)::text AS n FROM bonds WHERE owner = ANY($1::bytea[])", [addrs]).catch(() => null),
    ]);
    const { approximate, bond_drift, points } = balanceSeries(r.rows, bn ? BigInt(bn.rows[0].n) : null);
    res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=60");
    return res.status(200).json({ ok: true, kind, addresses: addrs.length, approximate, bond_drift, points });
  } catch (err) { return fail(res, err); }
};
