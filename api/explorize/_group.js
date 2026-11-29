// GET /api/explorize/group?kind=cluster&id=0x…   or   ?kind=entity&name=Kraken      [&view=history]
// The RIZE balance chart of a GROUP of wallets (a cluster or an entity): the same curve as a single wallet (wallet?view=history), added
// up over every address of the group. RIZE that moves between two addresses of the group nets out. One point per day, every chain
// together, rebuilt from the transfers. Same answer shape as the wallet history: { ok, approximate, points: [{ t, balance }] }.
const { query, fail, formatUnits } = require("./_db");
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

    const r = await heavyQuery(
      `SELECT to_char(date_trunc('day', block_time AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS d,
              (COALESCE(SUM(amount) FILTER (WHERE to_addr = ANY($1::bytea[])), 0)
               - COALESCE(SUM(amount) FILTER (WHERE from_addr = ANY($1::bytea[])), 0))::text AS net
         FROM transfers WHERE from_addr = ANY($1::bytea[]) OR to_addr = ANY($1::bytea[])
        GROUP BY 1 ORDER BY 1`, [addrs]);
    const points = [];
    let approximate = false;
    if (r.rows.length) {
      const DAY = 86400000;
      const start = Date.parse(r.rows[0].d + "T00:00:00Z");
      const today = Math.floor(Date.now() / DAY) * DAY;
      const net = new Map(r.rows.map((x) => [x.d, BigInt(x.net)]));
      let acc = 0n, floor = 0n;
      const raw = [];
      for (let t = start; t <= Math.max(today, start); t += DAY) {
        const key = new Date(t).toISOString().slice(0, 10);
        acc += net.get(key) || 0n;
        if (acc < floor) floor = acc;
        raw.push([key, acc]);
      }
      approximate = floor < 0n;
      for (const [key, v] of raw) points.push({ t: key, balance: formatUnits(v - floor) });
    }
    res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=60");
    return res.status(200).json({ ok: true, kind, addresses: addrs.length, approximate, points });
  } catch (err) { return fail(res, err); }
};
