// Decay on cards (see GLOSSARY.md): a Diamond+ card warns when its Solo/Duo
// Decay is 7 or fewer days away, asks for a sign-in when the stored reading is
// stale or its countdown has run out, and says "Decaying" when Riot marks the
// Account inactive and there is no countdown still running.
//
// The state itself (account.decayState) is worked out in the main process by
// lib/decay.js's decayState and sent with each Account; this module only
// shows it.
//
// Interface: buildDecayWarning(account) for the card; sameDecayState(a, b)
// for the signed-in mirror.

// Warn at 7 or fewer days; red from 3, where the optional notification fires
// (NOTIFY_DAYS in lib/decay.js). Top-level names carry a DECAY_ prefix because
// the test loader links every renderer module into one scope.
const DECAY_WARN_DAYS = 7;
const DECAY_URGENT_DAYS = 3;

// Same Decay state: null, or { kind: 'countdown', daysLeft }
// | { kind: 'stale', reason? } | { kind: 'decaying' }.
export function sameDecayState(a, b) {
  if (!a || !b) return (a || null) === (b || null);
  return a.kind === b.kind && a.daysLeft === b.daysLeft && a.reason === b.reason;
}

function decayLine(state) {
  if (state.kind === 'decaying') {
    return { icon: '⚠️', text: 'Decaying', title: 'Riot marks this account inactive in Solo/Duo: its rank is decaying. Play a ranked Solo/Duo game.' };
  }
  if (state.kind === 'stale') {
    const why = state.reason === 'expired'
      ? 'The last Days Until Decay reading has run out, but Riot doesn\'t mark this account inactive.'
      : 'A Solo/Duo game was played since Days Until Decay was last read.';
    return { icon: '🔄', text: 'Sign in to update Decay', title: `${why} Sign in to this account to read it again.` };
  }
  const days = state.daysLeft;
  return {
    icon: '⏳',
    text: days === 0 ? 'Decay starts today' : `Decay in ${days} day${days === 1 ? '' : 's'}`,
    title: 'Days until Solo/Duo Decay, as the League Client last reported it, counted down since. Play a ranked Solo/Duo game to add days.',
  };
}

// The card's Decay warning, or null when there is nothing to warn about
// (no state, or more than 7 days left).
export function buildDecayWarning(account) {
  const state = account.decayState;
  if (!state || (state.kind === 'countdown' && state.daysLeft > DECAY_WARN_DAYS)) return null;
  const { icon, text, title } = decayLine(state);
  const block = document.createElement('div');
  const urgent = state.kind === 'decaying' || (state.kind === 'countdown' && state.daysLeft <= DECAY_URGENT_DAYS);
  block.className = `decay-warning ${urgent ? 'decay-urgent' : ''}`.trim();
  block.setAttribute('role', 'status');
  block.textContent = `${icon} ${text}`;
  block.title = title;
  return block;
}
