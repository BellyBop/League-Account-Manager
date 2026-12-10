'use strict';

const fs = require('fs');
const path = require('path');
const { getSettings, saveSettings, getAccounts, saveAccounts, writeJson, settingsPath, autoBackupDir, dataDir, accountsPath, accountsBackupPath } = require('./store');
const { todayKey } = require('./rank');
const { isKnownRegion } = require('./regions');
const { normalizeTags } = require('./tags');
const { sanitizeLpEntry } = require('./lpLog');
const { sanitizeGoal } = require('./goals');
const { sanitizeLoot } = require('./loot');
const { isSlot } = require('./accountColors');
const { sanitizeDecay } = require('./decay');
const { HOUR, DEFAULT_ACCOUNT_TYPE } = require('./constants');
const { decryptPassword, encryptPassword } = require('./accountSecrets');
const { identityKey } = require('./accountIdentity');
const { encryptWithPassphrase, decryptWithPassphrase } = require('./passphraseCrypto');
const { readDailyRecords, restoreDailyRecords } = require('./dailyRecords');

// Backs up data Riot's API can't give back to us (Account Type, notes, email, login
// username, session history) — cache and inventory are both refetchable
// (inventory from the local client on next sign-in) and the API key expires
// daily anyway, so neither is included, backup type or not.
//
// Passwords are the interesting case. Every backup this produces — manual
// export, the daily local auto-backup, or a cloud backup (lib/cloudBackup.js
// just calls this and adds its own `kind` marker) — is a plain file that can
// end up anywhere: another drive, a USB stick, a synced folder. safeStorage's
// DPAPI encryption is tied to this exact Windows account, so an
// encryptedPassword blob traveling in one of these files is either dead
// weight (can't decrypt elsewhere) or, worse, gives false confidence that a
// password is "backed up" when the one thing that can decrypt it is the
// single machine profile this whole feature exists to survive losing. So
// encryptedPassword is never carried over as-is. If a passphrase is given,
// each account's password is decrypted and re-encrypted under it (scrypt +
// AES-256-GCM, see lib/passphraseCrypto.js) into a portable `cloudPassword`
// field instead — same name regardless of which kind of backup this is, so
// one restore code path (see createPasswordResolver below) handles all of
// them. No passphrase, or a password that fails to decrypt locally, means
// that account just comes through with no password field, same as before.
//
// Format versions: 1 stored Account Type as `label`; 2 stores it as
// `accountType` and still writes the same value as `label`, because
// releases up to 1.6.1 read only `label` and never check `version` (they
// would otherwise reset every Account Type to the default). Restore refuses
// a version newer than BACKUP_FORMAT_VERSION (see backupVersionRefusal).
// `dailyRecords` (Daily Records by Account id, see lib/dailyRecords.js) was
// added without a version bump: older releases ignore it, and restoring a
// backup without it is still fine.
const BACKUP_FORMAT_VERSION = 2;

function buildBackupPayload(passphrase) {
  const accounts = getAccounts().map(({ cache, inventory, standing, encryptedPassword, ...rest }) => {
    const portable = { ...rest, label: rest.accountType };
    if (passphrase && encryptedPassword) {
      try {
        const plaintext = decryptPassword(encryptedPassword);
        return { ...portable, cloudPassword: encryptWithPassphrase(plaintext, passphrase) };
      } catch (e) {
        // Fall through to the passwordless case below.
      }
    }
    return portable;
  });

  return {
    version: BACKUP_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    defaultRegion: getSettings().defaultRegion,
    // Whether a password actually made it into this backup, not just whether
    // a passphrase was available to encrypt one with — those differ whenever
    // "include passwords" is on but no account has a saved password yet,
    // which is a normal, non-error state. Restore uses this to decide
    // whether to warn about skipped passwords, so it has to mean "there was
    // one to restore", not "one was theoretically possible".
    passwordsIncluded: accounts.some((a) => a.cloudPassword),
    accounts,
    // Rank history exists nowhere else (Riot keeps no past rank), so it
    // travels with the Accounts. The fill's cursors don't: see
    // restoreDailyRecords.
    dailyRecords: backedUpRecords(accounts),
  };
}

function backedUpRecords(accounts) {
  const ids = new Set(accounts.map((a) => a.id));
  const out = {};
  for (const [id, days] of Object.entries(readDailyRecords().records)) if (ids.has(id)) out[id] = days;
  return out;
}

// 'NEWER_BACKUP_VERSION' when a parsed backup was written by a newer format
// than this build understands (restoring it could misread fields), else
// null. A missing version is an old backup and is accepted.
function backupVersionRefusal(parsed) {
  const version = parsed && parsed.version;
  return typeof version === 'number' && version > BACKUP_FORMAT_VERSION ? 'NEWER_BACKUP_VERSION' : null;
}

// Restores the Accounts from the backup file at filePath, replacing the
// stored ones. Shared by the plain restore (ipc/backupIpc.js) and the cloud
// restore (ipc/cloudBackupIpc.js), which pass the cloud backup's `kind` so a
// file without it is refused. Answers { ok: true, count, passwordsAvailable,
// passwordsRestored } or { ok: false, error } with error one of BAD_FILE,
// NEWER_BACKUP_VERSION, BAD_PASSPHRASE (see createPasswordResolver) or
// SNAPSHOT_FAILED; a refused restore changes nothing.
function restoreBackupFile(filePath, { passphrase, kind } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    return { ok: false, error: 'BAD_FILE' };
  }
  if (!parsed || !Array.isArray(parsed.accounts) || (kind && parsed.kind !== kind)) {
    return { ok: false, error: 'BAD_FILE' };
  }
  const versionRefusal = backupVersionRefusal(parsed);
  if (versionRefusal) return { ok: false, error: versionRefusal };

  const resolver = createPasswordResolver(parsed.accounts, passphrase);
  if (resolver.error) return { ok: false, error: resolver.error };

  // Restoring fully replaces accounts.json — take an undo-able snapshot of
  // what's there right now first. Only a real failure to snapshot existing
  // data aborts the restore; NOTHING_TO_PROTECT (no accounts.json yet)
  // just means there's nothing this restore could be destroying.
  const snapshot = snapshotBeforeRestore();
  if (!snapshot.ok && snapshot.reason === 'SNAPSHOT_FAILED') {
    return { ok: false, error: 'SNAPSHOT_FAILED' };
  }

  let before = [];
  try {
    before = getAccounts();
  } catch (e) {
    // Unreadable: no local records can be matched to it, nothing else changes.
  }
  const restored = normalizeRestoredAccounts(parsed.accounts, { resolvePassword: resolver.resolvePassword });
  saveAccounts(restored);
  restoreRecordsFor(parsed, before, restored);

  if (isKnownRegion(parsed.defaultRegion)) {
    writeJson(settingsPath(), { ...getSettings(), defaultRegion: parsed.defaultRegion });
  }

  return {
    ok: true,
    count: restored.length,
    passwordsAvailable: Boolean(parsed.passwordsIncluded),
    passwordsRestored: resolver.wasAnyPasswordRestored(),
  };
}

// Merges the backup's Daily Records (if any) into this PC's, matching
// Accounts by Identity Key: a restored Account can carry a different id
// from the backup's copy (duplicates merged) or from this PC's copy (added
// again here). The Accounts are already saved, so a failure here is logged,
// not reported as a failed restore.
function restoreRecordsFor(parsed, before, restored) {
  try {
    const restoredIdByKey = new Map();
    for (const a of restored) if (a.riotId.trim()) restoredIdByKey.set(identityKey(a), a.id);
    const restoredIds = new Set(restored.map((a) => a.id));
    const findRestored = (a) => {
      if (!a || typeof a !== 'object') return null;
      const id = typeof a.id === 'string' ? a.id : null;
      if (typeof a.riotId === 'string' && a.riotId.trim()) {
        const key = identityKey({ riotId: a.riotId, region: isKnownRegion(a.region) ? a.region : 'oce' });
        if (restoredIdByKey.has(key)) return restoredIdByKey.get(key);
      }
      return id && restoredIds.has(id) ? id : null;
    };
    const backupIdToRestoredId = new Map();
    for (const a of parsed.accounts) {
      const target = findRestored(a);
      if (target && typeof a.id === 'string') backupIdToRestoredId.set(a.id, target);
    }
    const localIdToRestoredId = new Map();
    for (const a of before) {
      const target = findRestored(a);
      if (target) localIdToRestoredId.set(a.id, target);
    }
    restoreDailyRecords(parsed.dailyRecords, backupIdToRestoredId, localIdToRestoredId);
  } catch (e) {
    console.error('Daily Records not restored:', e && e.message ? e.message : e);
  }
}

// --- Backup passphrase --------------------------------------------------
// One passphrase, shared by every kind of backup that opts into including
// passwords (local export, local auto-backup, cloud backup) — asking someone
// to remember a separate passphrase per backup type would be its own way to
// lose a password. The passphrase itself is never written to disk in the
// clear. What's cached in settings.json is a safeStorage (DPAPI)-encrypted
// copy of it, purely so scheduled/automatic backups don't need someone
// sitting at the app to type it in. That cache is exactly as machine-bound as
// a saved account password is — it will NOT survive losing this Windows
// profile, which is the whole scenario this feature exists to protect
// against. The passphrase that actually matters is the one the user
// remembers (or saves in a real password manager) themselves; losing the
// local cache only means re-typing it once, not losing any backup made with it.
const VERIFIER_PLAINTEXT = 'league-acc-manager-backup-verifier';

function decryptCachedPassphrase() {
  const settings = getSettings();
  if (!settings.backupPassphraseEncrypted) return null;
  try {
    return decryptPassword(settings.backupPassphraseEncrypted);
  } catch (e) {
    return null;
  }
}

function setBackupPassphrase(passphrase) {
  const encryptedPassphrase = encryptPassword(passphrase);
  const verifier = encryptWithPassphrase(VERIFIER_PLAINTEXT, passphrase);
  saveSettings({
    ...getSettings(),
    backupPassphraseEncrypted: encryptedPassphrase,
    backupVerifier: verifier,
  });
}

function clearBackupPassphrase() {
  const settings = getSettings();
  delete settings.backupPassphraseEncrypted;
  delete settings.backupVerifier;
  saveSettings({ ...settings, localBackupIncludePasswords: false, cloudBackupIncludePasswords: false });
}

// Checks a candidate passphrase (typed in fresh, e.g. to restore on a new
// machine where nothing is cached) against the stored verifier, without
// needing an actual backup file to test it against.
function verifyPassphrase(passphrase) {
  const settings = getSettings();
  if (!settings.backupVerifier) return null; // nothing to check against
  try {
    return decryptWithPassphrase(settings.backupVerifier, passphrase) === VERIFIER_PLAINTEXT;
  } catch (e) {
    return false; // wrong passphrase / corrupt verifier — GCM auth failed
  }
}

// Shared by every restore path (local import, cloud restore): validates the
// passphrase up front against one sample cloudPassword so a wrong passphrase
// fails the whole restore cleanly before anything is touched, rather than
// silently importing some accounts with passwords and others without. Returns
// {error: 'BAD_PASSPHRASE'} on a bad passphrase, otherwise
// {resolvePassword, wasAnyPasswordRestored} — resolvePassword plugs straight
// into normalizeRestoredAccounts below, and wasAnyPasswordRestored() (call it
// only after normalizeRestoredAccounts has run) reports whether any account
// actually ended up with a password, for the UI's "restored N accounts,
// passwords included/skipped" message.
function createPasswordResolver(rawAccounts, passphrase) {
  if (!passphrase) return { resolvePassword: undefined, wasAnyPasswordRestored: () => false };

  const sample = rawAccounts.find((a) => a.cloudPassword);
  if (sample) {
    try {
      decryptWithPassphrase(sample.cloudPassword, passphrase);
    } catch (e) {
      return { error: 'BAD_PASSPHRASE' };
    }
  }

  let restored = false;
  const resolvePassword = (a) => {
    if (!a.cloudPassword) return undefined;
    try {
      const plaintext = decryptWithPassphrase(a.cloudPassword, passphrase);
      const encrypted = encryptPassword(plaintext);
      // Only counts once safeStorage has actually accepted the re-encrypt —
      // flipping this on the passphrase-decrypt alone would report a
      // password as restored even when encryptPassword() then throws (e.g.
      // safeStorage unavailable on this machine) and no account ends up
      // with one.
      restored = true;
      return encrypted;
    } catch (e) {
      return undefined;
    }
  };
  return { resolvePassword, wasAnyPasswordRestored: () => restored };
}

// --- Automatic scheduled backups ---------------------------------------------
// Same data as a manual export, just saved silently to a fixed folder on a
// timer instead of requiring the user to remember to click a button.
const AUTO_BACKUP_INTERVAL = 24 * HOUR;
const AUTO_BACKUP_KEEP = 7;

function listAutoBackups(dir) {
  try {
    return fs.readdirSync(dir)
      .filter((f) => f.startsWith('auto-backup-') && f.endsWith('.json'))
      .sort();
  } catch (e) {
    return [];
  }
}

// Where daily local auto-backups actually go — the built-in folder unless
// someone's pointed it elsewhere (mirrors cloudBackupFolder in
// lib/cloudBackup.js). Exported so the IPC layer can show/open the same
// path this function actually writes to.
function localBackupTargetDir() {
  return getSettings().localBackupFolder || autoBackupDir();
}

// Runs from a setInterval in main.js, so nothing may throw out of it — an
// uncaught exception there is a main-process crash dialog. A failed write
// (full, read-only or unplugged drive) just means try again next interval.
function runAutoBackupIfDue() {
  try {
    autoBackupIfDue();
  } catch (e) {
    console.error('Auto-backup failed:', e && e.message ? e.message : e);
  }
}

function autoBackupIfDue() {
  if (getAccounts().length === 0) return; // nothing worth backing up yet

  const dir = localBackupTargetDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return; // e.g. a custom folder on an unplugged drive — try again next interval
  }

  const existing = listAutoBackups(dir);
  const last = existing[existing.length - 1];
  if (last) {
    const age = Date.now() - fs.statSync(path.join(dir, last)).mtimeMs;
    if (age < AUTO_BACKUP_INTERVAL) return; // not due yet
  }

  const settings = getSettings();
  const passphrase = settings.localBackupIncludePasswords ? decryptCachedPassphrase() : null;
  writeJson(path.join(dir, `auto-backup-${todayKey()}-${Date.now()}.json`), buildBackupPayload(passphrase));

  // Prune down to the most recent AUTO_BACKUP_KEEP files.
  const updated = listAutoBackups(dir);
  for (const stale of updated.slice(0, Math.max(0, updated.length - AUTO_BACKUP_KEEP))) {
    try {
      fs.unlinkSync(path.join(dir, stale));
    } catch (e) {
      // Non-fatal — it'll just get cleaned up on a later pass.
    }
  }
}

// Shared by both the plain restore (ipc/backupIpc.js) and the cloud restore
// (ipc/cloudBackupIpc.js) — same field defaults either way. resolvePassword,
// if given, is called with each raw imported account and may return an
// encryptedPassword (safeStorage-encrypted, ready to save locally) to attach;
// leaving it out (or having it return nothing for a given account) just means
// that account comes back with no saved password, same as any other restore.
// A backup file is untrusted input (it may have come from someone else), so
// every field is type-checked here rather than copied verbatim — strings stay
// strings, the region must be one we know (it ends up in the card's markup),
// and anything malformed falls back to the same default a new account gets.
const str = (v, fallback = '') => (typeof v === 'string' ? v : fallback);

function normalizeRestoredAccounts(rawAccounts, { resolvePassword } = {}) {
  const accounts = rawAccounts.filter((a) => a && typeof a === 'object').map((a, i) => {
    const account = {
      id: str(a.id) || newId(i),
      // Older backups stored Account Type as `label`; accountType wins if both.
      accountType: str(a.accountType) || str(a.label) || DEFAULT_ACCOUNT_TYPE,
      riotId: str(a.riotId),
      region: isKnownRegion(a.region) ? a.region : 'oce',
      email: str(a.email),
      loginUsername: str(a.loginUsername),
      notes: str(a.notes),
      tags: normalizeTags(a.tags),
      // Derived state (today's W/L, goal progress, the day's match scan) is
      // never restored — it's recomputed on the next refresh, so there's no
      // reason to trust a file's copy of it.
      sessionLP: null,
      todayMatches: null,
      goal: sanitizeGoal(a.goal),
      goalProgress: null,
      favorite: a.favorite === true,
      // Captured LP only exists because this app saw each game end live —
      // it can't be re-fetched, so a restore keeps it, rebuilt field by field.
      lpLog: Array.isArray(a.lpLog) ? a.lpLog.map(sanitizeLpEntry).filter(Boolean) : [],
      lastLpDelta: sanitizeLpEntry(a.lastLpDelta),
      cache: null,
    };
    // The colour slot travels so a restore keeps each Account's colour; a
    // missing or clashing one gets the lowest free slot when the window next
    // loads the Account list (ipc/accountsIpc.js ACCOUNTS_GET).
    if (isSlot(a.colorSlot)) account.colorSlot = a.colorSlot;
    // Loot can't be re-read until each Account signs in again, so it travels.
    const loot = sanitizeLoot(a.loot);
    if (loot) account.loot = loot;
    // So does the Decay reading: it counts down from when it was read.
    const decay = sanitizeDecay(a.decay);
    if (decay) account.decay = decay;
    const encryptedPassword = resolvePassword ? resolvePassword(a) : undefined;
    if (encryptedPassword) account.encryptedPassword = encryptedPassword;
    return account;
  });
  return uniqueIds(mergeDuplicateAccounts(accounts));
}

// A fresh storage id; `i` keeps ids made in the same millisecond apart.
function newId(i) {
  return Date.now().toString(36) + i.toString(36) + Math.random().toString(36).slice(2, 6);
}

// Two Accounts sharing an id would make update/delete/refresh only ever reach
// the first; a later copy gets a fresh id.
function uniqueIds(accounts) {
  const seen = new Set();
  accounts.forEach((account, i) => {
    while (seen.has(account.id)) {
      account.id = newId(i);
    }
    seen.add(account.id);
  });
  return accounts;
}

// A restore replaces the stored Accounts, so after it there must be one
// Account per Identity Key (see GLOSSARY.md) among the backup's own Accounts.
// Copies that share a key are merged into the one with the most captured LP
// history (ties go to the earlier one in the backup), which keeps its id,
// Riot ID text and position of the first copy. Anything the base lacks is
// filled from the other copies in backup order. Accounts with an empty Riot
// ID have no real identity and are left as they are.
function mergeDuplicateAccounts(accounts) {
  const groups = new Map(); // Identity Key -> copies in backup order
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

// Union of two LP logs with each entry once (same game, or identical when
// it has no game id), in capture order.
function mergeLpLogs(base, extra) {
  const entryKey = (e) => (e.gameId != null ? `${e.queue}|${e.gameId}` : JSON.stringify(e));
  const seen = new Set();
  return [...base, ...extra]
    .filter((e) => !seen.has(entryKey(e)) && seen.add(entryKey(e)))
    .sort((x, y) => x.capturedAt - y.capturedAt);
}

// --- Pre-restore safety net --------------------------------------------------
// A restore (local backup or cloud backup — both go through this) fully
// replaces accounts.json, which means restoring the wrong file, or one made
// without passwords, silently wipes whatever was there a moment ago. That's
// exactly the kind of loss that's expensive to redo by hand (see
// normalizeRestoredAccounts's comment above — a restored account only gets a
// password back if the backup had one). So every restore takes an exact,
// byte-for-byte copy of the CURRENT accounts.json — unlike buildBackupPayload,
// deliberately keeping cache/inventory/encryptedPassword as-is rather than
// stripping them — before it's allowed to overwrite anything. If the copy
// can't be made, the restore itself should refuse to proceed rather than
// silently drop the safety net.
const PRE_RESTORE_DIR_NAME = 'pre-restore-snapshots';
const PRE_RESTORE_KEEP = 10;

function preRestoreDir() {
  return path.join(dataDir(), PRE_RESTORE_DIR_NAME);
}

function listPreRestoreSnapshots() {
  try {
    return fs
      .readdirSync(preRestoreDir())
      .filter((f) => f.startsWith('pre-restore-') && f.endsWith('.json'))
      .sort();
  } catch (e) {
    return [];
  }
}

// Called immediately before a restore writes anything. Returns {ok:false} if
// there was nothing to protect (accounts.json doesn't exist yet — a restore
// here can't be destroying anything) or if the copy itself failed, in which
// case the caller should treat that as a reason to abort the restore.
function snapshotBeforeRestore() {
  // With accounts.json missing, getAccounts() serves the .bak, and the
  // restore's save would overwrite it: snapshot that instead.
  const source = [accountsPath(), accountsBackupPath()].find((f) => fs.existsSync(f));
  if (!source) return { ok: false, reason: 'NOTHING_TO_PROTECT' };

  const dir = preRestoreDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `pre-restore-${todayKey()}-${Date.now()}.json`);
    fs.copyFileSync(source, dest);

    const existing = listPreRestoreSnapshots();
    for (const stale of existing.slice(0, Math.max(0, existing.length - PRE_RESTORE_KEEP))) {
      try {
        fs.unlinkSync(path.join(dir, stale));
      } catch (e) {
        // Non-fatal — cleaned up on a later pass.
      }
    }
    return { ok: true, filePath: dest };
  } catch (e) {
    return { ok: false, reason: 'SNAPSHOT_FAILED', error: e.message || String(e) };
  }
}

// Puts accounts.json back exactly as it was right before the most recent
// restore — a raw overwrite, not through normalizeRestoredAccounts, since
// these snapshots are already in the app's exact live shape (including
// encryptedPassword) rather than the portable/stripped backup shape.
function undoLastRestore() {
  const existing = listPreRestoreSnapshots();
  const last = existing[existing.length - 1];
  if (!last) return { ok: false, error: 'NO_SNAPSHOT' };

  try {
    fs.copyFileSync(path.join(preRestoreDir(), last), accountsPath());
    fs.copyFileSync(accountsPath(), `${accountsPath()}.bak`); // keep the recovery copy in step
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

module.exports = {
  buildBackupPayload,
  backupVersionRefusal,
  restoreBackupFile,
  runAutoBackupIfDue,
  localBackupTargetDir,
  normalizeRestoredAccounts,
  mergeDuplicateAccounts,
  snapshotBeforeRestore,
  undoLastRestore,
  listPreRestoreSnapshots,
  decryptCachedPassphrase,
  setBackupPassphrase,
  clearBackupPassphrase,
  verifyPassphrase,
  createPasswordResolver,
};
