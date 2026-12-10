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

// The Account list element: render() fills it, cards.js reads it.
export const cardsEl = el('cards');
// The sort picked in the toolbar; '' = manual/drag order (see compareBySort).
export let sortBy = '';
// What the main process last reported about the Signed-in Account (see
// leagueClient:status), or null before the first poll.
export let signedInAccountStatus = null;
export let appVersion = '';
// Set true the moment any Riot call succeeds (a per-account refresh, or the
// validate probe after pasting a key) and false when one comes back 401/403.
// A Riot dev-key 401/403 is always key-wide, so one success is enough to treat
// the key as live and drop the banner, even while stale per-account "expired"
// errors from the previous key linger (they'd otherwise keep the banner up
// forever). It can go stale if the key expires mid-session with no refresh
// after — same as before this flag existed; the next manual refresh corrects it.
export let keyKnownGood = false;

export function setKeyKnownGood(value) { keyKnownGood = value; }

// Format-only check: can we tell client-side, without ever calling Riot,
// that this key is unusable? Used to decide whether a refresh should even
// attempt a network call.
export function keyFormatInvalid() {
  return !settings.apiKeySet || !settings.apiKeyFormatOk;
}

// Broader check driving the top banner: also treats the key as invalid once
// any account's refresh has actually hit a 401/403, since a dev key still
// starts with "RGAPI-" right up until (and after) it expires ~24h in — the
// string shape alone can't tell a live key from a dead one. Must NOT be used
// to gate whether refreshOne attempts a fetch: that stale _error can only be
// cleared by a fetch actually succeeding, so gating on it here would deadlock
// every account against ever retrying once one of them has expired once.
export function keyLooksMissing() {
  if (keyFormatInvalid()) return true;
  if (keyKnownGood) return false;
  return accounts.some((a) => a._error === 'EXPIRED_KEY');
}

export function setSortBy(value) { sortBy = value; }
export function setSignedInAccountStatus(value) { signedInAccountStatus = value; }
export function setAppVersion(value) { appVersion = value; }

// Functions feature modules call that would otherwise close an import cycle:
// openAccountModal (accountModal.js; a card's Edit button), and
// renderSignedInAccount / refreshSignedInAccount (signedInAccount.js; the
// Signed-in Account widget, redrawn with the list and after a refresh). The
// entry fills this in when it loads, so no feature module imports the entry.
export const entryActions = {};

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
    case 'UNDO_EXPIRED':
      return 'Too late to undo: the deleted Account is gone.';
    case 'BAD_FILE':
      return "That doesn't look like a backup file.";
    case 'BAD_PASSPHRASE':
      return 'Wrong passphrase — nothing was restored, try again.';
    case 'NEWER_BACKUP_VERSION':
      return 'This backup was made by a newer version of the app. Update the app to restore it; nothing was changed.';
    case 'SNAPSHOT_FAILED':
      return "Restore cancelled: couldn't safely save a copy of your current accounts first, so nothing was touched. Try again, or check disk space/permissions.";
    case 'RATE_LIMITED':
      return 'Rate limited by Riot. Wait a moment and refresh again.';
    case 'TIMEOUT':
      return 'Riot took too long to respond. Refresh again in a moment.';
    case 'ACCOUNTS_UNREADABLE':
      return "Couldn't save: your account list couldn't be opened. Close any program holding the file and restart the app. Nothing was changed.";
    default:
      // A malformed cached puuid causes this (Riot 400s "Exception decrypting
      // <puuid>" on every by-puuid call) — the app already re-resolves and
      // retries once automatically (see fetchAccountData in lib/riotApi/accountData.js), so this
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
export function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function finiteOrNull(v) {
  return isFiniteNumber(v) ? v : null;
}

// The Account Type a new Account gets when none is typed (the main process
// uses the same default: DEFAULT_ACCOUNT_TYPE in lib/constants.js).
export const DEFAULT_ACCOUNT_TYPE = 'Smurf';

// ---------------------------------------------------------------------------
// Leaf helpers used by several feature modules (names, labels, tags, small
// DOM builders). They depend only on the state above.
// ---------------------------------------------------------------------------
// Riot queue IDs -> human-readable names. This list isn't fetched by queue at
// all (it's just the 5 most recent matches, any queue), so games here can
// easily include ARAM/Normals that don't count toward any "Today" tab.
const QUEUE_NAMES = {
  420: 'Ranked Solo/Duo',
  440: 'Ranked Flex',
  400: 'Normal Draft',
  430: 'Normal Blind',
  450: 'ARAM',
  700: 'Clash',
  900: 'URF',
  1700: 'Arena',
};

// Ranked 5s has no published queue ID — the main process learns it from a
// captured 5s game and saves it in settings (see lib/todayMatches.js).
export function queueName(queueId) {
  if (settings && Array.isArray(settings.fivesQueueIds) && settings.fivesQueueIds.includes(queueId)) return 'Ranked 5s';
  return QUEUE_NAMES[queueId] || 'Other queue';
}

export function timeAgo(ts) {
  if (!ts) return 'never';
  const diff = Date.now() - ts;
  const days = Math.floor(diff / (24 * 60 * 60 * 1000));
  if (days >= 1) return `${days}d ago`;
  const hours = Math.floor(diff / (60 * 60 * 1000));
  if (hours >= 1) return `${hours}h ago`;
  const mins = Math.floor(diff / (60 * 1000));
  return `${Math.max(mins, 0)}m ago`;
}

export const APEX_TIERS = ['MASTER', 'GRANDMASTER', 'CHALLENGER'];

// "Gold II", "Master" — from an LCU ranked snapshot ({ tier, division }).
export function rankLabel(r) {
  const tier = typeof r.tier === 'string' ? titleCase(r.tier) : 'Unknown';
  return APEX_TIERS.includes(r.tier) || typeof r.division !== 'string' ? tier : `${tier} ${r.division}`;
}

// Which ranked queue an LP change came from, for labelling it. Entries
// logged before Flex/5s were tracked have no `queue` — back then only
// Solo/Duo was ever captured, so that's what they are.
const LP_QUEUE_NAMES = { solo: 'Solo/Duo', flex: 'Flex', fives: '5s' };
export function lpDeltaQueueName(delta) {
  return LP_QUEUE_NAMES[(delta && delta.queue) || 'solo'] || 'Ranked';
}

// Mirrors lib/tags.js normalizeTags (the main process re-checks on save):
// trimmed, whitespace collapsed, max 24 chars, no case-insensitive dupes,
// at most 12.
const MAX_TAG_LENGTH = 24;
export const MAX_TAGS = 12;

export function normalizeTagList(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const tag = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TAG_LENGTH).trim();
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

export function accountTags(account) {
  return Array.isArray(account.tags) ? account.tags.filter((t) => typeof t === 'string') : [];
}

// A stable hue per tag (case-insensitive), so the same tag always looks the
// same on every card and in the filter panel.
function tagHue(tag) {
  let h = 0;
  for (const ch of tag.toLowerCase()) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

// A tag pill. With onClick it's a toggle button (aria-pressed); without, a
// plain label. textContent only — tags are user text.
export function tagChip(tag, { pressed, onClick } = {}) {
  const chip = document.createElement(onClick ? 'button' : 'span');
  chip.className = 'tag-chip';
  chip.style.setProperty('--tag-hue', String(tagHue(tag)));
  const text = document.createElement('span');
  text.className = 'tag-chip-text';
  text.textContent = tag;
  chip.appendChild(text);
  if (onClick) {
    chip.type = 'button';
    chip.setAttribute('aria-pressed', String(Boolean(pressed)));
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
  }
  return chip;
}

// Lets a non-button element that already has a click handler be used from
// the keyboard too (focusable, Enter/Space activate), and names it.
export function makeKeyboardClickable(node, label) {
  node.setAttribute('role', 'button');
  node.tabIndex = 0;
  if (label) node.setAttribute('aria-label', label);
  node.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      node.click();
    }
  });
}

// Images come from Community Dragon, which is keyed by numeric champion ID —
// no dependency on the Data Dragon catalog loading or its per-champion "key"
// string, so pictures still work even when champion *names* don't.
export function champSquareUrl(championId) {
  return `https://cdn.communitydragon.org/latest/champion/${championId}/square`;
}

export function skinArtUrl(championId, skinNum) {
  return `https://cdn.communitydragon.org/latest/champion/${championId}/tile/skin/${skinNum}`;
}

export function formatClock(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = text;
  return n;
}

export function icon(src, className, alt = '') {
  if (!src) return node('span', `empty${className ? ' ' + className : ''}`);
  const img = document.createElement('img');
  if (className) img.className = className;
  img.alt = alt;
  img.loading = 'lazy';
  img.addEventListener('error', () => { img.style.visibility = 'hidden'; });
  img.src = src;
  return img;
}
