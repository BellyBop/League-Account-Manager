'use strict';

// ---------------------------------------------------------------------------
// Collective champion mastery widget: the N champions with the highest
// combined mastery points across all accounts. Deliberately separate from
// fetchAccountData: this is refreshed on its own slow schedule (weekly)
// rather than on every card refresh.
// ---------------------------------------------------------------------------

const { REGIONS } = require('../regions');
const { riotGet, delay } = require('./http');
const { getChampionCatalog, champIconUrl } = require('./dataDragon');

const MASTERY_TOP_N = 5;

// One call per account returns ALL of that account's champion masteries —
// cheaper than querying champion-by-champion, and lets us find whichever
// champions actually rank highest instead of guessing a fixed list upfront.
async function fetchAllChampionMasteries({ apiKey, puuid, region }) {
  const routing = REGIONS[region];
  if (!routing) return [];
  try {
    return await riotGet(
      `https://${routing.platform}.api.riotgames.com/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}`,
      apiKey
    );
  } catch (e) {
    // A 404 genuinely means no mastery data at all for this account — a
    // real "nothing to add." Anything else (rate limited, expired key,
    // network blip) must NOT be swallowed: it needs to fail the whole
    // computation so the caller keeps whatever it had cached rather than
    // overwriting good data with an incomplete result.
    if (e.message === 'NOT_FOUND') return [];
    throw e;
  }
}

/**
 * @param {object} opts { apiKey, accounts: [{ id, puuid, region }] }
 */
async function computeMasteryWidget({ apiKey, accounts }) {
  const { version, champions } = await getChampionCatalog();
  // Keyed by numeric champion id -> { name, key }. `key` is the URL-safe
  // Data Dragon id (e.g. "MonkeyKing" for Wukong, "Kaisa" for Kai'Sa) —
  // different from the display name for several champions, and it's what
  // champIconUrl actually needs; using the display name directly there
  // would silently 404 for every champion where the two differ.
  const championById = new Map(champions.map((c) => [c.id, c]));
  const usable = accounts.filter((a) => a.puuid && a.region);

  const totals = new Map(); // championId -> { total, perAccount: { accountId: points } }

  for (let i = 0; i < usable.length; i++) {
    const account = usable[i];
    // Space requests out — this runs right after (or during) a much
    // heavier per-account refresh cycle, so stay gentle on the rate limit.
    if (i > 0) await delay(600);

    const masteries = await fetchAllChampionMasteries({ apiKey, puuid: account.puuid, region: account.region });
    for (const m of masteries) {
      if (!totals.has(m.championId)) totals.set(m.championId, { total: 0, perAccount: {} });
      const entry = totals.get(m.championId);
      const points = m.championPoints || 0;
      entry.total += points;
      entry.perAccount[account.id] = points;
    }
  }

  const topChampions = [...totals.entries()]
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, MASTERY_TOP_N)
    .map(([championId, entry]) => {
      const champ = championById.get(championId);
      return {
        championId,
        championName: (champ && champ.name) || `Champion ${championId}`,
        championIcon: champ ? champIconUrl(version, champ.key) : null,
        total: entry.total,
        perAccount: entry.perAccount,
      };
    });

  // Tracked separately from perAccount membership: an account can legitimately
  // contribute 0 to every top champion (so it'd never appear in perAccount),
  // which is different from "this account was never queried."
  return { fetchedAt: Date.now(), topChampions, accountIds: usable.map((a) => a.id) };
}

module.exports = { computeMasteryWidget };
