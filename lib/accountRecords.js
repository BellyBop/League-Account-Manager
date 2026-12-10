'use strict';

// The stored Account list (GLOSSARY.md): making an Account, the edits the
// renderer may make, delete with a short Undo, reorder, and merging copies
// that share an Identity Key. The Identity Key rules for all of these live
// here; ipc/accountsIpc.js and the restore (lib/backup.js) are its callers.
//
// Interface (each reads and saves accounts.json itself, and answers with the
// stored Accounts; refusals come back as { ok: false, error }):
//   addAccount(input)            -> { ok, accounts } | { ok: false, error }
//   updateAccount(id, changes)   -> { ok, accounts } | { ok: false, error }
//   deleteAccount(id)            -> accounts
//   undoDelete(id)               -> { ok, accounts } | { ok: false, error }
//   reorderAccounts(orderedIds)  -> accounts
// and, for a restore: newAccountId(salt), mergeDuplicateAccounts(accounts),
// uniqueIds(accounts).

const { getSettings, getAccounts, saveAccounts } = require('./store');
const { isKnownRegion } = require('./regions');
const { normalizeTags } = require('./tags');
const { identityKey, identityRefusal, duplicateRefusal } = require('./accountIdentity');
const { DEFAULT_ACCOUNT_TYPE } = require('./constants');
const { assignColorSlots } = require('./accountColors');

const UNDO_DELETE_WINDOW_MS = 60 * 1000;

// A fresh storage id; `salt` keeps ids made in the same millisecond apart.
function newAccountId(salt = 0) {
  return Date.now().toString(36) + salt.toString(36) + Math.random().toString(36).slice(2, 6);
}

// The renderer is untrusted input: only these fields can be set through an
// add or an edit, and only as the right type. Everything else on an Account
// (cache, encryptedPassword, lpLog, id, ...) is owned by the main process.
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

function addAccount(input) {
  const accounts = getAccounts();
  const fields = cleanAccountChanges(input);
  const added = {
    id: newAccountId(),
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
  return { ok: true, accounts };
}

function updateAccount(id, changes) {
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
  return { ok: true, accounts };
}

// Deleted Accounts are held here (the full stored object, password included)
// for a short while, so Undo puts back exactly what was deleted: the renderer
// only ever sees sanitized copies, so it can't supply that itself.
const recentlyDeleted = new Map(); // id -> { account, index, sharedKeyIds, timer }

function deleteAccount(id) {
  const all = getAccounts();
  const index = all.findIndex((a) => a.id === id);
  if (index === -1) return all;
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
  return all;
}

// Re-inserts the exact stored Account (same id, cache, history and saved
// password) at its original index. Refusals:
//   UNDO_EXPIRED       nothing is set aside for that id (the undo window has
//                      passed, or it was never deleted)
//   DUPLICATE_ACCOUNT  an Account with the same Identity Key was added after
//                      the delete. Accounts that already shared the key at
//                      the delete don't count: pre-existing duplicates are
//                      left as they were.
// A refusal for a duplicate spends the stash, so it can't be retried later.
function undoDelete(id) {
  const accounts = getAccounts();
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
  return { ok: true, accounts };
}

// A manual drag-to-reorder: orderedIds is every Account id in its new order.
// Anything missing from it is appended at the end rather than dropped.
function reorderAccounts(orderedIds) {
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
  return reordered;
}

// --- Copies that share an Identity Key (a restore) -----------------------------

// Two Accounts sharing an id would make update/delete/refresh only ever reach
// the first; a later copy gets a fresh id.
function uniqueIds(accounts) {
  const seen = new Set();
  accounts.forEach((account, i) => {
    while (seen.has(account.id)) {
      account.id = newAccountId(i);
    }
    seen.add(account.id);
  });
  return accounts;
}

// After a restore there must be one Account per Identity Key among the
// backup's own Accounts. Copies that share a key are merged into the one
// with the most captured LP history (ties go to the earlier one), which
// keeps its id, Riot ID text and the position of the first copy. Anything
// the base lacks is filled from the other copies in order. Accounts with an
// empty Riot ID have no real identity and are left as they are.
function mergeDuplicateAccounts(accounts) {
  const groups = new Map(); // Identity Key -> copies in order
  const order = []; // one entry per output slot: an Account, or a key
  for (const account of accounts) {
    if (!account.riotId.trim()) {
      order.push(account);
      continue;
    }
    const key = identityKey(account);
    if (!groups.has(key)) {
      groups.set(key, []);
      order.push(key);
    }
    groups.get(key).push(account);
  }
  return order.map((slot) => (typeof slot === 'string' ? mergeCopies(groups.get(slot)) : slot));
}

// Identity comes from the kept copy only; LP history is merged, not filled.
const NOT_FILLED_ON_MERGE = new Set(['id', 'riotId', 'region', 'lpLog']);

// "Empty" when merging copies: missing, null, '', false, an empty list, or
// the default Account Type (it is what an Account gets when none was set).
// 0 and other values count as set.
function isEmptyOnMerge(field, value) {
  if (value === undefined || value === null || value === '' || value === false) return true;
  if (Array.isArray(value)) return value.length === 0;
  return field === 'accountType' && value === DEFAULT_ACCOUNT_TYPE;
}

function mergeCopies(copies) {
  if (copies.length === 1) return copies[0];
  const base = copies.reduce((best, a) => (a.lpLog.length > best.lpLog.length ? a : best));
  const merged = { ...base };
  for (const other of copies) {
    if (other === base) continue;
    for (const [field, value] of Object.entries(other)) {
      if (NOT_FILLED_ON_MERGE.has(field)) continue;
      if (isEmptyOnMerge(field, merged[field]) && !isEmptyOnMerge(field, value)) merged[field] = value;
    }
    merged.lpLog = mergeLpLogs(merged.lpLog, other.lpLog);
  }
  return merged;
}

// Union of two LP logs with each entry once (same game, or identical when it
// has no game id), in capture order.
function mergeLpLogs(base, extra) {
  const entryKey = (e) => (e.gameId != null ? `${e.queue}|${e.gameId}` : JSON.stringify(e));
  const seen = new Set();
  return [...base, ...extra]
    .filter((e) => !seen.has(entryKey(e)) && seen.add(entryKey(e)))
    .sort((x, y) => x.capturedAt - y.capturedAt);
}

module.exports = {
  addAccount,
  updateAccount,
  deleteAccount,
  undoDelete,
  reorderAccounts,
  newAccountId,
  mergeDuplicateAccounts,
  uniqueIds,
};
