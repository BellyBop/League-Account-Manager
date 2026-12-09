'use strict';

const { ipcMain, clipboard } = require('electron');
const channels = require('../ipcChannels');
const { getSettings, getAccounts, saveAccounts } = require('../lib/store');
const { isKnownRegion } = require('../lib/regions');
const { normalizeTags } = require('../lib/tags');
const { isKnownTier, isKnownDivision } = require('../lib/rank');
const { setAccountGoal, clearAccountGoal, computeGoalProgress } = require('../lib/goals');
const { computeNetLpToday } = require('../lib/lpLog');
const { encryptPassword, decryptPassword, sanitizeAccount } = require('../lib/accountSecrets');
const { identityKey, identityRefusal, duplicateRefusal } = require('../lib/accountIdentity');
const { DEFAULT_ACCOUNT_TYPE } = require('../lib/constants');
const { decayState } = require('../lib/decay');
const { assignColorSlots } = require('../lib/accountColors');

const CLIPBOARD_CLEAR_DELAY_MS = 30 * 1000;
const UNDO_DELETE_WINDOW_MS = 60 * 1000;

// The renderer is treated as untrusted input: only these fields can be set
// through accounts:add / accounts:update, and only as the right type. Both
// answer { ok: true, accounts } or, when refused, { ok: false, error }.
// Everything else on an account (cache, encryptedPassword, lpLog, id, ...)
// is owned by the main process and changed only through its own handler.
const EDITABLE_STRING_FIELDS = ['accountType', 'riotId', 'email', 'loginUsername', 'notes'];
const MAX_FIELD_LENGTH = { notes: 20000, default: 200 };

function cleanAccountChanges(changes) {
  const clean = {};
  if (!changes || typeof changes !== 'object') return clean;
  for (const key of EDITABLE_STRING_FIELDS) {
    if (typeof changes[key] === 'string') {
      clean[key] = changes[key].slice(0, MAX_FIELD_LENGTH[key] || MAX_FIELD_LENGTH.default);
    }
  }
  if (isKnownRegion(changes.region)) clean.region = changes.region;
  if (typeof changes.favorite === 'boolean') clean.favorite = changes.favorite;
  if (Array.isArray(changes.tags)) clean.tags = normalizeTags(changes.tags);
  // Per-Account view state: whether the card's Rank history section is open.
  if (changes.ui && typeof changes.ui === 'object' && typeof changes.ui.historyOpen === 'boolean') {
    clean.ui = { historyOpen: changes.ui.historyOpen };
  }
  return clean;
}

// Deleted accounts are held here (full stored object, password included) for
// a short while so Undo can put back exactly what was deleted — the renderer
// only ever sees sanitized copies, so it can't supply that itself.
const recentlyDeleted = new Map(); // id -> { account, index, timer }

// The password most recently copied, so quitting the app can still clear it
// from the clipboard if the 30s auto-clear hasn't fired yet.
let pendingClipboardPassword = null;

// What the renderer gets for an Account: no password blob (sanitizeAccount),
// plus its Decay state as of now (lib/decay.js), which the card shows as is.
function accountForRenderer(account) {
  return { ...sanitizeAccount(account), decayState: decayState(account, Date.now()) };
}

function clearCopiedPassword() {
  if (pendingClipboardPassword && clipboard.readText() === pendingClipboardPassword) clipboard.clear();
  pendingClipboardPassword = null;
}

function registerAccountsIpc() {
  // netLpToday is otherwise only recomputed inside recordLpDelta, i.e. when a
  // game just ended — so on a day with no games yet it would keep showing
  // yesterday's stale total instead of resetting. Recompute it fresh from
  // the log (which is already date-filtered) on every fetch instead.
  //
  // accountForRenderer strips each account's encrypted password blob before it
  // reaches the renderer — every handler below that returns account data
  // does the same, so the ciphertext never leaves the main process.
  ipcMain.handle(channels.ACCOUNTS_GET, () => {
    const accounts = getAccounts();
    // Lists saved before colour slots existed (or restored without them) get
    // them here, once, in list order, so today's colours don't change.
    if (assignColorSlots(accounts)) saveAccounts(accounts);
    for (const account of accounts) {
      account.netLpToday = computeNetLpToday(account);
    }
    return accounts.map(accountForRenderer);
  });

  ipcMain.handle(channels.ACCOUNTS_ADD, (_e, account) => {
    const accounts = getAccounts();
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const fields = cleanAccountChanges(account);
    const added = {
      id,
      accountType: fields.accountType || DEFAULT_ACCOUNT_TYPE,
      riotId: fields.riotId || '',
      region: fields.region || getSettings().defaultRegion || 'oce',
      email: fields.email || '',
      loginUsername: fields.loginUsername || '',
      notes: fields.notes || '',
      tags: fields.tags || [],
      cache: null,
    };
    const refusal = identityRefusal(accounts, added);
    if (refusal) return { ok: false, error: refusal };
    accounts.push(added);
    assignColorSlots(accounts);
    saveAccounts(accounts);
    return { ok: true, accounts: accounts.map(accountForRenderer) };
  });

  ipcMain.handle(channels.ACCOUNTS_UPDATE, (_e, { id, changes } = {}) => {
    const accounts = getAccounts();
    const idx = accounts.findIndex((a) => a.id === id);
    const clean = cleanAccountChanges(changes);
    if (idx !== -1 && Object.keys(clean).length) {
      const merged = { ...accounts[idx], ...clean };
      if (clean.ui) merged.ui = { ...(accounts[idx].ui || {}), ...clean.ui };
      // An edit that keeps the Identity Key is never refused as a duplicate,
      // so Accounts already stored as duplicates stay editable. The empty
      // Riot ID rule applies only when the edit sets the Riot ID, so an
      // Account already stored without one can still have other fields edited.
      const accountsToCheckAgainst = identityKey(merged) === identityKey(accounts[idx]) ? [] : accounts;
      const refusal = 'riotId' in clean
        ? identityRefusal(accountsToCheckAgainst, merged, id)
        : duplicateRefusal(accountsToCheckAgainst, merged, id);
      if (refusal) return { ok: false, error: refusal };
      accounts[idx] = merged;
      saveAccounts(accounts);
    }
    return { ok: true, accounts: accounts.map(accountForRenderer) };
  });

  ipcMain.handle(channels.ACCOUNTS_DELETE, (_e, id) => {
    const all = getAccounts();
    const index = all.findIndex((a) => a.id === id);
    if (index === -1) return all.map(accountForRenderer);
    const [account] = all.splice(index, 1);
    saveAccounts(all);

    // Accounts that already shared this Identity Key, so Undo can tell them
    // apart from one added after the delete.
    const key = identityKey(account);
    const sharedKeyIds = new Set(all.filter((a) => identityKey(a) === key).map((a) => a.id));

    const previous = recentlyDeleted.get(id);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => recentlyDeleted.delete(id), UNDO_DELETE_WINDOW_MS);
    if (timer.unref) timer.unref();
    recentlyDeleted.set(id, { account, index, sharedKeyIds, timer });
    return all.map(accountForRenderer);
  });

  // Undo for the above — re-inserts the exact stored account (same id,
  // cache, session/goal history and saved password) at its original index,
  // rather than going through accounts:add, which would generate a new id and
  // lose all of that. Only the id is taken from the renderer; the account
  // itself comes from what accounts:delete set aside.
  //
  // Refusal codes:
  //   UNDO_EXPIRED       nothing is set aside for that id (the undo window
  //                      has passed, or it was never deleted)
  //   DUPLICATE_ACCOUNT  an Account with the same Identity Key was added
  //                      after the delete. Accounts that already shared the
  //                      key at the delete don't count: pre-existing
  //                      duplicates are left as they were.
  // A refusal for a duplicate spends the stash, so it can't be retried later.
  // Answers { ok: true, accounts } or { ok: false, error }.
  ipcMain.handle(channels.ACCOUNTS_RESTORE, (_e, { account } = {}) => {
    const accounts = getAccounts();
    const id = account && account.id;
    const stash = recentlyDeleted.get(id);
    if (!stash) return { ok: false, error: 'UNDO_EXPIRED' };

    clearTimeout(stash.timer);
    recentlyDeleted.delete(id);
    if (!accounts.find((a) => a.id === id)) {
      const addedSince = accounts.filter((a) => !stash.sharedKeyIds.has(a.id));
      const refusal = duplicateRefusal(addedSince, stash.account);
      if (refusal) return { ok: false, error: refusal };
      // An Account added since the delete may hold the old colour slot: it
      // keeps it (it's what's on screen), and the restored one takes a free one.
      const restored = { ...stash.account };
      if (accounts.some((a) => a.colorSlot === restored.colorSlot)) delete restored.colorSlot;
      accounts.splice(Math.min(stash.index, accounts.length), 0, restored);
      assignColorSlots(accounts);
      saveAccounts(accounts);
    }
    return { ok: true, accounts: accounts.map(accountForRenderer) };
  });

  // Persists a manual drag-to-reorder — orderedIds is every account id in its
  // new display order. Anything missing from it (shouldn't normally happen)
  // gets appended at the end rather than silently dropped.
  ipcMain.handle(channels.ACCOUNTS_REORDER, (_e, orderedIds) => {
    const accounts = getAccounts();
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const reordered = [];
    for (const id of Array.isArray(orderedIds) ? orderedIds : []) {
      if (byId.has(id)) {
        reordered.push(byId.get(id));
        byId.delete(id);
      }
    }
    reordered.push(...byId.values());
    saveAccounts(reordered);
    return reordered.map(accountForRenderer);
  });

  ipcMain.handle(channels.ACCOUNTS_SET_GOAL, (_e, { id, tier, division } = {}) => {
    const accounts = getAccounts();
    const idx = accounts.findIndex((a) => a.id === id);
    if (idx === -1) return { ok: false, error: 'NOT_FOUND' };
    if (!isKnownTier(tier) || (division != null && !isKnownDivision(division))) return { ok: false, error: 'INVALID_GOAL' };

    const goal = setAccountGoal(accounts[idx], tier, division);
    const goalProgress = accounts[idx].cache ? computeGoalProgress(accounts[idx], accounts[idx].cache) : null;
    saveAccounts(accounts);
    return { ok: true, goal, goalProgress };
  });

  ipcMain.handle(channels.ACCOUNTS_CLEAR_GOAL, (_e, id) => {
    const accounts = getAccounts();
    const idx = accounts.findIndex((a) => a.id === id);
    if (idx === -1) return { ok: false, error: 'NOT_FOUND' };

    clearAccountGoal(accounts[idx]);
    saveAccounts(accounts);
    return { ok: true };
  });

  // Kept separate from accounts:update rather than folded into its generic
  // `changes` merge — that merge spreads whatever it's given straight onto
  // the saved account, so a stray plaintext `password` key would land in
  // accounts.json verbatim. Routing it through its own encrypt step here is
  // what keeps that from ever happening. An empty/missing password clears
  // whatever was previously saved instead of touching nothing, so there's a
  // way to remove one from the UI.
  ipcMain.handle(channels.ACCOUNTS_SET_PASSWORD, (_e, { id, password }) => {
    const accounts = getAccounts();
    const idx = accounts.findIndex((a) => a.id === id);
    if (idx === -1) return { ok: false, error: 'NOT_FOUND' };

    if (password) {
      try {
        accounts[idx].encryptedPassword = encryptPassword(password);
      } catch (e) {
        return { ok: false, error: e.message || 'ENCRYPTION_FAILED' };
      }
    } else {
      delete accounts[idx].encryptedPassword;
    }
    saveAccounts(accounts);
    return { ok: true };
  });

  // Decrypts and writes straight to the OS clipboard from here in the main
  // process — the plaintext password never needs to cross into the
  // renderer at all, let alone get typed or simulated into the Riot Client.
  ipcMain.handle(channels.ACCOUNTS_COPY_PASSWORD, (_e, id) => {
    const accounts = getAccounts();
    const account = accounts.find((a) => a.id === id);
    if (!account || !account.encryptedPassword) return { ok: false, error: 'NO_PASSWORD' };

    try {
      const plaintext = decryptPassword(account.encryptedPassword);
      clipboard.writeText(plaintext);
      pendingClipboardPassword = plaintext;
      // Auto-clear after a delay, same convention as Bitwarden/1Password —
      // only if the clipboard still holds exactly what was just written, so
      // this can't clobber something else the user copied in the meantime.
      setTimeout(() => {
        if (clipboard.readText() === plaintext) clipboard.clear();
        if (pendingClipboardPassword === plaintext) pendingClipboardPassword = null;
      }, CLIPBOARD_CLEAR_DELAY_MS);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: 'DECRYPT_FAILED' };
    }
  });
}

module.exports = { registerAccountsIpc, clearCopiedPassword };
