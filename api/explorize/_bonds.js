// Shared helpers for governance bonds (read from the `bonds` table written by the holders job).
// The leading underscore keeps Vercel from exposing this file as an endpoint.
const { query, formatUnits } = require("./_db");

// bonds of the given owners (Buffer[]), oldest id first
async function loadBonds(owners) {
  if (!owners.length) return [];
  const r = await query(
    `SELECT nft_id, encode(owner, 'hex') AS owner_hex, bonded::text AS bonded, queued::text AS queued,
            vested_locked::text AS vested_locked, release_queue, vesting
       FROM bonds WHERE owner = ANY($1::bytea[]) ORDER BY nft_id`, [owners]);
  return r.rows;
}

// One bond row -> the shape the page uses. `nowSec` decides, entry by entry, whether a release is waiting
// (the 7-day unbonding delay is still running) or ready ("releasable": the delay is over, not yet claimed).
function shapeBond(row, nowSec) {
  const queue = (Array.isArray(row.release_queue) ? row.release_queue : []).map((e) => ({
    amount: formatUnits(e.amount),
    time: Number(e.time),
    ready: Number(e.time) <= nowSec,
    _raw: BigInt(e.amount),
  }));
  let vesting = null;
  if (row.vesting && BigInt(row.vested_locked) > 0n) {
    const v = row.vesting;
    const start = Number(v.start), cliff = Number(v.cliff), dur = Number(v.vesting);
    vesting = {
      amount: formatUnits(v.amount),               // total amount of the schedule
      locked: formatUnits(row.vested_locked),      // still locked now (part of the bonded amount)
      start,
      cliff_end: start + cliff,                    // nothing unlocks before this
      end: start + cliff + dur,                    // everything is unlocked from here, linearly in between
      initiator: v.initiator || null,
    };
  }
  return {
    id: row.nft_id,
    bonded: formatUnits(row.bonded),
    queued: formatUnits(row.queued),
    queue: queue.map(({ _raw, ...e }) => e),
    vesting,
    _queue: queue,
  };
}

// All bonds of ONE owner -> totals + pending-release summary
function summarize(rows, nowSec) {
  let bonded = 0n, queued = 0n, vestedLocked = 0n, waiting = 0n, ready = 0n, nextRelease = null;
  const bonds = rows.map((row) => {
    const b = shapeBond(row, nowSec);
    bonded += BigInt(row.bonded);
    queued += BigInt(row.queued);
    vestedLocked += BigInt(row.vested_locked);
    for (const e of b._queue) {
      if (e.ready) ready += e._raw;
      else {
        waiting += e._raw;
        if (nextRelease == null || e.time < nextRelease) nextRelease = e.time;
      }
    }
    delete b._queue;
    return b;
  });
  return {
    bond_count: bonds.length,
    bonded_active: formatUnits(bonded),
    queued: formatUnits(queued),
    locked: formatUnits(bonded + queued),          // everything the wallet still has inside the contract
    vested_locked: formatUnits(vestedLocked),
    has_vesting: vestedLocked > 0n,
    pending: { waiting: formatUnits(waiting), ready: formatUnits(ready), next_release: nextRelease },
    bonds,
  };
}

// ---- balance chart "held + bonded" (one wallet, or all the wallets of a cluster / an entity) ------------------------------------
// Bonding RIZE is a plain transfer from the wallet to the GovernanceBonding contract, and releasing it is a transfer back. So the
// curve of "held + bonded" is simply the net of every transfer EXCEPT those with the governance contract: bonding does not make
// the total move. One point per day, from the first day to today, every chain together.
const GOVERNANCE = Buffer.from("5a134098bdbeb05da9eac35439c5624547ed26ee", "hex");
const HISTORY_SQL = `SELECT to_char(date_trunc('day', block_time AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS d,
       (COALESCE(SUM(amount) FILTER (WHERE to_addr = ANY($1::bytea[]) AND from_addr <> $2::bytea), 0)
        - COALESCE(SUM(amount) FILTER (WHERE from_addr = ANY($1::bytea[]) AND to_addr <> $2::bytea), 0))::text AS net,
       (COALESCE(SUM(amount) FILTER (WHERE from_addr = ANY($1::bytea[]) AND to_addr = $2::bytea), 0)
        - COALESCE(SUM(amount) FILTER (WHERE to_addr = ANY($1::bytea[]) AND from_addr = $2::bytea), 0))::text AS gov
  FROM transfers WHERE from_addr = ANY($1::bytea[]) OR to_addr = ANY($1::bytea[])
 GROUP BY 1 ORDER BY 1`;

// day-by-day accumulation shared by both ways of building the curve: rows [{ d, net, held?, bond? }] -> { points, floor }.
// net = the day's change of held + bonded; held / bond = the same change split in its two parts (when known), so the chart can show
// the balance only or the bonded only. floor < 0: the curve was lifted so it never shows a negative balance.
function accumulate(rows) {
  const points = [];
  let floor = 0n;
  if (rows.length) {
    const DAY = 86400000;
    const start = Date.parse(rows[0].d + "T00:00:00Z");
    const today = Math.floor(Date.now() / DAY) * DAY;
    const by = new Map(rows.map((x) => [x.d, x]));
    const split = rows[0].held !== undefined;
    let acc = 0n, h = 0n, bd = 0n;
    const raw = [];
    for (let t = start; t <= Math.max(today, start); t += DAY) {
      const key = new Date(t).toISOString().slice(0, 10);
      const x = by.get(key);
      if (x) { acc += BigInt(x.net); if (split) { h += BigInt(x.held); bd += BigInt(x.bond); } }
      if (acc < floor) floor = acc;
      raw.push([key, acc, h, bd]);
    }
    const pos = (v) => (v < 0n ? 0n : v);
    for (const [key, v, hv, bv] of raw) {
      const pt = { t: key, balance: formatUnits(v - floor) };
      if (split) { pt.held = formatUnits(pos(hv)); pt.bonded = formatUnits(pos(bv)); }
      points.push(pt);
    }
  }
  return { points, floor };
}

// LEGACY curve (used until the bond flows have been read): rows of HISTORY_SQL + what the bonds table says is bonded now (BigInt, or null
// when unknown) -> { approximate, bond_drift, points }. It assumes every bond is paid and released by its own wallet.
function balanceSeries(rows, bondedNow) {
  let drift = false;
  if (rows.length) {
    let gov = 0n;
    for (const x of rows) gov += BigInt(x.gov);
    // the transfers say `gov` RIZE went into the contract; if the contract says something else is bonded for this wallet, some of it was
    // bonded by or for another wallet (vesting, a bond sent as an NFT): the curve is then only an estimate
    if (bondedNow != null) {
      const diff = bondedNow > gov ? bondedNow - gov : gov - bondedNow, tol = 10n ** 18n + (gov > 0n ? gov / 1000n : 0n);
      drift = diff > tol;
    }
  }
  // legacy split: the bonded part is what went into the contract (gov), the rest is held
  const { points, floor } = accumulate(rows.map((x) => ({ d: x.d, net: x.net, held: (BigInt(x.net) - BigInt(x.gov)).toString(), bond: x.gov })));
  return { approximate: floor < 0n || drift, bond_drift: drift, points };
}

// ---- exact curve: RIZE held (every transfer, the governance contract included) + the bond flows of the wallets (see EXPLORIZE
// indexer/bond_flows.py): bonds count for their OWNER, whoever paid for them, and a release counts when it leaves the contract.
const FLOW_HISTORY_SQL = `WITH h AS (
    SELECT date_trunc('day', block_time AT TIME ZONE 'UTC') AS d,
           COALESCE(SUM(amount) FILTER (WHERE to_addr = ANY($1::bytea[])), 0) - COALESCE(SUM(amount) FILTER (WHERE from_addr = ANY($1::bytea[])), 0) AS net
      FROM transfers WHERE from_addr = ANY($1::bytea[]) OR to_addr = ANY($1::bytea[]) GROUP BY 1),
  f AS (
    SELECT date_trunc('day', block_time AT TIME ZONE 'UTC') AS d, SUM(delta) AS net FROM bond_flows WHERE owner = ANY($1::bytea[]) GROUP BY 1)
  SELECT to_char(COALESCE(h.d, f.d), 'YYYY-MM-DD') AS d, (COALESCE(h.net, 0) + COALESCE(f.net, 0))::text AS net,
         COALESCE(h.net, 0)::text AS held, COALESCE(f.net, 0)::text AS bond
    FROM h FULL JOIN f ON f.d = h.d ORDER BY 1`;

// The "held + bonded" curve of a list of addresses (one wallet, or all the wallets of a cluster / an entity).
// `run(sql, params)` runs a read-only query. Exact once the bond flows are fully read; the legacy estimate before that.
// -> { approximate, bond_drift, points }: approximate = the curve had to be lifted, or a bond of these wallets does not match the contract.
async function historySeries(addrs, run) {
  let ready = false;
  try {
    const s = await run("SELECT complete FROM bond_flows_state WHERE id = 1", []);
    ready = !!(s.rows[0] && s.rows[0].complete);
  } catch (_) { ready = false; }                 // table not created yet: the indexer has not run the new version
  if (ready) {
    const [r, d] = await Promise.all([
      run(FLOW_HISTORY_SQL, [addrs]),
      run("SELECT 1 FROM bond_flow_diffs WHERE owner = ANY($1::bytea[]) LIMIT 1", [addrs]).catch(() => null),
    ]);
    const mismatch = !!(d && d.rows.length);
    const { points, floor } = accumulate(r.rows);
    return { approximate: floor < 0n || mismatch, bond_drift: mismatch, exact: floor >= 0n && !mismatch, points };
  }
  const [r, b] = await Promise.all([
    run(HISTORY_SQL, [addrs, GOVERNANCE]),
    run("SELECT COALESCE(SUM(bonded + queued), 0)::text AS n FROM bonds WHERE owner = ANY($1::bytea[])", [addrs]).catch(() => null),   // no bonds table yet: unknown
  ]);
  return balanceSeries(r.rows, b ? BigInt(b.rows[0].n) : null);
}

module.exports = { loadBonds, shapeBond, summarize, GOVERNANCE, HISTORY_SQL, FLOW_HISTORY_SQL, balanceSeries, historySeries };
