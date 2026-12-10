'use strict';

// ---------------------------------------------------------------------------
// Simple JSON file storage in the app's userData folder. All persistence in
// the app goes through here, so the on-disk layout only needs to change in
// one place.
// ---------------------------------------------------------------------------

const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const { DEFAULT_LOOT_VISIBLE } = require('./loot');

const dataDir = () => app.getPath('userData');
const settingsPath = () => path.join(dataDir(), 'settings.json');
const accountsPath = () => path.join(dataDir(), 'accounts.json');
const masteryPath = () => path.join(dataDir(), 'mastery.json');
const matchCachePath = () => path.join(dataDir(), 'matchCache.json');
const autoBackupDir = () => path.join(dataDir(), 'auto-backups');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJson(file, data) {
  // Write to a temp file and rename over the target instead of writing the
  // target directly — a crash/power-loss mid-write would otherwise leave a
  // truncated, unparseable JSON file, and readJson's catch-all fallback would
  // then silently present that as "no data" (e.g. an empty account list)
  // rather than surfacing the corruption. A same-directory rename is atomic.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// Merged under whatever is on disk, so a settings.json written by an older
// version (missing newer keys) still reads with sensible values.
const SETTINGS_DEFAULTS = Object.freeze({
  apiKey: '',
  apiKeySavedAt: null,
  defaultRegion: 'oce',
  compactView: false,
  launchOnStartup: false,
  autoUpdateCheck: true,
  zoomLevel: 0,
  lootVisible: DEFAULT_LOOT_VISIBLE,
  // Desktop notification at 3 or fewer Days Until Decay (see lib/decay.js).
  decayNotify: false,
  // Shared by local and cloud backups alike — see lib/backup.js.
  backupPassphraseEncrypted: null,
  backupVerifier: null,
  localBackupIncludePasswords: false,
  // Empty means "use the built-in auto-backups folder" (autoBackupDir() in
  // this same file) — set once someone picks somewhere else, mirroring
  // cloudBackupFolder below.
  localBackupFolder: '',
  cloudBackupEnabled: false,
  cloudBackupFolder: '',
  cloudBackupIncludePasswords: false,
  lastCloudBackupAt: null,
  // Closing the window hides it to the system tray instead of quitting.
  closeToTray: false,
  // Appearance — see APPEARANCE in ipc/settingsIpc.js and :root[data-*] in
  // src/styles.css.
  accentColor: 'gold',
  theme: 'dark',
  // Ranked 5s match-v5 queue IDs learned from captured games — see
  // lib/todayMatches.js. Main-process only (settings:save ignores it).
  fivesQueueIds: [],
  // Accounts | Stats, and the Stats tab's Period, Queue and Accounts (null:
  // every Account) — see src/renderer/stats.js.
  view: 'accounts',
  statsPeriod: '30d',
  statsQueue: 'solo',
  statsAccounts: null,
});

function getSettings() {
  const onDisk = readJson(settingsPath(), {});
  return { ...SETTINGS_DEFAULTS, ...(onDisk && typeof onDisk === 'object' ? onDisk : {}) };
}

function saveSettings(settings) {
  writeJson(settingsPath(), settings);
}

// --- accounts.json ---------------------------------------------------------
// The one file whose loss really hurts, so it gets more care than readJson's
// "anything wrong → fallback" rule. Every save also writes a .bak copy; if
// accounts.json is ever unreadable (cloud-sync conflict, manual edit, disk
// error), the broken file is moved aside — never overwritten — and the .bak
// is used instead. Without that, the first refresh after a bad read would
// save an empty list over every account.
const accountsBackupPath = () => `${accountsPath()}.bak`;

// Set by main.js to tell the user when a recovery happened. Called with
// { quarantinedTo, recoveredFromBackup }.
let onAccountsRecovered = null;
function setAccountsRecoveryHandler(fn) {
  onAccountsRecovered = fn;
}

function readAccountsFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { missing: true };
    // Couldn't read it (EBUSY/EPERM from antivirus or a sync tool): that
    // says nothing about its contents, so it isn't "corrupt".
    return { error: e, readFailed: true };
  }
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return { error: new Error('accounts file is not a list') };
    // A stray null/number/string entry would crash every handler that does
    // a.id — skip it (the file itself is left alone until the next save).
    return { accounts: parsed.filter((a) => a && typeof a === 'object' && !Array.isArray(a)) };
  } catch (e) {
    return { error: e };
  }
}

// One-time migration: Account Type used to be stored as `label`. Any account
// with `label` and no `accountType` gets it moved across. Returns whether
// anything changed, so the list is only saved when it has to be; running it
// again changes nothing.
function migrateAccountType(accounts) {
  let changed = false;
  for (const a of accounts) {
    if (!('label' in a)) continue;
    if (!('accountType' in a)) a.accountType = a.label;
    delete a.label;
    changed = true;
  }
  return changed;
}

function getAccounts() {
  const accounts = readAccountsWithRecovery();
  if (migrateAccountType(accounts)) saveAccounts(accounts);
  return accounts;
}

// How long a locked accounts.json is given to free up before the one retry.
const LOCKED_READ_RETRY_MS = 150;

// Blocks this thread for `ms`; only on the rare locked-file path, where the
// callers are synchronous.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readAccountsWithRecovery() {
  let main = readAccountsFile(accountsPath());
  // A lock (antivirus, a sync tool) is usually momentary: give it a moment,
  // then try once more before giving up.
  if (main.readFailed) {
    sleepSync(LOCKED_READ_RETRY_MS);
    main = readAccountsFile(accountsPath());
  }
  if (main.accounts) return main.accounts;
  if (main.readFailed) {
    // Never quarantine a file we couldn't read: it may be healthy. Refuse,
    // so the next save can't overwrite it either.
    const err = new Error('ACCOUNTS_UNREADABLE');
    err.cause = main.error;
    throw err;
  }
  if (main.missing) {
    // Never written yet — but a .bak with no main file means the main file
    // was lost after a save, so prefer the backup over starting empty.
    const bak = readAccountsFile(accountsBackupPath());
    return bak.accounts || [];
  }

  const quarantinedTo = path.join(dataDir(), `accounts.corrupt-${Date.now()}.json`);
  try {
    fs.renameSync(accountsPath(), quarantinedTo);
  } catch (e) {
    // Couldn't move it aside — refuse rather than risk the next save
    // overwriting the only copy.
    const err = new Error('ACCOUNTS_UNREADABLE');
    err.cause = main.error;
    throw err;
  }
  const bak = readAccountsFile(accountsBackupPath());
  const recovered = bak.accounts || [];
  if (bak.accounts) writeJson(accountsPath(), recovered);
  if (onAccountsRecovered) {
    try {
      onAccountsRecovered({ quarantinedTo, recoveredFromBackup: Boolean(bak.accounts) });
    } catch (e) {
      // Notification only.
    }
  }
  return recovered;
}

function saveAccounts(accounts) {
  writeJson(accountsPath(), accounts);
  writeJson(accountsBackupPath(), accounts);
}

// Read-modify-write of a single account, done synchronously so nothing else
// can interleave. Use this after any await instead of saving a copy of the
// list read before it — that stale copy would undo every change made to
// other fields or accounts in the meantime. Returns the updated account, or
// null if it no longer exists (deleted while the caller was waiting).
function updateStoredAccount(id, mutate) {
  const accounts = getAccounts();
  const account = accounts.find((a) => a.id === id);
  if (!account) return null;
  mutate(account);
  saveAccounts(accounts);
  return account;
}

function getMastery() {
  return readJson(masteryPath(), null);
}

function saveMastery(widget) {
  writeJson(masteryPath(), widget);
}

module.exports = {
  dataDir,
  settingsPath,
  accountsPath,
  accountsBackupPath,
  matchCachePath,
  autoBackupDir,
  readJson,
  writeJson,
  getSettings,
  saveSettings,
  SETTINGS_DEFAULTS,
  getAccounts,
  saveAccounts,
  updateStoredAccount,
  setAccountsRecoveryHandler,
  getMastery,
  saveMastery,
};
