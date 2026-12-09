// ---------------------------------------------------------------------------
// Renderer entry: init and event wiring. All privileged work (file IO, Riot
// API) goes through window.api (preload). Loaded as <script type="module">;
// feature modules live in ./renderer/ and shared state/helpers in
// ./renderer/shared.js. No feature module imports this one: the functions
// they call back into (the account modal, the Signed-in Account widget) are
// handed over in entryActions.
// ---------------------------------------------------------------------------

import {
  el, settings, regions, setAccounts, setSettings, setRegions, setSortBy, setAppVersion,
  setKeyKnownGood, entryActions, keyFormatInvalid,
} from './renderer/shared.js';
import { openAccountModal, setupAccountModal } from './renderer/accountModal.js';
import { refreshAll, undoDelete } from './renderer/accountActions.js';
import { render } from './renderer/accountList.js';
import {
  exportBackup, importBackup, handleUndoLastRestore, setBackupPassphrase, clearBackupPassphrase,
  chooseCloudFolder, chooseLocalFolder, cloudBackupNow, cloudRestore, exportCsv,
} from './renderer/backup.js';
import {
  closeCollectionModal, loadChampionCatalog, renderCollectionGrid,
} from './renderer/collection.js';
import { setSearchText, setupFilterPanel } from './renderer/filters.js';
import { openFindModal, renderFindResults } from './renderer/find.js';
import { setupGameTabs } from './renderer/gameDetails.js';
import { setupLootChecklist } from './renderer/loot.js';
import { loadMastery, refreshMastery, renderMastery } from './renderer/mastery.js';
import { closeOverlay, setupModals } from './renderer/modals.js';
import { scheduleMidnightRefresh } from './renderer/refreshSchedule.js';
import {
  applyAppearance, setupAppearance, openSettings, closeSettings, toggleCloudBackupEnabled,
  toggleLocalIncludePasswords, toggleCloudIncludePasswords, saveSettings, ZOOM_STEP, adjustZoom,
  applyDensity, applyZoomLevel, toggleDensity,
} from './renderer/settings.js';
import {
  refreshSignedInAccount, renderSignedInAccount, setupSignedInAccountWidget, startSignedInAccountPolling,
} from './renderer/signedInAccount.js';
import { setupUpdateBanner, watchUpdateStatus } from './renderer/updateBanner.js';
import { loadDailyRecords } from './renderer/dailyData.js';
import { setupStatsView, showView } from './renderer/stats.js';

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
  setupStatsView(); // shows whichever view was open last
  // Daily Records for the cards' Rank history (and the Stats tab): not
  // awaited, so the cards show at once; they redraw when it arrives. A
  // failed read just means no history is shown yet.
  loadDailyRecords().then(render, (e) => console.error('Daily Records unavailable:', e));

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

  startSignedInAccountPolling();
  scheduleMidnightRefresh();

  await watchUpdateStatus();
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
  el('densityToggleBtn').addEventListener('click', toggleDensity);

  setupAccountModal();
  setupSignedInAccountWidget();
  el('settingsCancelBtn').addEventListener('click', closeSettings);
  el('settingsSaveBtn').addEventListener('click', saveSettings);

  setupUpdateBanner();
  el('openSettingsFromWarning').addEventListener('click', (e) => { e.preventDefault(); openSettings(); });
  el('devPortalLink').addEventListener('click', (e) => {
    e.preventDefault();
    window.api.openExternal('https://developer.riotgames.com/');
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
  setupAppearance();
  setupLootChecklist(); // ticks re-sync each time Settings opens
  el('exportCsvBtn').addEventListener('click', exportCsv);
  el('findBtn').addEventListener('click', openFindModal);
  el('gameModalCloseBtn').addEventListener('click', () => closeOverlay(el('gameModal')));
  setupGameTabs();
  el('findCloseBtn').addEventListener('click', () => el('findModal').classList.add('hidden'));
  el('findInput').addEventListener('input', (e) => renderFindResults(e.target.value));
  if (window.api.onTrayRefreshAll) window.api.onTrayRefreshAll(() => refreshAll());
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

  setupModals();
  document.addEventListener('keydown', (e) => {
    // Escape closes through each modal's own close function (see closeOverlay).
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
      showView('accounts'); // search is on the Accounts view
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
