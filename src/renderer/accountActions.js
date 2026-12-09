// ---------------------------------------------------------------------------
// What the buttons on an Account do: refresh one or all from the Riot API,
// sign in through the Riot Client, copy the saved password, and delete with
// a short Undo.
//
// Interface: refreshOne(id), refreshAll(), signInAccount(id, btn),
// copyAccountPassword(id, btn), deleteAccount(id), undoDelete().
// ---------------------------------------------------------------------------

import {
  el, accounts, friendlyError, keyFormatInvalid, setAccounts, setKeyKnownGood, settings,
  signedInAccountStatus, entryActions,
} from './shared.js';
import { render } from './accountList.js';
import { syncMastery } from './mastery.js';
import { applyRefreshedRecord, applyFilledRecords } from './dailyData.js';

export async function refreshOne(id) {
  const account = accounts.find((a) => a.id === id);
  if (!account) return;
  if (keyFormatInvalid()) {
    account._error = 'EXPIRED_KEY';
    render();
    return;
  }
  account._loading = true;
  account._error = null;
  render();

  const result = await window.api.fetchAccountData(id);
  account._loading = false;
  if (result.ok) {
    account.cache = result.data;
    account.sessionLP = result.sessionLP;
    account.goalProgress = result.goalProgress;
    account.netLpToday = result.netLpToday;
    account.playtimeToday = result.playtimeToday;
    account.decayState = result.decayState || null;
    applyRefreshedRecord(id, result.dailyRecord);
    applyFilledRecords(id, result.rankFilled);
    // The main process may have just learned a Ranked 5s queue ID — pick it
    // up now rather than at the next launch (labels/dimming in Last 5 games).
    if (Array.isArray(result.fivesQueueIds)) settings.fivesQueueIds = result.fivesQueueIds;
    account._error = null;
    // A success is proof the key is live — this alone drops the banner (see
    // keyLooksMissing), so stale per-account "expired" errors elsewhere no
    // longer need clearing.
    setKeyKnownGood(true);
  } else {
    account._error = result.error;
    if (result.error === 'EXPIRED_KEY' || result.error === 'NO_KEY') setKeyKnownGood(false);
  }
  render();

  // The ↻ button should also pull this account's BE / champs / skins if it's
  // the one signed in on this PC — that data comes from the League Client, not
  // the Riot API, so the normal fetch above never touches it. Not awaited: it
  // can chain several slow LCU probes and refreshOne has nothing to do with
  // the result (the inventory-mirror in refreshSignedInAccount re-renders).
  if (signedInAccountStatus && signedInAccountStatus.matchedAccountId === id) {
    entryActions.refreshSignedInAccount(true);
  }
}

// Guards against two refreshAll() runs overlapping (e.g. the on-launch
// refresh still working through accounts when the user hits "Refresh all" or
// Ctrl+R) — without this, both loops fetch the same accounts concurrently,
// which doubles up on the rate limit and races on saving accounts.json,
// where whichever IPC call finishes last silently wins over the other.
let refreshAllInProgress = false;
// Set when refreshAll() is asked to run while one's already going. Rather than
// silently dropping that request (which is how pasting a fresh key mid-refresh
// used to leave every already-processed card stuck on its stale EXPIRED_KEY
// error until the user manually hit "Refresh all" again), the in-flight loop
// picks this up and does one more full pass — this time with the new key.
let refreshAllQueued = false;

export async function refreshAll() {
  if (refreshAllInProgress) {
    refreshAllQueued = true;
    return;
  }
  refreshAllInProgress = true;
  try {
    do {
      refreshAllQueued = false;
      render(); // show cached data immediately
      for (const account of accounts) {
        // Sequential to stay comfortably under the dev-key rate limit.
        await refreshOne(account.id);
      }
      // One check for the whole batch (not per-account), so the rate limit
      // isn't hammered.
      await syncMastery();
    } while (refreshAllQueued);
  } finally {
    refreshAllInProgress = false;
  }
}

export async function signInAccount(id, btn) {
  const account = accounts.find((a) => a.id === id);
  if (!account) return;
  if (!account.loginUsername) {
    alert('Add a Riot Account ID (login username) under ✎ Edit first — that\'s what gets copied for sign-in.');
    return;
  }

  await window.api.copyToClipboard(account.loginUsername);
  const result = await window.api.launchRiotClient();

  if (btn) {
    const original = btn.textContent;
    btn.textContent = result.ok ? '✓' : '⚠';
    setTimeout(() => { btn.textContent = original; }, 1500);
  }

  if (!result.ok) {
    alert(
      result.error === 'CLIENT_NOT_FOUND'
        ? 'Username copied to clipboard, but the Riot Client wasn\'t found automatically. Open it yourself and paste your username.'
        : `Username copied to clipboard, but launching the Riot Client failed: ${result.error}`
    );
  }
}

// Decryption and the clipboard write both happen in the main process (see
// accounts:copyPassword) — the plaintext password is never sent down to
// this renderer at all, it just lands directly on the OS clipboard for a
// manual paste into the Riot Client's password field.
export async function copyAccountPassword(id, btn) {
  const result = await window.api.copyAccountPassword(id);

  if (btn) {
    const original = btn.textContent;
    btn.textContent = result.ok ? '✓' : '⚠';
    setTimeout(() => { btn.textContent = original; }, 1500);
  }

  if (!result.ok && result.error !== 'NO_PASSWORD') {
    alert(`Couldn't copy the saved password: ${result.error}`);
  }
}

const UNDO_WINDOW_MS = 8000;
let pendingUndo = null; // { account, index, timeoutId }

export async function deleteAccount(id) {
  const index = accounts.findIndex((a) => a.id === id);
  if (index === -1) return;
  const account = accounts[index];

  // Only one undo slot — a prior pending delete just becomes permanent.
  if (pendingUndo) clearTimeout(pendingUndo.timeoutId);

  setAccounts(await window.api.deleteAccount(id));
  render();

  const timeoutId = setTimeout(() => {
    pendingUndo = null;
    el('undoToast').classList.add('hidden');
  }, UNDO_WINDOW_MS);
  pendingUndo = { account, index, timeoutId };

  const name = account.accountType || account.riotId || 'Account';
  el('undoToastText').textContent = `${name} deleted.`;
  el('undoToast').classList.remove('hidden');
}

export async function undoDelete() {
  if (!pendingUndo) return;
  clearTimeout(pendingUndo.timeoutId);
  const { account, index } = pendingUndo;
  pendingUndo = null;
  el('undoToast').classList.add('hidden');

  // The main process refuses an Undo that would duplicate an Account added
  // since the delete, or one that arrives after the undo window has closed;
  // either way the deleted Account stays deleted.
  const result = await window.api.restoreAccount(account, index);
  if (!result || !result.ok) {
    alert(`Couldn't undo: ${friendlyError(result && result.error)}`);
    return;
  }
  setAccounts(result.accounts);
  render();
}
