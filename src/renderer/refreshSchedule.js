// ---------------------------------------------------------------------------
// Timed refreshes: one card shortly after its game ends, and every card at
// local midnight.
//
// Interface: schedulePostGameRefresh(accountId), scheduleMidnightRefresh().
// ---------------------------------------------------------------------------

import { accounts, keyFormatInvalid } from './shared.js';
import { refreshAll, refreshOne } from './accountActions.js';
import { render } from './accountList.js';

// Riot's match API needs a little time to process a game that just ended —
// refreshing the instant the client reports "game over" often still misses
// it, so this waits before pulling the card's data.
const POST_GAME_REFRESH_DELAY_MS = 15000;
let scheduledPostGameRefreshFor = null;

export function schedulePostGameRefresh(accountId) {
  if (scheduledPostGameRefreshFor === accountId) return; // already queued for this game
  scheduledPostGameRefreshFor = accountId;
  setTimeout(() => {
    scheduledPostGameRefreshFor = null;
    refreshOne(accountId);
  }, POST_GAME_REFRESH_DELAY_MS);
}

// Decay counts down by local day, and today's net LP restarts at midnight.
// Both are worked out in the main process (net LP from the date-filtered LP
// Log, so a game captured just after midnight is kept), so take a fresh copy
// for every card: a refresh can't run with a bad key.
async function refreshDayStates() {
  let fresh;
  try {
    fresh = await window.api.getAccounts();
  } catch (e) {
    // Keep the Decay states; the next refresh or poll brings new ones. Net
    // LP is yesterday's, though: clear it rather than show it as today's.
    for (const account of accounts) account.netLpToday = null;
    render();
    return;
  }
  const byId = new Map(fresh.map((a) => [a.id, a]));
  for (const account of accounts) {
    const f = byId.get(account.id);
    if (!f) continue;
    account.decayState = f.decayState || null;
    account.netLpToday = f.netLpToday || null;
  }
  render();
}

// The app can run for days (tray mode), so at local midnight the cards are
// redrawn — yesterday's W/L, LP and playtime drop off straight away (see
// todayDataIsCurrent), Decay states move on a day — and every account is
// refreshed for the new day.
export function scheduleMidnightRefresh() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
  setTimeout(() => {
    // W/L is hidden by its date; net LP is reloaded for the new day. The
    // redraw waits for that reload (refreshDayStates renders whether it
    // succeeds or not), so yesterday's net LP is never drawn as today's.
    refreshDayStates();
    if (!keyFormatInvalid()) refreshAll();
    scheduleMidnightRefresh();
  }, next - now);
}
