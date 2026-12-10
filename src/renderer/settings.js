// Settings modal (API key, region, startup/tray/update toggles, the
// immediate-persist backup toggles), the live Appearance pickers, and the
// view preferences: compact density and zoom.
//
// Interface: openSettings() / closeSettings() / saveSettings(), the backup
// toggles, applyAppearance() / setupAppearance(), applyDensity() /
// toggleDensity(), applyZoomLevel(level) / adjustZoom(delta) and ZOOM_STEP.

import { el, accounts, settings, setSettings, appVersion, setKeyKnownGood } from './shared.js';
import { refreshAll } from './accountActions.js';
import { render } from './accountList.js';
import {
  updateBackupPassphraseUI, updateBackupStatusHints, setBackupPassphrase, updateCloudBackupUI,
  updateLocalFolderUI,
} from './backup.js';
import { syncLootChecklist } from './loot.js';

// --- Appearance ---------------------------------------------------------------
// Must match ACCENT_COLORS / THEMES in ipc/settingsIpc.js and the
// :root[data-accent] / [data-theme] blocks in styles.css.
const ACCENTS = [
  { key: 'gold', label: 'Gold', color: '#c8aa6e' },
  { key: 'blue', label: 'Blue', color: '#4fb3e8' },
  { key: 'purple', label: 'Purple', color: '#b07ce8' },
  { key: 'green', label: 'Green', color: '#4cc38a' },
  { key: 'red', label: 'Red', color: '#e8707a' },
  { key: 'pink', label: 'Pink', color: '#e879b9' },
];
const THEME_KEYS = ['dark', 'midnight', 'slate'];

export function applyAppearance() {
  const root = document.documentElement;
  const accent = ACCENTS.some((a) => a.key === settings.accentColor) ? settings.accentColor : 'gold';
  const theme = THEME_KEYS.includes(settings.theme) ? settings.theme : 'dark';
  root.dataset.accent = accent;
  root.dataset.theme = theme;
}

function syncAppearancePickers() {
  const current = ACCENTS.some((a) => a.key === settings.accentColor) ? settings.accentColor : 'gold';
  for (const sw of el('accentSwatches').children) {
    const on = sw.dataset.accent === current;
    sw.setAttribute('aria-checked', String(on));
    sw.tabIndex = on ? 0 : -1;
  }
  el('fieldTheme').value = THEME_KEYS.includes(settings.theme) ? settings.theme : 'dark';
}

// Appearance saves the moment it's picked (like Compact view), not on the
// Settings Save button, so it previews live.
async function setAppearance(changes) {
  setSettings({ ...settings, ...changes });
  applyAppearance();
  syncAppearancePickers();
  setSettings(await window.api.saveSettings(changes));
}

export function setupAppearance() {
  const box = el('accentSwatches');
  for (const accent of ACCENTS) {
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'swatch';
    sw.dataset.accent = accent.key;
    sw.style.setProperty('--swatch', accent.color);
    sw.setAttribute('role', 'radio');
    sw.setAttribute('aria-label', accent.label);
    sw.title = accent.label;
    sw.addEventListener('click', () => setAppearance({ accentColor: accent.key }));
    sw.addEventListener('keydown', (e) => {
      const keys = ACCENTS.map((a) => a.key);
      const i = keys.indexOf(accent.key);
      let next = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = keys[(i + 1) % keys.length];
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = keys[(i - 1 + keys.length) % keys.length];
      if (!next) return;
      e.preventDefault();
      setAppearance({ accentColor: next });
      const target = [...box.children].find((c) => c.dataset.accent === next);
      if (target) target.focus();
    });
    box.appendChild(sw);
  }
  el('fieldTheme').addEventListener('change', (e) => setAppearance({ theme: e.target.value }));
  syncAppearancePickers();
}

export function openSettings() {
  // Write-only: the saved key is never shown, just recognisable by its end.
  el('fieldApiKey').value = '';
  el('fieldApiKey').placeholder = settings.apiKeySet
    ? `Key saved (ends …${settings.apiKeyHint}) — paste a new one to replace it`
    : 'RGAPI-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx';
  el('fieldDefaultRegion').value = settings.defaultRegion || 'oce';
  el('fieldLaunchOnStartup').checked = !!settings.launchOnStartup;
  el('fieldAutoUpdate').checked = settings.autoUpdateCheck !== false;
  el('fieldCloseToTray').checked = !!settings.closeToTray;
  el('fieldDecayNotify').checked = !!settings.decayNotify;
  syncAppearancePickers();
  syncLootChecklist();
  el('fieldLocalIncludePasswords').checked = !!settings.localBackupIncludePasswords;
  el('fieldCloudBackupEnabled').checked = !!settings.cloudBackupEnabled;
  el('fieldCloudIncludePasswords').checked = !!settings.cloudBackupIncludePasswords;
  updateBackupPassphraseUI();
  updateLocalFolderUI();
  updateCloudBackupUI();
  el('settingsVersion').textContent = appVersion ? `Version ${appVersion} · ` : '';
  el('updateCheckResult').textContent = '';
  el('settingsModal').classList.remove('hidden');
  el('fieldApiKey').focus();
}

export function closeSettings() {
  el('settingsModal').classList.add('hidden');
}

// Cloud backup's enable toggle and "include passwords" toggle persist the
// instant they're changed, same as the folder picker and passphrase buttons
// next to them — NOT deferred to the modal's Save button like apiKey/region
// below. They used to be deferred, which meant clicking "Back up now" (a
// separate, immediate action) right after ticking one of these but before
// hitting Save would silently run against whatever was still on disk — e.g.
// "include passwords" reads as off, no error, no warning, just a backup that
// quietly has no passwords in it. Immediate persistence makes every control
// in this section behave the same way: what you see checked is what's saved.
export async function toggleCloudBackupEnabled(checked) {
  if (checked && !settings.cloudBackupFolder) {
    alert('Choose a cloud backup folder first.');
    el('fieldCloudBackupEnabled').checked = false;
    return;
  }
  setSettings(await window.api.saveSettings({ cloudBackupEnabled: checked }));
  updateCloudBackupUI();
}

// Local and cloud "include passwords" toggles both gate on the same shared
// passphrase (see updateBackupPassphraseUI) — ticking either one prompts to
// set it if it isn't already, same immediate-persist reasoning as above.
export async function toggleLocalIncludePasswords(checked) {
  if (checked && !settings.backupPassphraseSet) {
    await setBackupPassphrase();
    if (!settings.backupPassphraseSet) {
      el('fieldLocalIncludePasswords').checked = false;
      return;
    }
  }
  setSettings(await window.api.saveSettings({ localBackupIncludePasswords: checked }));
  updateBackupStatusHints();
}

export async function toggleCloudIncludePasswords(checked) {
  if (checked && !settings.backupPassphraseSet) {
    await setBackupPassphrase();
    if (!settings.backupPassphraseSet) {
      el('fieldCloudIncludePasswords').checked = false;
      return; // passphrase setup was cancelled/failed — leave the setting off
    }
  }
  setSettings(await window.api.saveSettings({ cloudBackupIncludePasswords: checked }));
  updateCloudBackupUI();
  updateBackupStatusHints();
}

export async function saveSettings() {
  const apiKey = el('fieldApiKey').value.trim();
  const defaultRegion = el('fieldDefaultRegion').value;
  const launchOnStartup = el('fieldLaunchOnStartup').checked;
  const autoUpdateCheck = el('fieldAutoUpdate').checked;
  // An empty field means "keep the saved key" (it's never pre-filled).
  const keyChanged = apiKey !== '';
  const closeToTray = el('fieldCloseToTray').checked;
  const decayNotify = el('fieldDecayNotify').checked;
  const changes = { defaultRegion, launchOnStartup, autoUpdateCheck, closeToTray, decayNotify };
  if (keyChanged) changes.apiKey = apiKey;

  setSettings(await window.api.saveSettings(changes));
  closeSettings();

  if (keyChanged && apiKey) {
    // A brand-new key: drop every stale "key expired" error left over from the
    // old one straight away so the banner and cards stop claiming the key is
    // dead the moment a fresh one goes in.
    setKeyKnownGood(false);
    for (const account of accounts) {
      if (account._error === 'EXPIRED_KEY' || account._error === 'NO_KEY') account._error = null;
    }
    render();

    // Best-effort fast path only: confirm a good key quickly so the banner
    // can drop before any per-account refresh even starts. A negative result
    // here is NOT proof the key is dead — confirmed live that Riot's edge can
    // flat-out 401 a freshly (re)issued key for a stretch and then accept the
    // exact same key moments later with nothing else changed — so this must
    // never short-circuit the real refresh below. refreshAll()'s actual
    // per-account fetches are the source of truth and will set keyKnownGood
    // themselves the moment one succeeds; this just tries to beat them to it.
    const check = await window.api.validateApiKey();
    if (check.ok) setKeyKnownGood(true);
  }

  render();
  refreshAll();
}

// ---------------------------------------------------------------------------
// Compact density
// ---------------------------------------------------------------------------
export function applyDensity() {
  document.body.classList.toggle('compact', !!settings.compactView);
  const btn = el('densityToggleBtn');
  btn.textContent = settings.compactView ? '▭ Wide view' : '▦ Compact view';
  btn.title = settings.compactView ? 'Switch to the wide layout' : 'Switch to a denser layout';
}

export async function toggleDensity() {
  setSettings(await window.api.saveSettings({ compactView: !settings.compactView }));
  applyDensity();
}

// ---------------------------------------------------------------------------
// Zoom (Ctrl +/-/0, Ctrl+scroll) — matches the browser convention users
// already know. webFrame's zoom is per-renderer-frame and applies instantly;
// the level is persisted to settings so it's remembered next launch, but that
// write is debounced since a scroll-to-zoom gesture can fire many wheel
// events in a row and there's no need to hit disk for every single one.
// ---------------------------------------------------------------------------
export const ZOOM_STEP = 0.5;
const ZOOM_MIN = -6;
const ZOOM_MAX = 8;
const ZOOM_SAVE_DEBOUNCE_MS = 500;
let zoomSaveTimer = null;

export function applyZoomLevel(level) {
  const clamped = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, level));
  window.api.setZoomLevel(clamped);

  clearTimeout(zoomSaveTimer);
  zoomSaveTimer = setTimeout(async () => {
    setSettings(await window.api.saveSettings({ zoomLevel: clamped }));
  }, ZOOM_SAVE_DEBOUNCE_MS);

  return clamped;
}

export function adjustZoom(delta) {
  applyZoomLevel(window.api.getZoomLevel() + delta);
}
