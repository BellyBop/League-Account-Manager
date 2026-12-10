'use strict';

const { ipcMain, clipboard } = require('electron');
const channels = require('../ipcChannels');
const { getAccounts, saveAccounts } = require('../lib/store');
const { isKnownTier, isKnownDivision } = require('../lib/rank');
const { setAccountGoal, clearAccountGoal, computeGoalProgress } = require('../lib/goals');
const { computeNetLpToday } = require('../lib/lpLog');
const { encryptPassword, decryptPassword, sanitizeAccount } = require('../lib/accountSecrets');
const { decayState } = require('../lib/decay');
const { assignColorSlots } = require('../lib/accountColors');
const { addAccount, updateAccount, deleteAccount, undoDelete, reorderAccounts } = require('../lib/accountRecords');

const CLIPBOARD_CLEAR_DELAY_MS = 30 * 1000;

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

  // Add, edit, delete / Undo and reorder: see lib/accountRecords.js. Add,
  // edit and Undo answer { ok: true, accounts } or { ok: false, error }.
  const forRenderer = (result) => (result.ok ? { ...result, accounts: result.accounts.map(accountForRenderer) } : result);
  ipcMain.handle(channels.ACCOUNTS_ADD, (_e, account) => forRenderer(addAccount(account)));
  ipcMain.handle(channels.ACCOUNTS_UPDATE, (_e, { id, changes } = {}) => forRenderer(updateAccount(id, changes)));
  ipcMain.handle(channels.ACCOUNTS_DELETE, (_e, id) => deleteAccount(id).map(accountForRenderer));
  // Only the id is taken from the renderer; the Account itself comes from
  // what the delete set aside.
  ipcMain.handle(channels.ACCOUNTS_RESTORE, (_e, { account } = {}) => forRenderer(undoDelete(account && account.id)));
  ipcMain.handle(channels.ACCOUNTS_REORDER, (_e, orderedIds) => reorderAccounts(orderedIds).map(accountForRenderer));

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
