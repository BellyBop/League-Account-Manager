'use strict';

const { ipcMain } = require('electron');
const channels = require('../ipcChannels');
const { getSettings, saveSettings } = require('../lib/store');
const { isKnownRegion } = require('../lib/regions');
const { resetApiKeyExpiryNotifications } = require('../lib/notifications');
const { applyLaunchOnStartup } = require('../lib/autoLaunch');
const { applyAutoCheckSetting } = require('../lib/updater');
const { getHistoryFill } = require('../lib/historyFill');
const { cleanLootVisible } = require('../lib/loot');

// The backup passphrase (shared by local and cloud backups, see
// lib/backup.js) never needs to reach the renderer once set — only whether
// one exists, so the UI knows whether to show "Set passphrase" or "Change
// passphrase". The encrypted blob and verifier are mutated only through
// their own dedicated IPC channels (ipc/backupIpc.js), never through this
// generic get/save pair.
//
// The Riot API key is the same: it's only ever used here in the main process
// (lib/riotApi), so the renderer just gets whether one is saved, whether it looks
// like a Riot key, and its last 4 characters to recognise it by. A new key
// can be written through settings:save but never read back.
function sanitizeSettingsForRenderer(settings) {
  const { backupPassphraseEncrypted, backupVerifier, apiKey, fivesQueueIds, ...rest } = settings;
  const key = typeof apiKey === 'string' ? apiKey : '';
  return {
    ...rest,
    backupPassphraseSet: Boolean(backupPassphraseEncrypted),
    apiKeySet: Boolean(key),
    apiKeyFormatOk: key.startsWith('RGAPI-'),
    apiKeyHint: key ? key.slice(-4) : '',
    fivesQueueIds: Array.isArray(fivesQueueIds) ? fivesQueueIds : [],
  };
}

// Must match the :root[data-accent] / :root[data-theme] blocks in
// src/styles.css and the pickers in src/index.html.
const ACCENT_COLORS = ['gold', 'blue', 'purple', 'green', 'red', 'pink'];
const THEMES = ['dark', 'midnight', 'slate'];

const VIEWS = ['accounts', 'stats'];
const STATS_PERIODS = ['7d', '30d', 'season', 'all'];
const MAX_STATS_KEY = 64;

const ZOOM_MIN = -6;
const ZOOM_MAX = 8;
const BOOLEAN_SETTINGS = [
  'compactView',
  'closeToTray',
  'decayNotify',
  'launchOnStartup',
  'autoUpdateCheck',
  'cloudBackupEnabled',
  'localBackupIncludePasswords',
  'cloudBackupIncludePasswords',
];

// Only the settings the renderer legitimately edits, each type-checked.
// Backup folders are set only through their folder-picker dialogs
// (ipc/backupIpc.js, ipc/cloudBackupIpc.js), and learned Ranked 5s queue IDs
// only by the main process — never through this generic path.
function cleanIncomingSettings(settings) {
  const clean = {};
  if (!settings || typeof settings !== 'object') return clean;
  if (typeof settings.apiKey === 'string' && settings.apiKey.trim()) clean.apiKey = settings.apiKey.trim().slice(0, 200);
  if (isKnownRegion(settings.defaultRegion)) clean.defaultRegion = settings.defaultRegion;
  for (const key of BOOLEAN_SETTINGS) {
    if (typeof settings[key] === 'boolean') clean[key] = settings[key];
  }
  if (ACCENT_COLORS.includes(settings.accentColor)) clean.accentColor = settings.accentColor;
  if (THEMES.includes(settings.theme)) clean.theme = settings.theme;
  if ('lootVisible' in settings) clean.lootVisible = cleanLootVisible(settings.lootVisible);
  // The open view and the Stats tab's selection (src/renderer/stats.js).
  if (VIEWS.includes(settings.view)) clean.view = settings.view;
  if (STATS_PERIODS.includes(settings.statsPeriod)) clean.statsPeriod = settings.statsPeriod;
  if (typeof settings.statsQueue === 'string' && settings.statsQueue && settings.statsQueue.length <= MAX_STATS_KEY) {
    clean.statsQueue = settings.statsQueue;
  }
  if (settings.statsAccounts === null) clean.statsAccounts = null;
  else if (Array.isArray(settings.statsAccounts)) {
    clean.statsAccounts = settings.statsAccounts
      .filter((id) => typeof id === 'string' && id && id.length <= MAX_STATS_KEY)
      .slice(0, 200);
  }
  if (Number.isFinite(settings.zoomLevel)) {
    // The renderer zooms in half steps (ZOOM_STEP 0.5) — snap to those, not
    // to whole numbers, or 1.5 would come back as 2 on the next launch.
    // `|| 0` turns a -0 into 0.
    const snapped = Math.round(settings.zoomLevel * 2) / 2 || 0;
    clean.zoomLevel = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, snapped));
  }
  return clean;
}

function registerSettingsIpc() {
  ipcMain.handle(channels.SETTINGS_GET, () => sanitizeSettingsForRenderer(getSettings()));

  ipcMain.handle(channels.SETTINGS_SAVE, (_e, settings) => {
    const incoming = cleanIncomingSettings(settings);
    const current = getSettings();
    const merged = { ...current, ...incoming };
    let resumeFill = false;
    // Track when the key was pasted so we can warn before it expires (~24h).
    if (incoming.apiKey !== undefined && incoming.apiKey !== current.apiKey) {
      merged.apiKeySavedAt = Date.now();
      resetApiKeyExpiryNotifications();
      resumeFill = true;
    }
    if (incoming.launchOnStartup !== undefined && incoming.launchOnStartup !== current.launchOnStartup) {
      applyLaunchOnStartup(incoming.launchOnStartup);
    }
    saveSettings(merged);
    if (incoming.autoUpdateCheck !== undefined && incoming.autoUpdateCheck !== current.autoUpdateCheck) {
      applyAutoCheckSetting(); // reads the setting we just saved
    }
    // A history fill paused on the old (expired) key carries on with this one.
    if (resumeFill) getHistoryFill().resume();
    return sanitizeSettingsForRenderer(merged);
  });
}

module.exports = { registerSettingsIpc };
