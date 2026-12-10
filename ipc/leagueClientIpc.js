'use strict';

const { ipcMain } = require('electron');
const channels = require('../ipcChannels');
const { getCurrentSummoner } = require('../lib/leagueClient');
const { getAccounts, saveAccounts, getSettings } = require('../lib/store');
const { recordCapturedGame } = require('../lib/dailyRecords');
const { loadMatchCache } = require('../lib/matchCache');
const { sameLoot } = require('../lib/loot');
const { decayToStore, decayState } = require('../lib/decay');
const { signedInLookup, findSignedInAccount } = require('../lib/accountIdentity');
const { isLivePhase, resetLiveGameCache } = require('../lib/liveGame');
const { getDDragonVersion, getChampionIdSet, profileIconUrl } = require('../lib/riotApi');

// Content-equality for a persisted inventory (ignores fetchedAt) — used to skip
// rewriting accounts.json on every poll when nothing actually changed.
function sameInventory(a, b) {
  if (!a || !b) return a === b;
  return (
    a.blueEssence === b.blueEssence &&
    a.riotPoints === b.riotPoints &&
    a.championsOwned === b.championsOwned &&
    a.championsTotal === b.championsTotal &&
    Boolean(a.skinsLoaded) === Boolean(b.skinsLoaded) &&
    (a.ownedSkins ? a.ownedSkins.length : 0) === (b.ownedSkins ? b.ownedSkins.length : 0)
  );
}

// Content-equality for a persisted standing (ignores fetchedAt).
function sameStanding(a, b) {
  if (!a || !b) return a === b;
  return (
    a.honorLevel === b.honorLevel &&
    a.honorCheckpoint === b.honorCheckpoint &&
    a.rewardsLocked === b.rewardsLocked &&
    JSON.stringify(a.restrictions || []) === JSON.stringify(b.restrictions || [])
  );
}

// Honor level + active suspensions / chat restrictions (see
// getAccountStanding in lib/leagueClient/standing.js), persisted onto whichever
// tracked card has that puuid so the warning still shows once the client is
// closed. Honor is only readable while League is open, so a Riot-Client-only
// read (League closed / account suspended) keeps the last known honor.
// `region` is the client's Region (null when unknown), used to pick between
// Accounts tracking the same Riot ID on different Regions.
// Returns { accountId, standing } for the renderer, or null.
function persistStanding(standing, fallbackAccount, region) {
  if (!standing || !standing.puuid) return null;
  const accounts = getAccounts();
  // Same matching order as the signed-in widget below: puuid, then the
  // caller's already-matched card, then the Riot ID (the usual case — the
  // client's raw puuid differs from the API-key-scoped one cards cache).
  const target =
    findSignedInAccount(accounts, { puuid: standing.puuid }) ||
    (fallbackAccount ? accounts.find((a) => a.id === fallbackAccount.id) : null) ||
    findSignedInAccount(accounts, { riotId: standing.riotId, region });
  if (!target) return null;
  const previous = target.standing || {};
  const next = {
    honorLevel: standing.honorLevel != null ? standing.honorLevel : (previous.honorLevel ?? null),
    honorCheckpoint: standing.honorLevel != null ? standing.honorCheckpoint : (previous.honorCheckpoint ?? null),
    rewardsLocked: standing.honorLevel != null ? standing.rewardsLocked : (previous.rewardsLocked ?? null),
    // An unreadable restriction list is "unknown", not "clean" — keep the
    // last known one rather than silently clearing a ban warning.
    restrictions: standing.restrictionsKnown ? standing.restrictions : (previous.restrictions || []),
    fetchedAt: standing.fetchedAt,
  };
  if (!sameStanding(previous, next)) {
    target.standing = next;
    saveAccounts(accounts);
  }
  return { accountId: target.id, standing: next };
}

function registerLeagueClientIpc() {
  ipcMain.handle(channels.LEAGUE_CLIENT_STATUS, async (_e, opts) => {
    const summoner = await getCurrentSummoner(opts && opts.forceInventory);
    // Out of champ select / a game: forget the last live game, so the next
    // game always starts from a fresh lookup (see lib/liveGame.js).
    if (!isLivePhase(summoner.phase)) resetLiveGameCache();
    if (!summoner.signedIn) {
      // Signed out of League there is no client Region to read, so with one
      // Riot ID on two Regions the standing is saved to neither (null).
      const standingInfo = persistStanding(summoner.standing, null, null);
      return {
        signedIn: false,
        gameJustEnded: summoner.gameJustEnded || false,
        standing: standingInfo ? standingInfo.standing : null,
        standingAccountId: standingInfo ? standingInfo.accountId : null,
      };
    }

    // Cross-reference against tracked accounts, so the widget can show which
    // of your cards (if any) this is, rather than just a name. Prefer puuid
    // (authoritative), but fall back to matching the Riot ID string — an
    // account that hasn't been successfully refreshed yet (stale/missing
    // cache, e.g. from an expired key) has no puuid to compare against, and
    // would otherwise never match even though it's clearly one of yours.
    // With one Riot ID tracked on two Regions, the client's Region decides;
    // unknown Region -> no match, so nothing is saved to the wrong Account.
    const lookup = signedInLookup(summoner);
    const { region } = lookup;
    const matched = findSignedInAccount(getAccounts(), lookup);

    let profileIcon = null;
    if (summoner.profileIconId != null) {
      try {
        const version = await getDDragonVersion();
        profileIcon = profileIconUrl(version, summoner.profileIconId);
      } catch (e) {
        // Non-fatal — the widget just shows no icon.
      }
    }

    const standingInfo = persistStanding(summoner.standing, matched, region);

    // Blue Essence / RP / champions owned — only knowable from the local
    // client, so it's only ever for the signed-in account. The client's owned
    // list is intersected with Data Dragon's real champion roster here (so
    // "owned" can't exceed "total"), then persisted onto the matched card so it
    // still shows after the client closes.
    let inventory = summoner.inventory || null;
    if (inventory) {
      // The client reports a list it couldn't read yet as null (e.g. right
      // after sign-in only the wallet has loaded). That's "unknown", not
      // "owns nothing" — keep whatever this account had stored instead of
      // saving empty lists over a complete collection.
      const previous = (matched && matched.inventory) || {};
      const hadChampList = Array.isArray(inventory.ownedChampionIds);
      const hadSkinList = Array.isArray(inventory.ownedSkins);
      const prevHadChamps = previous.championsOwned != null && Array.isArray(previous.ownedChampionIds);
      let championsTotal = null;
      let ownedChampionIds = hadChampList ? inventory.ownedChampionIds : [];
      try {
        const validIds = await getChampionIdSet();
        championsTotal = validIds.size;
        // Keep only IDs that map to a real champion, and dedupe — the client's
        // list can carry stale/removed IDs and repeats (that's how it reported
        // 236 "owned" against a ~170-champion roster).
        ownedChampionIds = [...new Set(ownedChampionIds.filter((id) => validIds.has(id)))];
      } catch (e) {
        // Data Dragon unreachable — keep the raw client list as-is.
      }
      // The same skin can come back more than once; keep one per id.
      const ownedSkins = hadSkinList
        ? [...new Map(inventory.ownedSkins.filter((s) => s && s.id != null).map((s) => [s.id, s])).values()]
        : (Array.isArray(previous.ownedSkins) ? previous.ownedSkins : []);
      inventory = {
        blueEssence: inventory.blueEssence,
        riotPoints: inventory.riotPoints,
        championsOwned: hadChampList ? ownedChampionIds.length : (prevHadChamps ? previous.championsOwned : null),
        // An old total is only reused alongside the old list it was computed
        // for — paired with a fresh, unfiltered list (Data Dragon down) it
        // could show more owned than total.
        championsTotal: championsTotal != null ? championsTotal : (!hadChampList && previous.championsTotal != null ? previous.championsTotal : null),
        ownedChampionIds: hadChampList ? ownedChampionIds : (prevHadChamps ? previous.ownedChampionIds : []),
        ownedSkins,
        // Lets Find tell "owns no skins" from "skins never loaded".
        skinsLoaded: hadSkinList || previous.skinsLoaded === true,
        fetchedAt: inventory.fetchedAt,
      };
    }

    // Loot rides on the client's inventory read but is stored on its own
    // (account.loot), so it can travel in backups while the inventory doesn't.
    // A read without Loot (failed) keeps whatever was stored. Every new read is
    // saved, even with the same counts, so the card's age says how old the
    // data is; the client's cached read (same fetchedAt) writes nothing.
    const freshLoot = (summoner.inventory && summoner.inventory.loot) || null;
    const lootChanged = Boolean(matched && freshLoot && !(sameLoot(matched.loot, freshLoot) && matched.loot.fetchedAt === freshLoot.fetchedAt));
    const loot = freshLoot || (matched && matched.loot) || null;

    // Days Until Decay (Diamond+ only; see lib/decay.js), stored with the
    // newest Solo/Duo game this Account's match history knew of, so a later
    // game can mark it stale. No reading keeps the stored one; an unchanged
    // reading on the same local day writes nothing.
    const newDecay = matched && summoner.decay ? decayToStore(matched, summoner.decay) : null;

    // Persist inventory + any just-happened per-game LP change onto the matched
    // account, in ONE write. This handler runs on every 15s poll, so: (a) only
    // write when something actually changed, and (b) re-read the accounts file
    // immediately before writing and patch just this account — a card refresh
    // (riot:fetch) may have rewritten accounts.json since we read it above, and
    // a blind save of our stale copy would clobber its fresh `cache`.
    const lpDelta = summoner.lpDelta && matched ? summoner.lpDelta : null;
    let capturedDays = null;
    if (matched && (lpDelta || lootChanged || newDecay || (inventory && !sameInventory(matched.inventory, inventory)))) {
      const fresh = getAccounts();
      const target = fresh.find((a) => a.id === matched.id);
      if (target) {
        if (inventory) target.inventory = inventory;
        if (lootChanged) target.loot = freshLoot;
        if (newDecay) target.decay = newDecay;
        if (lpDelta) {
          try {
            capturedDays = recordCapturedGame(target, lpDelta, loadMatchCache(), getSettings().fivesQueueIds || []);
          } catch (e) {
            // The LP Log entry is in; the next refresh folds it into the
            // Daily Record instead.
            console.warn('[dailyRecords] capture fold failed:', e && e.message);
          }
        }
        saveAccounts(fresh);
      }
    }

    return {
      signedIn: true,
      ign: summoner.gameName && summoner.tagLine ? `${summoner.gameName}#${summoner.tagLine}` : (summoner.gameName || 'Unknown'),
      summonerLevel: summoner.summonerLevel,
      profileIcon,
      matchedAccountId: matched ? matched.id : null,
      matchedAccountType: matched ? matched.accountType : null,
      inventory,
      loot,
      // The matched Account's Decay state with any new reading (see
      // lib/decay.js); the renderer mirrors it onto the card.
      decayState: matched ? decayState({ ...matched, decay: newDecay || matched.decay }, Date.now()) : null,
      standing: standingInfo ? standingInfo.standing : null,
      standingAccountId: standingInfo ? standingInfo.accountId : null,
      gameJustEnded: summoner.gameJustEnded,
      lpDelta: summoner.lpDelta,
      // The Daily Record days the capture changed ({ [dayKey]: record }), for
      // the matched Account.
      dailyRecordDays: capturedDays,
      phase: typeof summoner.phase === 'string' ? summoner.phase : null,
    };
  });
}

module.exports = { registerLeagueClientIpc };
