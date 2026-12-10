// ---------------------------------------------------------------------------
// Signed-in Account widget: who is signed in to the League Client on this
// PC, polled every 15s. Mirrors that client's inventory, Loot, Decay, standing and
// LP changes onto the matching card, feeds the tray, and signs out.
//
// Interface: startSignedInAccountPolling(), setupSignedInAccountWidget(),
// refreshSignedInAccount(forceInventory), renderSignedInAccount().
// ---------------------------------------------------------------------------

import {
  el, accounts, setAccounts, finiteOrNull, rankLabel, lpDeltaQueueName,
  signedInAccountStatus, setSignedInAccountStatus,
} from './shared.js';
import { render } from './accountList.js';
import { standingKey, sameInventory, jumpToCard } from './cards.js';
import { sameLoot } from './loot.js';
import { sameDecayState } from './decay.js';
import { updateLivePanel } from './liveGame.js';
import { schedulePostGameRefresh } from './refreshSchedule.js';
import { trayTodayText } from './today.js';
import { applyFilledRecords } from './dailyData.js';

const SIGNED_IN_ACCOUNT_POLL_MS = 15000;

// Who's currently signed in to the Riot/League Client on this PC — local
// machine state Riot's web API can't see, so this only works while that
// client is actually running here (see lib/leagueClient/).
let signedInRefreshRunning = false;
let signedInRefreshForcePending = false;

export async function refreshSignedInAccount(forceInventory) {
  // The 15s interval, the post-game scheduler, and the ↻ button can all call
  // this at once; a forced call can chain ~7 LCU probes (3s timeout each) on a
  // client that never exposes inventory, so overlapping runs would pile up and
  // race each other's gameflow-phase read. One at a time; a force that arrives
  // mid-run is re-run once the current one finishes.
  if (signedInRefreshRunning) {
    if (forceInventory) signedInRefreshForcePending = true;
    return;
  }
  signedInRefreshRunning = true;
  try {
    await runSignedInAccountRefresh(forceInventory);
  } finally {
    signedInRefreshRunning = false;
  }
  if (signedInRefreshForcePending) {
    signedInRefreshForcePending = false;
    refreshSignedInAccount(true);
  }
}

async function runSignedInAccountRefresh(forceInventory) {
  try {
    setSignedInAccountStatus(await window.api.getActiveAccountStatus(
      forceInventory ? { forceInventory: true } : undefined
    ));
  } catch (e) {
    setSignedInAccountStatus({ signedIn: false });
  }
  renderSignedInAccount();
  updateLivePanel(); // not awaited — the poll carries on

  // BE / RP / champions-owned for the signed-in account — the main process has
  // already persisted this onto the matched card; mirror it onto our in-memory
  // copy so it shows right away without a full account reload.
  if (signedInAccountStatus.inventory && signedInAccountStatus.matchedAccountId) {
    const matched = accounts.find((a) => a.id === signedInAccountStatus.matchedAccountId);
    if (matched && !sameInventory(matched.inventory, signedInAccountStatus.inventory)) {
      matched.inventory = signedInAccountStatus.inventory;
      // Skip the re-render if someone's mid-edit in a notes box (a full render
      // rebuilds every card and would drop their unsaved text) — the new
      // numbers land on the next render regardless.
      if (!(document.activeElement && document.activeElement.tagName === 'TEXTAREA')) render();
    }
  }

  // Loot — same mirroring as inventory (stored as account.loot), but a newer
  // read with the same counts is taken too, so the card's age stays current.
  const freshLoot = signedInAccountStatus.loot;
  if (freshLoot && signedInAccountStatus.matchedAccountId) {
    const matched = accounts.find((a) => a.id === signedInAccountStatus.matchedAccountId);
    if (matched && !(sameLoot(matched.loot, freshLoot) && matched.loot.fetchedAt === freshLoot.fetchedAt)) {
      matched.loot = freshLoot;
      if (!(document.activeElement && document.activeElement.tagName === 'TEXTAREA')) render();
    }
  }

  // Decay — the main process stored any new reading and worked out the
  // matched card's Decay state; mirror it so the warning updates straight away.
  if (signedInAccountStatus.matchedAccountId) {
    const matched = accounts.find((a) => a.id === signedInAccountStatus.matchedAccountId);
    const fresh = signedInAccountStatus.decayState || null;
    if (matched && !sameDecayState(matched.decayState, fresh)) {
      matched.decayState = fresh;
      if (!(document.activeElement && document.activeElement.tagName === 'TEXTAREA')) render();
    }
  }

  // Honor + suspension / chat-restriction state — same mirroring as inventory.
  if (signedInAccountStatus.standing && signedInAccountStatus.standingAccountId) {
    const target = accounts.find((a) => a.id === signedInAccountStatus.standingAccountId);
    if (target && JSON.stringify(standingKey(target.standing)) !== JSON.stringify(standingKey(signedInAccountStatus.standing))) {
      target.standing = signedInAccountStatus.standing;
      if (!(document.activeElement && document.activeElement.tagName === 'TEXTAREA')) render();
    }
  }

  // Only the account that was actually just playing — never every card, and
  // never some other tracked account that happens to share the PC.
  if (signedInAccountStatus.gameJustEnded && signedInAccountStatus.matchedAccountId) {
    schedulePostGameRefresh(signedInAccountStatus.matchedAccountId);
  }

  // Real per-game LP change for a ranked (Solo/Duo, Flex or 5s) game that just ended (see
  // computeRankedLpDelta in lib/leagueClient/gameflow.js) — the main process has
  // already persisted it onto the matched account, so pull a fresh copy of
  // the accounts list to pick that up and show it on the card, in addition
  // to the transient flash below.
  if (signedInAccountStatus.lpDelta) {
    flashSignedInAccountNote(formatLpDeltaFlash(signedInAccountStatus.lpDelta));
    if (signedInAccountStatus.matchedAccountId) {
      // The capture is already in its Daily Record (recordCapturedGame in
      // lib/dailyRecords.js): take the changed days with it.
      applyFilledRecords(signedInAccountStatus.matchedAccountId, signedInAccountStatus.dailyRecordDays);
      setAccounts(await window.api.getAccounts());
      render();
    }
  }
}

function formatLpDeltaFlash(delta) {
  const queue = `${lpDeltaQueueName(delta)}: `;
  if (delta.remake) return `${queue}Remake — no LP change`;
  if (delta.promoted && delta.post) return `${queue}Promoted! ${rankLabel(delta.post)}`;
  if (delta.demoted && delta.post) return `${queue}Demoted to ${rankLabel(delta.post)}`;
  const lpChange = finiteOrNull(delta.lpChange);
  if (lpChange == null) return `${queue}Game recorded`;
  const sign = lpChange > 0 ? '+' : '';
  return `${queue}${sign}${lpChange} LP`;
}

function flashSignedInAccountNote(text) {
  const nameEl = el('activeAccountName');
  const original = nameEl.textContent;
  nameEl.textContent = `${text}`;
  setTimeout(() => { nameEl.textContent = original; }, 8000);
}

// What the tray icon shows: the signed-in account and its day so far (all
// ranked queues together). Only sent when it actually changes.
let lastTrayStatus = '';
function pushTrayStatus() {
  const status = signedInAccountStatus;
  let signedIn = null;
  let today = null;
  if (status && status.signedIn) {
    signedIn = status.matchedAccountType ? `${status.ign} (${status.matchedAccountType})` : status.ign;
    const account = status.matchedAccountId && accounts.find((a) => a.id === status.matchedAccountId);
    if (account) today = trayTodayText(account);
  }
  const payload = JSON.stringify({ signedIn, today });
  if (payload === lastTrayStatus || !window.api.setTrayStatus) return;
  lastTrayStatus = payload;
  window.api.setTrayStatus({ signedIn, today });
}

export function renderSignedInAccount() {
  pushTrayStatus();
  const widget = el('activeAccountWidget');
  if (accounts.length === 0) {
    widget.classList.add('hidden');
    return;
  }
  widget.classList.remove('hidden');

  const icon = el('activeAccountIcon');
  const nameEl = el('activeAccountName');
  const status = signedInAccountStatus;

  if (!status || !status.signedIn) {
    widget.classList.add('offline');
    widget.classList.remove('clickable');
    icon.classList.add('hidden');
    nameEl.textContent = 'Not signed in on this PC';
    widget.onclick = null;
    widget.removeAttribute('role');
    widget.removeAttribute('tabindex');
    widget.removeAttribute('aria-label');
    el('activeAccountSignOutBtn').classList.add('hidden');
    return;
  }

  widget.classList.remove('offline');
  icon.classList.toggle('hidden', !status.profileIcon);
  if (status.profileIcon) icon.src = status.profileIcon;
  el('activeAccountSignOutBtn').classList.remove('hidden');

  nameEl.textContent = status.matchedAccountType ? `${status.ign} — ${status.matchedAccountType}` : `${status.ign} (not tracked)`;

  if (status.matchedAccountId) {
    widget.classList.add('clickable');
    widget.onclick = () => jumpToCard(status.matchedAccountId);
    widget.setAttribute('role', 'button');
    widget.tabIndex = 0;
    widget.setAttribute('aria-label', `Signed in: ${nameEl.textContent}. Jump to its card`);
  } else {
    widget.classList.remove('clickable');
    widget.onclick = null;
    widget.removeAttribute('role');
    widget.removeAttribute('tabindex');
    widget.removeAttribute('aria-label');
  }
}

// Ends the current sign-in session via the Riot Client's own local API (see
// riotclient:signOut / endRiotClientSession in lib/riotClient.js) — a real
// logout, not a process close standing in for one. Verified live: the
// running client reacts on its own and drops straight to its login screen,
// no relaunch needed.
async function signOutSignedInAccount(e) {
  e.stopPropagation(); // the widget itself is also a click target (jumps to card)

  const ign = signedInAccountStatus && signedInAccountStatus.ign;
  const confirmed = confirm(
    `Sign out${ign ? ` of ${ign}` : ''}? If you're currently in champion select or a match, ` +
    'this will disconnect you and may count as leaving.'
  );
  if (!confirmed) return;

  const btn = el('activeAccountSignOutBtn');
  btn.disabled = true;
  const original = btn.textContent;
  // Worst case (League still closing + a few sign-out retries) can run a
  // good few seconds — spell it out rather than leaving a bare "…" up long
  // enough to look stuck.
  btn.textContent = 'Signing out…';

  const result = await window.api.signOutRiotClient();
  if (!result.ok) alert(`Couldn't sign out: ${result.error}`);

  // Give the client a moment to actually react to the session ending
  // before polling status — the normal 15s interval would eventually catch
  // it too, but this feels instant instead of leaving a stale "signed in"
  // state up for a while.
  setTimeout(async () => {
    await refreshSignedInAccount();
    btn.disabled = false;
    btn.textContent = original;
  }, 2000);
}

// Local-only and cheap (no Riot API involved), so this can poll far more
// often than the account cards do — it's just asking the League Client
// running on this PC who's currently signed in.
export function startSignedInAccountPolling() {
  refreshSignedInAccount();
  setInterval(() => refreshSignedInAccount(), SIGNED_IN_ACCOUNT_POLL_MS);
}

export function setupSignedInAccountWidget() {
  el('activeAccountSignOutBtn').addEventListener('click', signOutSignedInAccount);
  // Enter/Space on the widget, when it links to a card.
  el('activeAccountWidget').addEventListener('keydown', (e) => {
    const widget = e.currentTarget;
    if (widget.onclick && e.target === widget && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      widget.onclick();
    }
  });
}
