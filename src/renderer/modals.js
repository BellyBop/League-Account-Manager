// ---------------------------------------------------------------------------
// What every modal shares: closing through the modal's own close function
// (backdrop click, Escape) and standard dialog focus handling.
//
// Interface: closeOverlay(overlay), setupModals() once at start-up.
// ---------------------------------------------------------------------------

import { closeAccountModal } from './accountModal.js';
import { closeCollectionModal } from './collection.js';
import { closeGameModal } from './gameDetails.js';
import { closeSettings } from './settings.js';

const MODAL_CLOSERS = {
  accountModal: () => closeAccountModal(),
  settingsModal: () => closeSettings(),
  collectionModal: () => closeCollectionModal(),
  gameModal: () => closeGameModal(),
};

export function closeOverlay(overlay) {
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

// Close modals on overlay click (Escape is wired with the other keyboard
// shortcuts in the entry) — through each modal's own close function where it
// has one, so e.g. a typed password is cleared and the edit target reset, not
// just hidden.
export function setupModals() {
  for (const overlay of document.querySelectorAll('.modal-overlay')) {
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeOverlay(overlay); });
  }
  setupModalFocus();
}
