// Decay on cards (see GLOSSARY.md): a Diamond+ card warns when its Solo/Duo
// Decay is 7 or fewer days away, asks for a sign-in when the stored reading is
// stale, and says "Decaying" when Riot marks the Account inactive.
//
// Interface: buildDecayWarning(account) for the card; sameDecay(a, b) for the
// signed-in mirror. decayState(account, now) is a copy of lib/decay.js's (the
// renderer can't require it), kept in step by test/renderer/decay.test.js.

const DECAY_DAY_MS = 24 * 60 * 60 * 1000;
const DECAY_TIERS = ['DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'];
const DECAY_SOLO_QUEUE_ID = 420;
// Warn at 7 or fewer days; red from 3, where the optional notification fires
// (NOTIFY_DAYS in lib/decay.js). Top-level names carry a DECAY_ prefix because
// the test loader links every renderer module into one scope.
const DECAY_WARN_DAYS = 7;
const DECAY_URGENT_DAYS = 3;

function decayLocalDaysBetween(fromMs, toMs) {
  const midnight = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  return Math.round((midnight(toMs) - midnight(fromMs)) / DECAY_DAY_MS);
}

function newestSoloGameEnd(account) {
  const games = [
    ...((account.cache && Array.isArray(account.cache.games)) ? account.cache.games : []),
    ...((account.todayMatches && Array.isArray(account.todayMatches.matches)) ? account.todayMatches.matches : []),
  ];
  let newest = null;
  for (const g of games) {
    if (!g || g.queueId !== DECAY_SOLO_QUEUE_ID || g.remake || !Number.isFinite(g.gameEndTimestamp)) continue;
    if (newest == null || g.gameEndTimestamp > newest) newest = g.gameEndTimestamp;
  }
  return newest;
}

// Same reading (account.decay), like sameLoot.
export function sameDecay(a, b) {
  if (!a || !b) return a === b;
  return a.daysUntilDecay === b.daysUntilDecay && a.readAt === b.readAt && a.lastSoloGameAt === b.lastSoloGameAt;
}

// Same result as decayState in lib/decay.js: null, or
// { kind: 'countdown', daysLeft } | { kind: 'stale' } | { kind: 'decaying' }.
export function decayState(account, now) {
  const solo = account && account.cache && account.cache.solo;
  if (!solo || !DECAY_TIERS.includes(solo.tier)) return null;
  if (solo.inactive === true) return { kind: 'decaying' };
  const reading = account.decay;
  if (!reading) return null;
  const newest = newestSoloGameEnd(account);
  if (newest != null && newest > Math.max(reading.readAt, reading.lastSoloGameAt || 0)) return { kind: 'stale' };
  return { kind: 'countdown', daysLeft: Math.max(0, reading.daysUntilDecay - decayLocalDaysBetween(reading.readAt, now)) };
}

function decayLine(state) {
  if (state.kind === 'decaying') {
    return { icon: '⚠️', text: 'Decaying', title: 'Riot marks this account inactive in Solo/Duo: its rank is decaying. Play a ranked Solo/Duo game.' };
  }
  if (state.kind === 'stale') {
    return { icon: '🔄', text: 'Sign in to update Decay', title: 'A Solo/Duo game was played since Days Until Decay was last read. Sign in to this account to read it again.' };
  }
  const days = state.daysLeft;
  return {
    icon: '⏳',
    text: days === 0 ? 'Decay starts today' : `Decay in ${days} day${days === 1 ? '' : 's'}`,
    title: 'Days until Solo/Duo Decay, as the League Client last reported it, counted down since. Play a ranked Solo/Duo game to add days.',
  };
}

// The card's Decay warning, or null when there is nothing to warn about
// (below Diamond, more than 7 days left, or no reading and not inactive).
export function buildDecayWarning(account, now = Date.now()) {
  const state = decayState(account, now);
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
