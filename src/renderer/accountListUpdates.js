// Account list updates: where what the main process reports lands on the
// renderer's in-memory Account list. Callers hand over what main said (a
// refresh result, a League Client reading, a drag) and get back whether
// anything changed; they decide when to render (accountList.js).
//
// The list itself still lives in shared.js (`accounts` / setAccounts), since
// every view reads it.

import { accounts } from './shared.js';
import { sameDecayState } from './decay.js';

function findAccount(id) {
  return id ? accounts.find((a) => a.id === id) || null : null;
}

// A successful Riot API refresh (fetchAccountData's result) onto its Account.
export function applyAccountRefresh(id, result) {
  const account = findAccount(id);
  if (!account) return false;
  account.cache = result.data;
  account.sessionLP = result.sessionLP;
  account.goalProgress = result.goalProgress;
  account.netLpToday = result.netLpToday;
  account.playtimeToday = result.playtimeToday;
  account.decayState = result.decayState || null;
  account._error = null;
  return true;
}

// Same content, fetchedAt ignored: a newer read of the same values isn't
// saved by main, so it isn't a change here either.
function sameIgnoringFetchedAt(a, b) {
  const strip = (v) => (v && typeof v === 'object' ? { ...v, fetchedAt: undefined } : v || null);
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

// What the main process already saved from a League Client reading
// (lib/signedInReading.js), onto the in-memory copy. True when any card
// changed. Main's changed flags compare against the stored Accounts; the
// in-memory copy can be behind them (a poll saved before the first load
// returned), so a copy that differs is updated too.
export function applyLeagueClientReading(status) {
  if (!status) return false;
  let changed = false;
  const matched = findAccount(status.matchedAccountId);
  if (matched) {
    if (status.inventory && (status.inventoryChanged || !sameIgnoringFetchedAt(matched.inventory, status.inventory))) {
      matched.inventory = status.inventory;
      changed = true;
    }
    // Every new Loot read is saved (its age shows on the card), so fetchedAt counts.
    if (status.loot && (status.lootChanged || JSON.stringify(matched.loot || null) !== JSON.stringify(status.loot))) {
      matched.loot = status.loot;
      changed = true;
    }
    const decay = status.decayState || null;
    if (!sameDecayState(matched.decayState, decay)) {
      matched.decayState = decay;
      changed = true;
    }
  }
  const standingTarget = findAccount(status.standingAccountId);
  if (standingTarget && status.standing && (status.standingChanged || !sameIgnoringFetchedAt(standingTarget.standing, status.standing))) {
    standingTarget.standing = status.standing;
    changed = true;
  }
  return changed;
}

// Drag-and-drop: move one Account to where another sits. Returns the new
// order of ids to save, or null when the dragged Account isn't on the list.
export function moveAccount(draggedId, targetId) {
  const fromIdx = accounts.findIndex((a) => a.id === draggedId);
  if (fromIdx === -1) return null;
  const [moved] = accounts.splice(fromIdx, 1);
  const toIdx = accounts.findIndex((a) => a.id === targetId);
  accounts.splice(toIdx === -1 ? fromIdx : toIdx, 0, moved);
  return accounts.map((a) => a.id);
}
