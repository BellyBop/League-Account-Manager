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

// The app can run for days (tray mode), so at local midnight the cards are
// redrawn — yesterday's W/L, LP and playtime drop off straight away (see
// todayDataIsCurrent) — and every account is refreshed for the new day.
export function scheduleMidnightRefresh() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
  setTimeout(() => {
    // Seconds into a new day nothing can have been captured yet, so each
    // card's net LP starts from zero (the next LP capture or refresh brings
    // the main process's recomputed value). W/L is hidden by its date.
    for (const account of accounts) account.netLpToday = null;
    render();
    if (!keyFormatInvalid()) refreshAll();
    scheduleMidnightRefresh();
  }, next - now);
}
