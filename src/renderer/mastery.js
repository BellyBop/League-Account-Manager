// ---------------------------------------------------------------------------
// The mastery widget: top champion mastery across every Account, refreshed
// on demand (the main process computes and stores it).
//
// Interface: loadMastery() at start-up, renderMastery(), refreshMastery(),
// syncMastery() after refreshing every Account.
// ---------------------------------------------------------------------------

import { el, accounts, timeAgo } from './shared.js';

let mastery = null;

export async function loadMastery() {
  mastery = await window.api.getMastery();
}

// After a refresh of every Account: picks up any Account that's newly known
// to the widget, with one check for the whole batch.
export async function syncMastery() {
  mastery = await window.api.syncMastery();
  renderMastery();
}

export function renderMastery() {
  const widget = el('masteryWidget');
  // Keep the widget (and its ↻ button) visible whenever there's an account to
  // compute it for — hiding it entirely whenever data's missing would strand
  // anyone whose last refresh attempt failed, with no way to retry.
  if (accounts.length === 0) {
    widget.classList.add('hidden');
    return;
  }
  widget.classList.remove('hidden');

  const chipsEl = el('masteryChips');
  chipsEl.innerHTML = '';

  const hasData = mastery && mastery.topChampions && mastery.topChampions.length > 0;
  if (hasData) {
    for (const champ of mastery.topChampions) {
      const chip = document.createElement('span');
      chip.className = 'mastery-chip';
      // Mastery data computed before this feature existed won't have
      // championIcon yet (it'll show up once the weekly/manual refresh
      // recomputes it) — falls back to the text-only chip rather than an
      // empty gap where the picture would be.
      if (champ.championIcon) {
        const img = document.createElement('img');
        img.className = 'mastery-chip-icon';
        img.src = champ.championIcon;
        img.alt = '';
        // A renamed/retired champion key 404ing shouldn't leave a broken-image
        // glyph sitting in the chip — just drop back to text-only for that one.
        img.addEventListener('error', () => img.remove(), { once: true });
        chip.appendChild(img);
      }
      const label = document.createElement('span');
      label.textContent = `${champ.championName}: ${champ.total.toLocaleString()}`;
      chip.appendChild(label);
      chipsEl.appendChild(chip);
    }
    el('masteryUpdated').textContent = `Updated ${timeAgo(mastery.fetchedAt)}`;
  } else {
    const chip = document.createElement('span');
    chip.className = 'mastery-chip';
    chip.textContent = 'Not calculated yet — click ↻';
    chipsEl.appendChild(chip);
    el('masteryUpdated').textContent = '';
  }
}

export async function refreshMastery() {
  const btn = el('masteryRefreshBtn');
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = '…';
  mastery = await window.api.refreshMastery();
  renderMastery();
  btn.textContent = original;
  btn.disabled = false;
}
