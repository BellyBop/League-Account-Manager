'use strict';

// Single source of truth for IPC channel names, required by the main
// process's ipc/*.js handlers. preload.js can't require this file (Electron's
// sandboxed preload context only permits requiring 'electron' + Node
// built-ins) — it keeps its own inlined copy of these same strings, which
// must be kept in sync with this file if a channel name ever changes.
module.exports = {
  SETTINGS_GET: 'settings:get',
  SETTINGS_SAVE: 'settings:save',

  ACCOUNTS_GET: 'accounts:get',
  ACCOUNTS_ADD: 'accounts:add',
  ACCOUNTS_UPDATE: 'accounts:update',
  ACCOUNTS_DELETE: 'accounts:delete',
  ACCOUNTS_RESTORE: 'accounts:restore',
  ACCOUNTS_REORDER: 'accounts:reorder',
  ACCOUNTS_SET_GOAL: 'accounts:setGoal',
  ACCOUNTS_CLEAR_GOAL: 'accounts:clearGoal',
  ACCOUNTS_SET_PASSWORD: 'accounts:setPassword',
  ACCOUNTS_COPY_PASSWORD: 'accounts:copyPassword',
  ACCOUNTS_EXPORT_CSV: 'accounts:exportCsv',

  RIOT_FETCH: 'riot:fetch',
  RIOT_REGIONS: 'riot:regions',
  RIOT_VALIDATE_KEY: 'riot:validateKey',
  RIOT_CHAMPION_CATALOG: 'riot:championCatalog',
  RIOT_MATCH_DETAILS: 'riot:matchDetails',
  RIOT_MATCH_TIMELINE: 'riot:matchTimeline',

  SHELL_OPEN: 'shell:open',

  CLIPBOARD_WRITE: 'clipboard:write',
  RIOTCLIENT_LAUNCH: 'riotclient:launch',
  RIOTCLIENT_SIGN_OUT: 'riotclient:signOut',

  MASTERY_GET: 'mastery:get',
  MASTERY_REFRESH: 'mastery:refresh',
  MASTERY_SYNC: 'mastery:sync',

  BACKUP_EXPORT: 'backup:export',
  BACKUP_IMPORT: 'backup:import',
  BACKUP_OPEN_AUTO_FOLDER: 'backup:openAutoFolder',
  BACKUP_CHOOSE_AUTO_FOLDER: 'backup:chooseAutoFolder',
  BACKUP_UNDO_LAST_RESTORE: 'backup:undoLastRestore',
  // Passphrase is shared by local and cloud backups (lib/backup.js), so these
  // three live at the general "backup" level rather than under cloudBackup.
  BACKUP_SET_PASSPHRASE: 'backup:setPassphrase',
  BACKUP_CLEAR_PASSPHRASE: 'backup:clearPassphrase',
  BACKUP_VERIFY_PASSPHRASE: 'backup:verifyPassphrase',

  CLOUD_BACKUP_CHOOSE_FOLDER: 'cloudBackup:chooseFolder',
  CLOUD_BACKUP_OPEN_FOLDER: 'cloudBackup:openFolder',
  CLOUD_BACKUP_RUN_NOW: 'cloudBackup:runNow',
  CLOUD_BACKUP_RESTORE: 'cloudBackup:restore',

  LEAGUE_CLIENT_STATUS: 'leagueClient:status',
  LIVE_GAME: 'live:game',

  // Daily Records for the Stats tab and Rank history (ipc/statsIpc.js).
  STATS_GET: 'stats:get',
  STATS_GET_FILL_PROGRESS: 'stats:getFillProgress',
  // Main → renderer: the history fill's progress (lib/historyFill.js).
  STATS_FILL_PROGRESS: 'stats:fillProgress',

  APP_GET_VERSION: 'app:getVersion',

  // Renderer → main: what the tray icon's menu/tooltip should show.
  TRAY_STATUS: 'tray:status',
  // Main → renderer: the tray menu's "Refresh all accounts" was clicked.
  TRAY_REFRESH_ALL: 'tray:refreshAll',

  UPDATE_STATUS: 'update:status',
  UPDATE_GET_STATUS: 'update:getStatus',
  UPDATE_CHECK: 'update:check',
  UPDATE_INSTALL: 'update:install',
};
