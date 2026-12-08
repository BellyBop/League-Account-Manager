// ---------------------------------------------------------------------------
// Renderer entry: init, event wiring, the account modal (with the focus and
// close handling every modal shares) and the Signed-in Account widget.
// All privileged work (file IO, Riot API) goes through window.api (preload).
// Loaded as <script type="module">; feature modules live in ./renderer/ and
// shared state/helpers in ./renderer/shared.js. No feature module imports
// this one: the functions they call here are handed over in entryActions.
// ---------------------------------------------------------------------------

import {
  el, accounts, settings, regions, setAccounts, setSettings, setRegions, finiteOrNull,
  friendlyError, DEFAULT_ACCOUNT_TYPE, APEX_TIERS, rankLabel, lpDeltaQueueName, normalizeTagList,
  accountTags, tagChip, MAX_TAGS, setSortBy, signedInAccountStatus, setSignedInAccountStatus,
  setAppVersion, setKeyKnownGood, entryActions, keyFormatInvalid,
} from './renderer/shared.js';
import { refreshAll, refreshOne, undoDelete } from './renderer/accountActions.js';
import { render } from './renderer/accountList.js';
import {
  exportBackup, importBackup, handleUndoLastRestore, setBackupPassphrase, clearBackupPassphrase,
  chooseCloudFolder, chooseLocalFolder, cloudBackupNow, cloudRestore, exportCsv,
} from './renderer/backup.js';
import { standingKey, sameInventory, jumpToCard } from './renderer/cards.js';
import {
  closeCollectionModal, loadChampionCatalog, renderCollectionGrid,
} from './renderer/collection.js';
import { setSearchText, allTagsInUse, setupFilterPanel } from './renderer/filters.js';
import { openFindModal, renderFindResults } from './renderer/find.js';
import { setGameView, closeGameModal } from './renderer/gameDetails.js';
import { updateLivePanel } from './renderer/liveGame.js';
import { loadMastery, refreshMastery, renderMastery } from './renderer/mastery.js';
import {
  applyAppearance, setupAppearance, openSettings, closeSettings, toggleCloudBackupEnabled,
  toggleLocalIncludePasswords, toggleCloudIncludePasswords, saveSettings, ZOOM_STEP, adjustZoom,
  applyDensity, applyZoomLevel, toggleDensity,
} from './renderer/settings.js';
import { trayTodayText } from './renderer/today.js';

let editingId = null; // null => adding a new account
// Tags being edited in the account modal (see setupTagEditor).
let modalTags = [];

const SIGNED_IN_ACCOUNT_POLL_MS = 15000;

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
async function init() {
  setRegions(await window.api.getRegions());
  setSettings(await window.api.getSettings());
  // If the account list can't be read at all (e.g. the file is locked by
  // another program and couldn't be set aside — see getAccounts in
  // lib/store.js), say so and keep the rest of the app working, rather than
  // leaving a blank window that ignores every click.
  try {
    setAccounts(await window.api.getAccounts());
  } catch (e) {
    setAccounts([]);
    el('loadError').classList.remove('hidden');
  }
  await loadMastery();
  setAppVersion(await window.api.getAppVersion());
  await loadChampionCatalog();

  populateRegionSelect(el('fieldRegion'));
  populateRegionSelect(el('fieldDefaultRegion'));

  wireEvents();
  applyAppearance();
  applyDensity();
  applyZoomLevel(settings.zoomLevel || 0);
  render();
  renderMastery();

  // A key already sitting in settings from a previous launch never goes
  // through saveSettings()'s validate-and-clear-the-banner step — without
  // this, the banner would wait on a full account refresh (slow, and can
  // fail for reasons unrelated to the key) before confirming a key that's
  // actually fine. One cheap call up front settles it immediately. Not
  // awaited so it doesn't delay showing cached cards.
  if (!keyFormatInvalid()) {
    window.api.validateApiKey().then((check) => {
      if (check.ok) {
        setKeyKnownGood(true);
        render();
      }
    });
  }

  refreshAll(); // pull fresh data on launch (uses cache instantly, then updates)

  // Local-only and cheap (no Riot API involved), so this can poll far more
  // often than the account cards do — it's just asking the League Client
  // running on this PC who's currently signed in.
  refreshSignedInAccount();
  setInterval(() => refreshSignedInAccount(), SIGNED_IN_ACCOUNT_POLL_MS);
  scheduleMidnightRefresh();

  // Auto-update: the main process pushes status as it checks / downloads a new
  // release; show a banner once one's ready to install.
  window.api.onUpdateStatus(applyUpdateStatus);
  applyUpdateStatus(await window.api.getUpdateStatus());
}

function applyUpdateStatus(state) {
  const banner = el('updateBanner');
  const text = el('updateBannerText');
  const restartBtn = el('updateRestartBtn');
  if (!state || state.status === 'idle' || state.status === 'checking' || state.status === 'error') {
    banner.classList.add('hidden');
    return;
  }
  if (state.status === 'downloading') {
    banner.classList.remove('hidden');
    restartBtn.classList.add('hidden');
    text.textContent = `Downloading update${state.version ? ` ${state.version}` : ''}…${state.percent ? ` ${state.percent}%` : ''}`;
    return;
  }
  if (state.status === 'ready') {
    banner.classList.remove('hidden');
    restartBtn.classList.remove('hidden');
    text.textContent = `Update ${state.version || ''} ready — restart to apply.`;
  }
}

function populateRegionSelect(select) {
  select.innerHTML = '';
  for (const [key, r] of Object.entries(regions)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = r.label;
    select.appendChild(opt);
  }
}

// ---------------------------------------------------------------------------
// Signed-in Account widget
// ---------------------------------------------------------------------------
// Who's currently signed in to the Riot/League Client on this PC — local
// machine state Riot's web API can't see, so this only works while that
// client is actually running here (see lib/leagueClient/).
let signedInRefreshRunning = false;
let signedInRefreshForcePending = false;

async function refreshSignedInAccount(forceInventory) {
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

// Riot's match API needs a little time to process a game that just ended —
// refreshing the instant the client reports "game over" often still misses
// it, so this waits before pulling the card's data.
const POST_GAME_REFRESH_DELAY_MS = 15000;
let scheduledPostGameRefreshFor = null;

function schedulePostGameRefresh(accountId) {
  if (scheduledPostGameRefreshFor === accountId) return; // already queued for this game
  scheduledPostGameRefreshFor = accountId;
  setTimeout(() => {
    scheduledPostGameRefreshFor = null;
    refreshOne(accountId);
  }, POST_GAME_REFRESH_DELAY_MS);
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

// The app can run for days (tray mode), so at local midnight the cards are
// redrawn — yesterday's W/L, LP and playtime drop off straight away (see
// todayDataIsCurrent) — and every account is refreshed for the new day.
function scheduleMidnightRefresh() {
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

function renderSignedInAccount() {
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

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------
// The Type dropdown lists Smurf and Main, but older data and backups can hold
// any text. Setting a select to a value it has no option for leaves it empty
// (which saves as the default), so an unlisted stored type gets an option of
// its own while that Account is open. It is removed on the next open.
function setAccountTypeField(accountType) {
  const select = el('fieldAccountType');
  for (const opt of select.querySelectorAll('option')) {
    if (opt.dataset.unlisted !== undefined) opt.remove();
  }
  const listed = [...select.querySelectorAll('option')].some((opt) => opt.value === accountType);
  if (!listed) {
    const opt = document.createElement('option');
    opt.value = accountType;
    opt.textContent = accountType;
    opt.dataset.unlisted = '';
    select.appendChild(opt);
  }
  select.value = accountType;
}

function openAccountModal(id) {
  editingId = id || null;
  const isEdit = Boolean(id);
  el('accountModalTitle').textContent = isEdit ? 'Edit account' : 'Add account';

  // The password field always opens blank, whether adding or editing — a
  // saved password is never decrypted just to redisplay it. Leaving it
  // blank on save means "keep whatever's already saved"; the "remove saved
  // password" checkbox is the only way to clear one, and only makes sense
  // (and only shows) when editing an account that actually has one.
  el('fieldPassword').value = '';
  el('fieldRemovePassword').checked = false;

  if (isEdit) {
    const a = accounts.find((x) => x.id === id);
    setAccountTypeField(a.accountType || DEFAULT_ACCOUNT_TYPE);
    el('fieldRiotId').value = a.riotId || '';
    el('fieldRegion').value = a.region || settings.defaultRegion;
    el('fieldEmail').value = a.email || '';
    el('fieldLoginUsername').value = a.loginUsername || '';
    el('fieldGoalTier').value = (a.goal && a.goal.tier) || '';
    el('fieldGoalDivision').value = (a.goal && a.goal.rank) || 'IV';
    el('fieldNotes').value = a.notes || '';
    setModalTags(accountTags(a));
    el('fieldRemovePasswordRow').classList.toggle('hidden', !a.hasPassword);
  } else {
    setAccountTypeField(DEFAULT_ACCOUNT_TYPE);
    el('fieldRiotId').value = '';
    el('fieldRegion').value = settings.defaultRegion || 'oce';
    el('fieldEmail').value = '';
    el('fieldLoginUsername').value = '';
    el('fieldGoalTier').value = '';
    el('fieldGoalDivision').value = 'IV';
    el('fieldNotes').value = '';
    setModalTags([]);
    el('fieldRemovePasswordRow').classList.add('hidden');
  }
  updateGoalDivisionField();
  el('accountModal').classList.remove('hidden');
  el('fieldAccountType').focus();
}

function updateGoalDivisionField() {
  const tier = el('fieldGoalTier').value;
  el('fieldGoalDivision').disabled = !tier || APEX_TIERS.includes(tier);
}

function renderModalTags() {
  const editor = el('fieldTags');
  const input = el('fieldTagInput');
  for (const chip of [...editor.querySelectorAll('.tag-chip')]) chip.remove();
  modalTags.forEach((tag, i) => {
    const chip = tagChip(tag);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'tag-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove tag ${tag}`);
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      modalTags.splice(i, 1);
      renderModalTags();
      input.focus();
    });
    chip.appendChild(remove);
    editor.insertBefore(chip, input);
  });
  input.placeholder = modalTags.length ? '' : 'Add a tag…';
  input.disabled = modalTags.length >= MAX_TAGS;
  if (input.disabled) input.placeholder = `Up to ${MAX_TAGS} tags`;
}

// Adds whatever's typed (split on commas) to the modal's tag list.
function commitTagInput() {
  const input = el('fieldTagInput');
  const typed = input.value.split(',');
  input.value = '';
  const next = normalizeTagList([...modalTags, ...typed]);
  if (next.length !== modalTags.length) {
    modalTags = next;
    renderModalTags();
  }
}

function setModalTags(tags) {
  modalTags = normalizeTagList(tags);
  el('fieldTagInput').value = '';
  // Suggest tags already used on other accounts.
  const list = el('tagSuggestions');
  list.innerHTML = '';
  for (const tag of allTagsInUse()) list.appendChild(new Option(tag));
  renderModalTags();
}

function setupTagEditor() {
  const editor = el('fieldTags');
  const input = el('fieldTagInput');
  editor.addEventListener('click', (e) => { if (e.target === editor) input.focus(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      // Enter adds a tag instead of submitting/closing anything.
      if (input.value.trim()) {
        e.preventDefault();
        commitTagInput();
      } else if (e.key === ',') {
        e.preventDefault();
      }
    } else if (e.key === 'Backspace' && !input.value && modalTags.length) {
      modalTags.pop();
      renderModalTags();
    }
  });
  // Pasting "a, b, c" or picking a suggestion that contains a comma.
  input.addEventListener('input', () => { if (input.value.includes(',')) commitTagInput(); });
  // Anything typed but not yet committed still counts when focus leaves.
  input.addEventListener('blur', () => { if (input.value.trim()) commitTagInput(); });
}

const MODAL_CLOSERS = {
  accountModal: () => closeAccountModal(),
  settingsModal: () => closeSettings(),
  collectionModal: () => closeCollectionModal(),
  gameModal: () => closeGameModal(),
};

function closeOverlay(overlay) {
  const close = MODAL_CLOSERS[overlay.id];
  if (close) close();
  else overlay.classList.add('hidden');
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function visibleFocusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter((n) => n.offsetParent !== null || n === document.activeElement);
}

// Standard modal-dialog focus behaviour, for every .modal-overlay at once:
// opening one moves focus into it, Tab/Shift+Tab stay inside it, and closing
// it puts focus back where it was. Watches the 'hidden' class rather than
// hooking every open/close function, so new modals get it for free.
function setupModalFocus() {
  const returnFocus = new Map();
  const observer = new MutationObserver((mutations) => {
    for (const { target } of mutations) {
      const open = !target.classList.contains('hidden');
      if (open && !returnFocus.has(target)) {
        returnFocus.set(target, document.activeElement);
        // After the opener has finished filling the form in.
        setTimeout(() => {
          if (target.contains(document.activeElement)) return;
          const first = visibleFocusables(target)[0];
          if (first) first.focus();
        }, 0);
      } else if (!open && returnFocus.has(target)) {
        const previous = returnFocus.get(target);
        returnFocus.delete(target);
        if (previous && document.contains(previous) && typeof previous.focus === 'function') previous.focus();
      }
    }
  });
  for (const overlay of document.querySelectorAll('.modal-overlay')) {
    observer.observe(overlay, { attributes: true, attributeFilter: ['class'] });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const open = [...document.querySelectorAll('.modal-overlay:not(.hidden)')].pop();
    if (!open) return;
    const items = visibleFocusables(open);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || !open.contains(document.activeElement))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !open.contains(document.activeElement))) {
      e.preventDefault();
      first.focus();
    }
  });
}

function closeAccountModal() {
  el('accountModal').classList.add('hidden');
  el('fieldPassword').value = '';
  editingId = null;
}

async function saveAccountModal() {
  const accountType = el('fieldAccountType').value.trim() || DEFAULT_ACCOUNT_TYPE;
  const riotId = el('fieldRiotId').value.trim();
  const region = el('fieldRegion').value;
  const email = el('fieldEmail').value.trim();
  const loginUsername = el('fieldLoginUsername').value.trim();
  const password = el('fieldPassword').value;
  const removePassword = el('fieldRemovePassword').checked;
  const goalTier = el('fieldGoalTier').value;
  const goalDivision = el('fieldGoalDivision').value;
  const notes = el('fieldNotes').value;
  commitTagInput(); // a tag typed but not yet entered still counts
  const tags = [...modalTags];

  if (!riotId.includes('#')) {
    alert('Riot ID must be in the form GameName#TAG (e.g. Faker#KR1).');
    return;
  }

  // The main process enforces Account Identity on add and edit; a refusal
  // comes back as { ok: false, error } and the modal stays open.
  const fields = { accountType, riotId, region, email, loginUsername, notes, tags };
  let targetId = editingId;
  const result = editingId
    ? await window.api.updateAccount(editingId, fields)
    : await window.api.addAccount(fields);
  if (!result || !result.ok) {
    alert(friendlyError(result && result.error));
    return;
  }
  if (!editingId) {
    setAccounts(result.accounts);
    targetId = accounts[accounts.length - 1].id;
  }

  // A typed password always wins over the checkbox — blank means "leave
  // whatever's saved alone", so setAccountPassword only needs to run when
  // there's actually a change to make.
  if (password || removePassword) {
    const pwResult = await window.api.setAccountPassword(targetId, password);
    if (!pwResult.ok) {
      alert(`Everything else saved, but the password didn't: ${pwResult.error}`);
    }
  }

  if (goalTier) {
    await window.api.setAccountGoal(targetId, goalTier, goalDivision);
  } else {
    await window.api.clearAccountGoal(targetId);
  }
  setAccounts(await window.api.getAccounts());

  closeAccountModal();
  render();
  refreshOne(targetId);
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
// Generic "ⓘ" reveal — toggles the hidden hint text named in
// data-info-target, rather than the Settings screen showing every
// explanation up front whether or not anyone wants to read it right now.
function wireInfoButtons() {
  document.querySelectorAll('.info-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const target = document.getElementById(btn.dataset.infoTarget);
      if (target) target.classList.toggle('hidden');
    });
  });
}

function wireEvents() {
  wireInfoButtons();
  el('addBtn').addEventListener('click', () => openAccountModal(null));
  el('addFirstBtn').addEventListener('click', () => openAccountModal(null));
  el('refreshAllBtn').addEventListener('click', refreshAll);
  el('settingsBtn').addEventListener('click', openSettings);
  el('activeAccountSignOutBtn').addEventListener('click', signOutSignedInAccount);
  el('densityToggleBtn').addEventListener('click', toggleDensity);

  el('accountCancelBtn').addEventListener('click', closeAccountModal);
  el('accountSaveBtn').addEventListener('click', saveAccountModal);
  el('fieldGoalTier').addEventListener('change', updateGoalDivisionField);
  el('settingsCancelBtn').addEventListener('click', closeSettings);
  el('settingsSaveBtn').addEventListener('click', saveSettings);

  el('openSettingsFromWarning').addEventListener('click', (e) => { e.preventDefault(); openSettings(); });
  el('devPortalLink').addEventListener('click', (e) => {
    e.preventDefault();
    window.api.openExternal('https://developer.riotgames.com/');
  });

  el('checkUpdateLink').addEventListener('click', async (e) => {
    e.preventDefault();
    el('updateCheckResult').textContent = ' checking…';
    const state = await window.api.checkForUpdate();
    // The real outcome arrives via the pushed update:status event; this is just
    // immediate acknowledgement plus the "you're on the latest" / dev-build case.
    if (state.status === 'idle') el('updateCheckResult').textContent = " you're up to date";
    else if (state.status === 'error') el('updateCheckResult').textContent = ' check failed';
    else el('updateCheckResult').textContent = '';
  });

  el('searchInput').addEventListener('input', (e) => {
    setSearchText(e.target.value.trim().toLowerCase());
    el('searchClearBtn').classList.toggle('hidden', !e.target.value);
    render();
  });
  el('searchClearBtn').addEventListener('click', () => {
    el('searchInput').value = '';
    setSearchText('');
    el('searchClearBtn').classList.add('hidden');
    el('searchInput').focus();
    render();
  });
  setupFilterPanel();
  setupTagEditor();
  setupAppearance();
  el('exportCsvBtn').addEventListener('click', exportCsv);
  el('findBtn').addEventListener('click', openFindModal);
  el('gameModalCloseBtn').addEventListener('click', () => closeOverlay(el('gameModal')));
  // Scoreboard / Gold / XP tabs: click, or arrow keys between them.
  const gameTabs = [...document.querySelectorAll('.game-tab')];
  for (const tab of gameTabs) {
    tab.addEventListener('click', () => setGameView(tab.dataset.view));
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const i = gameTabs.indexOf(tab);
      const next = gameTabs[(i + (e.key === 'ArrowRight' ? 1 : gameTabs.length - 1)) % gameTabs.length];
      next.focus();
      setGameView(next.dataset.view);
    });
  }
  el('findCloseBtn').addEventListener('click', () => el('findModal').classList.add('hidden'));
  el('findInput').addEventListener('input', (e) => renderFindResults(e.target.value));
  if (window.api.onTrayRefreshAll) window.api.onTrayRefreshAll(() => refreshAll());
  // Enter/Space on the active-account widget, when it links to a card.
  el('activeAccountWidget').addEventListener('keydown', (e) => {
    const widget = e.currentTarget;
    if (widget.onclick && e.target === widget && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      widget.onclick();
    }
  });
  el('sortBy').addEventListener('change', (e) => {
    setSortBy(e.target.value);
    render();
  });

  el('masteryRefreshBtn').addEventListener('click', refreshMastery);
  el('exportBackupBtn').addEventListener('click', exportBackup);
  el('importBackupBtn').addEventListener('click', importBackup);
  el('openAutoBackupBtn').addEventListener('click', async () => {
    const result = await window.api.openAutoBackupFolder();
    if (!result.ok) alert("That folder isn't reachable right now (unplugged drive, permissions?).");
  });
  el('chooseAutoFolderBtn').addEventListener('click', chooseLocalFolder);
  el('undoLastRestoreBtn').addEventListener('click', handleUndoLastRestore);
  el('fieldLocalIncludePasswords').addEventListener('change', (e) => toggleLocalIncludePasswords(e.target.checked));
  el('setBackupPassphraseBtn').addEventListener('click', setBackupPassphrase);
  el('clearBackupPassphraseBtn').addEventListener('click', clearBackupPassphrase);
  el('fieldCloudBackupEnabled').addEventListener('change', (e) => toggleCloudBackupEnabled(e.target.checked));
  el('fieldCloudIncludePasswords').addEventListener('change', (e) => toggleCloudIncludePasswords(e.target.checked));
  el('chooseCloudFolderBtn').addEventListener('click', chooseCloudFolder);
  el('openCloudFolderBtn').addEventListener('click', async () => {
    const result = await window.api.openCloudBackupFolder();
    if (result.ok) return;
    alert(result.error === 'NO_FOLDER'
      ? 'Choose a cloud backup folder first.'
      : "That folder isn't reachable right now (unplugged drive, permissions?).");
  });
  el('cloudBackupNowBtn').addEventListener('click', cloudBackupNow);
  el('cloudRestoreBtn').addEventListener('click', cloudRestore);
  el('undoToastBtn').addEventListener('click', undoDelete);

  el('collectionCloseBtn').addEventListener('click', closeCollectionModal);
  el('collectionSearch').addEventListener('input', (e) => renderCollectionGrid(e.target.value));

  el('updateRestartBtn').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = 'Restarting…';
    await window.api.installUpdate();
  });

  // Close modals on overlay click / Escape — through each modal's own close
  // function where it has one, so e.g. a typed password is cleared and the
  // edit target reset, not just hidden.
  for (const overlay of document.querySelectorAll('.modal-overlay')) {
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeOverlay(overlay); });
  }
  setupModalFocus();
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-overlay:not(.hidden)').forEach(closeOverlay);
      return;
    }

    if (!(e.ctrlKey || e.metaKey)) return;

    // Zoom: fine while a modal's open (unlike the shortcuts below) since it
    // can't collide with typing in a form field.
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      adjustZoom(ZOOM_STEP);
      return;
    }
    if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      adjustZoom(-ZOOM_STEP);
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      applyZoomLevel(0);
      return;
    }

    // Don't hijack these while a modal's open — the user's likely mid-form.
    if (document.querySelector('.modal-overlay:not(.hidden)')) return;

    const key = e.key.toLowerCase();
    if (key === 'f') {
      e.preventDefault();
      el('searchInput').focus();
      el('searchInput').select();
    } else if (key === 'n') {
      e.preventDefault();
      openAccountModal(null);
    } else if (key === 'r') {
      e.preventDefault();
      refreshAll();
    }
  });

  // Ctrl+scroll to zoom — same convention as browsers. { passive: false } is
  // required so preventDefault() can actually stop the page from scrolling
  // while zooming.
  document.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    adjustZoom(e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP);
  }, { passive: false });
}

// Handed to the feature modules (see entryActions in ./renderer/shared.js).
entryActions.openAccountModal = openAccountModal;
entryActions.renderSignedInAccount = renderSignedInAccount;
entryActions.refreshSignedInAccount = refreshSignedInAccount;

init();
