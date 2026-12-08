// ---------------------------------------------------------------------------
// Update banner: auto-update status pushed by the main process (downloading,
// ready to install), the restart button, and Settings' "check for updates".
//
// Interface: setupUpdateBanner() wires the buttons once at start-up,
// watchUpdateStatus() shows the current status and follows later pushes.
// ---------------------------------------------------------------------------

import { el } from './shared.js';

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

// Auto-update: the main process pushes status as it checks / downloads a new
// release; show a banner once one's ready to install.
export async function watchUpdateStatus() {
  window.api.onUpdateStatus(applyUpdateStatus);
  applyUpdateStatus(await window.api.getUpdateStatus());
}

export function setupUpdateBanner() {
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

  el('updateRestartBtn').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = 'Restarting…';
    await window.api.installUpdate();
  });
}
