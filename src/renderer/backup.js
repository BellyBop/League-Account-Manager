// ---------------------------------------------------------------------------
// Backup: export and import of a backup file, cloud backup and restore, the
// backup passphrase, the in-page confirm and passphrase prompts they use, and
// CSV export of the Account list.
// The main-process side is ipc/backupIpc.js, ipc/cloudBackupIpc.js and
// lib/backup.js.
//
// Interface: the button handlers wired up by the entry, plus
// updateBackupPassphraseUI / updateBackupStatusHints / updateCloudBackupUI /
// updateLocalFolderUI / setBackupPassphrase for the Settings modal, and
// exportCsv.
// ---------------------------------------------------------------------------

import { el, settings, setSettings, setAccounts, timeAgo, friendlyError } from './shared.js';
import { refreshAll } from './accountActions.js';
import { render } from './accountList.js';
import { closeSettings } from './settings.js';

// Always states the password situation explicitly, in every branch — the bug
// this is guarding against is someone assuming passwords are in a backup
// (because the feature exists and looks configured) when they actually
// aren't, with nothing ever having said so out loud.
export async function exportBackup() {
  const result = await window.api.exportBackup();
  if (!result.ok) {
    if (result.error !== 'CANCELED') alert(`Backup failed: ${result.error}`);
    return;
  }
  if (result.passphraseUnavailable) {
    alert(`Backup saved to ${result.filePath}.\n\nPasswords NOT included — this device has no backup passphrase cached. Set one in Settings to include passwords again.`);
  } else if (result.passwordsIncluded) {
    alert(`Backup saved to ${result.filePath}.\n\nPasswords included.`);
  } else {
    alert(`Backup saved to ${result.filePath}.\n\nPasswords NOT included — turn on "include saved passwords" under Local backups in Settings if you want them backed up too.`);
  }
}

export async function importBackup() {
  // The passphrase is asked up front, before the file is even picked: whether
  // THIS device has a passphrase saved doesn't tell us whether the FILE has
  // passwords in it.
  await runRestore({
    confirmText: 'Restoring will replace all current accounts with the ones in the backup file (Undo last restore in Settings can put this back afterward). Continue?',
    title: 'Restore from backup',
    hint: "If the backup includes encrypted passwords and you'd like them restored too, enter the backup passphrase. Leave this blank to restore everything else and skip passwords.",
    restore: (passphrase) => window.api.importBackup(passphrase),
  });
}

// Reverts to the exact snapshot taken automatically right before the most
// recent restore (local or cloud — see snapshotBeforeRestore in
// lib/backup.js). Single-level, same as the delete-account undo toast: doing
// this doesn't itself create a further undo point.
export async function handleUndoLastRestore() {
  if (!(await confirmModal('Undo the most recent restore and put your accounts back to exactly how they were right before it?'))) return;
  const result = await window.api.undoLastRestore();
  if (!result.ok) {
    alert(result.error === 'NO_SNAPSHOT' ? "There's no restore to undo yet." : `Undo failed: ${result.error}`);
    return;
  }
  setAccounts(await window.api.getAccounts());
  render();
  refreshAll();
  alert('Restored to how things were right before your last restore.');
}

// ---------------------------------------------------------------------------
// Cloud backup — see lib/cloudBackup.js for the main-process side. The
// passphrase modal (#passphraseModal) is shared between "set a new
// passphrase" (needs a confirm field, rejects anything short) and "type the
// passphrase to restore" (single field, blank is a valid "skip passwords"
// answer — only the Cancel button aborts outright).
// ---------------------------------------------------------------------------
// In-page replacement for window.confirm() — see the HTML comment on
// #confirmModal for why this exists instead of just using the native one.
function confirmModal(message, { title = 'Are you sure?', confirmLabel = 'Continue' } = {}) {
  return new Promise((resolve) => {
    const overlay = el('confirmModal');
    el('confirmModalTitle').textContent = title;
    el('confirmModalMessage').textContent = message;
    el('confirmModalOkBtn').textContent = confirmLabel;
    overlay.classList.remove('hidden');

    function cleanup() {
      overlay.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onOverlayClick);
      document.removeEventListener('keydown', onKeydown, true);
    }
    function onOk() { cleanup(); resolve(true); }
    function onCancel() { cleanup(); resolve(false); }
    // Dismissing any other way (clicking the backdrop, pressing Escape) has
    // to resolve the promise too — the generic "hide every .modal-overlay on
    // Escape/backdrop-click" handler in wireEvents() only hides the element,
    // it doesn't know a promise is waiting on this one, so without this the
    // caller's `await confirmModal(...)` would just hang forever and the
    // button that triggered it would look permanently broken.
    function onOverlayClick(e) { if (e.target === overlay) onCancel(); }
    function onKeydown(e) { if (e.key === 'Escape') onCancel(); }
    const okBtn = el('confirmModalOkBtn');
    const cancelBtn = el('confirmModalCancelBtn');
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('click', onOverlayClick);
    // Capture phase, ahead of the generic handler, purely so cleanup() can
    // remove this one specifically without disturbing that one.
    document.addEventListener('keydown', onKeydown, true);
  });
}

function promptPassphrase({ mode, title, hint }) {
  return new Promise((resolve) => {
    const overlay = el('passphraseModal');
    el('passphraseModalTitle').textContent = title;
    el('passphraseModalHint').textContent = hint || '';
    el('passphraseModalError').textContent = '';
    el('fieldPassphrase').value = '';
    el('fieldPassphraseConfirm').value = '';
    el('passphraseConfirmRow').classList.toggle('hidden', mode !== 'set');
    el('passphraseOkBtn').textContent = mode === 'set' ? 'Save passphrase' : 'Continue';
    overlay.classList.remove('hidden');
    // Deferred rather than called immediately — belt-and-suspenders against
    // the same class of Windows/Electron focus quirk that #confirmModal's
    // comment explains (a modal opened the instant a previous one closes can
    // visually look focused while not actually accepting keystrokes for a
    // beat). Every caller of this modal now opens it from a plain in-page
    // action rather than a native dialog, so this is a safety margin, not a
    // fix for an active bug — but it costs nothing to keep.
    setTimeout(() => {
      window.focus();
      el('fieldPassphrase').focus();
    }, 50);

    function cleanup() {
      overlay.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onOverlayClick);
      document.removeEventListener('keydown', onKeydown, true);
    }
    function onCancel() {
      cleanup();
      resolve(null);
    }
    function onOk() {
      const value = el('fieldPassphrase').value;
      if (mode === 'set') {
        if (value.length < 8) {
          el('passphraseModalError').textContent = 'Use at least 8 characters.';
          return;
        }
        if (value !== el('fieldPassphraseConfirm').value) {
          el('passphraseModalError').textContent = "Passphrases don't match.";
          return;
        }
      }
      cleanup();
      resolve(value);
    }
    // Same reasoning as #confirmModal's onOverlayClick/onKeydown — without
    // these, dismissing via backdrop-click or Escape leaves this promise
    // (and whatever restore/passphrase-setting flow is awaiting it) hung.
    function onOverlayClick(e) { if (e.target === overlay) onCancel(); }
    function onKeydown(e) { if (e.key === 'Escape') onCancel(); }
    overlay.addEventListener('click', onOverlayClick);
    document.addEventListener('keydown', onKeydown, true);
    const okBtn = el('passphraseOkBtn');
    const cancelBtn = el('passphraseCancelBtn');
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
  });
}

// Shared by local and cloud backups (lib/backup.js) — the button/hint live
// once, in the Data section, rather than duplicated under each backup type.
export function updateBackupPassphraseUI() {
  const hasPassphrase = !!settings.backupPassphraseSet;
  el('setBackupPassphraseBtn').textContent = hasPassphrase ? '🔑 Change passphrase' : '🔑 Set passphrase';
  el('clearBackupPassphraseBtn').classList.toggle('hidden', !hasPassphrase);
  updateBackupStatusHints();
}

// A plain, impossible-to-miss statement of whether passwords are actually
// going into each kind of backup right now — not something you have to run
// a backup and read a popup to find out. Deliberately styled the same
// (hint-warn) whether "off" is an intentional choice or a passphrase that
// hasn't been set yet: either way, the honest answer right now is "no
// passwords in these backups", and that should never be ambiguous.
export function updateBackupStatusHints() {
  const hasPassphrase = !!settings.backupPassphraseSet;

  // The ✓/⚠ icon and its color come from CSS (.hint-ok/.hint-warn ::before),
  // not baked into this text, so it renders as a proper icon+banner rather
  // than an emoji character sitting inline in gray hint text.
  const local = el('localBackupStatusHint');
  const localOn = settings.localBackupIncludePasswords && hasPassphrase;
  local.textContent = localOn ? 'Local backups currently include passwords.' : 'Local backups do NOT currently include passwords.';
  local.classList.toggle('hint-ok', localOn);
  local.classList.toggle('hint-warn', !localOn);

  const cloud = el('cloudBackupStatusHint');
  const cloudOn = settings.cloudBackupIncludePasswords && hasPassphrase;
  cloud.textContent = cloudOn ? 'Cloud backups currently include passwords.' : 'Cloud backups do NOT currently include passwords.';
  cloud.classList.toggle('hint-ok', cloudOn);
  cloud.classList.toggle('hint-warn', !cloudOn);
}

export async function setBackupPassphrase() {
  const value = await promptPassphrase({
    mode: 'set',
    title: settings.backupPassphraseSet ? 'Change backup passphrase' : 'Set a backup passphrase',
    hint: 'This encrypts passwords inside local and cloud backups alike. This PC keeps an encrypted copy so scheduled backups can use it, but it is never inside a backup file — keep it in your head (or a real password manager), since losing it means losing the passwords in every backup made with it, old and new.',
  });
  if (value === null) return;

  const result = await window.api.setBackupPassphrase(value);
  if (result.ok) {
    setSettings({ ...settings, backupPassphraseSet: true });
    updateBackupPassphraseUI();
  } else {
    alert(`Couldn't set passphrase: ${result.error}`);
  }
}

export async function clearBackupPassphrase() {
  if (!(await confirmModal('Remove the saved backup passphrase? Local and cloud backups will both stop including passwords until you set a new one.'))) return;
  await window.api.clearBackupPassphrase();
  setSettings({ ...settings, backupPassphraseSet: false, localBackupIncludePasswords: false, cloudBackupIncludePasswords: false });
  el('fieldLocalIncludePasswords').checked = false;
  el('fieldCloudIncludePasswords').checked = false;
  updateBackupPassphraseUI();
}

export function updateCloudBackupUI() {
  const folder = settings.cloudBackupFolder;
  el('cloudFolderHint').textContent = folder ? `Backing up to: ${folder}` : 'No folder chosen yet.';

  el('cloudLastBackupHint').textContent = settings.cloudBackupEnabled
    ? `Last cloud backup: ${timeAgo(settings.lastCloudBackupAt)}`
    : 'Cloud backup is off.';
}

export async function chooseCloudFolder() {
  const result = await window.api.chooseCloudBackupFolder();
  if (result.ok) {
    setSettings({ ...settings, cloudBackupFolder: result.folder });
    updateCloudBackupUI();
  } else if (result.error !== 'CANCELED') {
    alert(`Couldn't set that folder: ${result.error}`);
  }
}

// Same shape as chooseCloudFolder — an empty localBackupFolder just means
// "the built-in auto-backups folder", so there's nothing to show/choose
// differently here besides which path that resolves to.
export function updateLocalFolderUI() {
  el('localFolderHint').textContent = settings.localBackupFolder
    ? `Backing up to: ${settings.localBackupFolder}`
    : 'Backing up to the built-in folder.';
}

export async function chooseLocalFolder() {
  const result = await window.api.chooseAutoBackupFolder();
  if (result.ok) {
    setSettings({ ...settings, localBackupFolder: result.folder });
    updateLocalFolderUI();
  } else if (result.error !== 'CANCELED') {
    alert(`Couldn't set that folder: ${result.error}`);
  }
}

export async function cloudBackupNow() {
  const result = await window.api.runCloudBackupNow();
  if (!result.ok) {
    const messages = { NO_FOLDER: 'Choose a backup folder first.', FOLDER_UNAVAILABLE: "That folder isn't reachable right now (unplugged drive, sync client not running?)." };
    alert(messages[result.error] || `Backup failed: ${result.error}`);
    return;
  }
  setSettings({ ...settings, lastCloudBackupAt: Date.now() });
  updateCloudBackupUI();
  if (result.passphraseUnavailable) {
    alert('Backed up, but passwords NOT included — this device has no backup passphrase cached. Set one in Settings to include passwords again.');
  } else if (result.passwordsIncluded) {
    alert(`Backed up to ${result.filePath}.\n\nPasswords included.`);
  } else {
    alert(`Backed up to ${result.filePath}.\n\nPasswords NOT included — turn on "include saved passwords" under Cloud backup in Settings if you want them backed up too.`);
  }
}

export async function cloudRestore() {
  // Asked up front rather than gated on whether THIS device has a passphrase
  // saved: the whole point of restoring is often a fresh machine that has
  // never had one.
  await runRestore({
    confirmText: 'Restoring will replace all current accounts with the ones in the chosen backup (Undo last restore in Settings can put this back afterward). Continue?',
    title: 'Restore from cloud backup',
    hint: "If the backup includes encrypted passwords and you'd like them restored too, enter the passphrase it was made with. Leave this blank to restore everything else and skip passwords.",
    restore: (passphrase) => window.api.restoreCloudBackup(passphrase),
  });
}

// Restoring from a file and from the cloud differ only in their wording and
// the IPC call: confirm, ask for the passphrase (blank = skip passwords),
// restore, then reload the Accounts and say what came back.
async function runRestore({ confirmText, title, hint, restore }) {
  if (!(await confirmModal(confirmText))) return;
  const passphrase = await promptPassphrase({ mode: 'restore', title, hint });
  if (passphrase === null) return;

  const result = await restore(passphrase || null);
  if (!result.ok) {
    if (result.error !== 'CANCELED') alert(restoreErrorText(result.error));
    return;
  }

  setAccounts(await window.api.getAccounts());
  closeSettings();
  render();
  refreshAll();

  let message = `Restored ${result.count} account(s).`;
  if (result.passwordsAvailable && !result.passwordsRestored) {
    message += ' Passwords were in this backup but were not restored (skipped, or wrong passphrase).';
  } else if (result.passwordsRestored) {
    message += ' Passwords were restored too.';
  }
  alert(message);
}

// The readable reason (see friendlyError), or the code itself as a failed
// restore when there is no readable reason for it.
function restoreErrorText(code) {
  const text = friendlyError(code);
  return text === code ? `Restore failed: ${code}` : text;
}

// --- CSV export -----------------------------------------------------------------

export async function exportCsv() {
  const result = await window.api.exportAccountsCsv();
  if (result.ok) {
    alert(`Exported ${result.count} account${result.count === 1 ? '' : 's'} to:\n${result.filePath}`);
  } else if (result.error !== 'CANCELED') {
    alert(`Couldn't export the CSV: ${result.error}`);
  }
}
