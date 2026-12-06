// Shared renderer state and helpers, imported by the entry (../renderer.js)
// and the feature modules beside this file.
//
// State: imported bindings are live but read-only in the importer, so only
// this module assigns them; everyone else calls the setter. (The vm loader
// in test/helpers/rendererVm.js refuses a module that assigns an imported
// binding.) Mutating the value in place (accounts.push, settings.x = ...) is
// fine anywhere.

export const el = (id) => document.getElementById(id);

export let accounts = [];
// The API key itself never reaches the renderer — only apiKeySet /
// apiKeyFormatOk / apiKeyHint (see sanitizeSettingsForRenderer in
// ipc/settingsIpc.js).
export let settings = { apiKeySet: false, apiKeyFormatOk: false, apiKeyHint: '', defaultRegion: 'oce', launchOnStartup: false };
export let regions = {};

export function setAccounts(value) { accounts = value; }
export function setSettings(value) { settings = value; }
export function setRegions(value) { regions = value; }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
export function button(text, className, onClick) {
  const b = document.createElement('button');
  b.className = className;
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function titleCase(s) {
  return s ? s.charAt(0) + s.slice(1).toLowerCase() : s;
}

export function friendlyError(code) {
  switch (code) {
    case 'EXPIRED_KEY':
    case 'NO_KEY':
      return 'API key missing or expired — open Settings and paste a fresh key.';
    case 'NOT_FOUND':
      return 'Account not found. Check the Riot ID and region.';
    case 'BAD_RIOT_ID':
      return 'Riot ID must look like GameName#TAG.';
    case 'EMPTY_RIOT_ID':
      return 'Enter a Riot ID.';
    case 'DUPLICATE_ACCOUNT':
      return 'An Account with this Riot ID and Region is already tracked.';
    case 'RATE_LIMITED':
      return 'Rate limited by Riot. Wait a moment and refresh again.';
    case 'TIMEOUT':
      return 'Riot took too long to respond. Refresh again in a moment.';
    default:
      // A malformed cached puuid causes this (Riot 400s "Exception decrypting
      // <puuid>" on every by-puuid call) — the app already re-resolves and
      // retries once automatically (see fetchAccountData in lib/riotApi.js), so this
      // only ever reaches the UI if that retry also failed.
      if (code && /exception decrypting/i.test(code)) {
        return 'Riot API hiccup resolving this account — wait a moment and refresh again.';
      }
      return code || 'Something went wrong.';
  }
}

// Stored numbers end up inside innerHTML (cards, Today strip), and a stored
// account can come from a backup file — so anything that isn't a real number
// becomes null/0 here rather than being interpolated as-is.
export function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// The Account Type a new Account gets when none is typed (the main process
// uses the same default: DEFAULT_ACCOUNT_TYPE in lib/constants.js).
export const DEFAULT_ACCOUNT_TYPE = 'Smurf';
