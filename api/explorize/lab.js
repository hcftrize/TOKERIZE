// ONE Vercel function for the four analysis endpoints. The Hobby plan allows 12 functions per deployment, and every file of
// api/ that does not start with an underscore counts as one, so the endpoints below live in underscore files and share this door.
// vercel.json sends /api/explorize/(analysis|clusters|group|pnl) here with ?r=<name>; the pages keep calling the same URLs.
//   analysis  -> _analysis.js   the Analysis Dashboard leaderboard
//   clusters  -> _clusters.js   the Clusters tab and the page of one cluster
//   group     -> _group.js      the balance chart of a cluster or an entity
//   pnl       -> _pnl_api.js    the trading profit of a wallet or a cluster
const handlers = {
  analysis: require("./_analysis"),
  clusters: require("./_clusters"),
  group: require("./_group"),
  pnl: require("./_pnl_api"),
};

module.exports = async function handler(req, res) {
  const h = handlers[String((req.query || {}).r || "")];
  if (!h) return res.status(404).json({ error: "not_found" });
  return h(req, res);
};
