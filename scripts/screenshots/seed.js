'use strict';
// Writes a throwaway userData folder of made-up Accounts for the README
// screenshots (see run.js). Usage: node seed.js <dataDir>
// The folder is emptied first, so it must be one of ours: its name has to
// start with "lam-screenshots".

const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
if (!dir || !path.basename(dir).startsWith('lam-screenshots')) {
  console.error('seed.js: give a folder whose name starts with "lam-screenshots"');
  process.exit(1);
}
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

// Deterministic randomness, so re-running gives the same pictures.
let seed = 7;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const pick = (list) => list[Math.floor(rnd() * list.length)];
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

const DD = 'https://ddragon.leagueoflegends.com/cdn/14.24.1/img';
const champIcon = (c) => `${DD}/champion/${c}.png`;
const now = Date.now();
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const TIERS = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND'];
const DIVS = ['IV', 'III', 'II', 'I'];
const toPoints = (r) => TIERS.indexOf(r.tier) * 400 + DIVS.indexOf(r.division) * 100 + r.lp;
const fromPoints = (p) => {
  p = Math.max(0, Math.min(TIERS.length * 400 - 1, p));
  return { tier: TIERS[Math.floor(p / 400)], division: DIVS[Math.floor((p % 400) / 100)], lp: p % 100 };
};

const ACCOUNTS = [
  { id: 'acc1', type: 'Main', riotId: 'Moonlit Vale#OCE', region: 'oce', level: 412, icon: 4568, tags: ['main'], favorite: true,
    solo: { tier: 'EMERALD', division: 'I', lp: 64, wins: 118, losses: 97 }, flex: { tier: 'PLATINUM', division: 'II', lp: 12, wins: 14, losses: 9 }, fives: null,
    champs: ['Ahri', 'Syndra', 'Orianna', 'Viktor', 'Ahri'], honor: 5, inv: [48210, 1350, 158, 87], activity: 1.0, drift: 2.2 },
  { id: 'acc2', type: 'Smurf', riotId: 'Velvet Comet#EUW', region: 'euw', level: 96, icon: 5367, tags: ['flex only'],
    solo: null, flex: { tier: 'GOLD', division: 'II', lp: 71, wins: 40, losses: 29 }, fives: null,
    champs: ['Jinx', 'Caitlyn', 'Jinx', 'Ezreal', 'Jinx'], honor: 2, inv: [31055, 85, 61, 9], activity: 0.5, drift: 1.4 },
  { id: 'acc3', type: 'Smurf', riotId: 'Tidebound#OCE', region: 'oce', level: 148, icon: 4655,
    solo: { tier: 'SILVER', division: 'I', lp: 88, wins: 52, losses: 47 }, flex: { tier: 'SILVER', division: 'III', lp: 40, wins: 6, losses: 7 }, fives: null,
    champs: ['Thresh', 'Nautilus', 'Leona', 'Thresh', 'Pyke'], honor: 3, inv: [22975, 0, 88, 21], activity: 0.6, drift: 1.0 },
  { id: 'acc4', type: 'Smurf', riotId: 'Paper Kraken#2077', region: 'oce', level: 187, icon: 3478, tags: ['duo account'],
    solo: { tier: 'PLATINUM', division: 'III', lp: 47, wins: 61, losses: 52 }, flex: null, fives: { tier: 'GOLD', division: 'I', lp: 30, wins: 8, losses: 4 },
    champs: ['LeeSin', 'Viego', 'Khazix', 'LeeSin', 'Graves'], honor: 3, inv: [12840, 0, 74, 12], activity: 0.7, drift: -0.6 },
  { id: 'acc5', type: 'Smurf', riotId: 'Quiet Ember#KR1', region: 'oce', level: 251, icon: 4884,
    solo: { tier: 'DIAMOND', division: 'IV', lp: 18, wins: 72, losses: 58 }, flex: null, fives: null,
    champs: ['Akali', 'Yone', 'Akali', 'Sylas', 'Akali'], honor: 4, inv: [39410, 520, 131, 46], activity: 0.35, drift: 1.8, decayDays: 4 },
  { id: 'acc6', type: 'Smurf', riotId: 'Static Lantern#NA1', region: 'na', level: 34, icon: 29, tags: ['fresh 30'],
    solo: null, flex: null, fives: null,
    champs: ['Garen', 'Annie', 'MasterYi', 'Garen', 'Ashe'], honor: 2, inv: [6230, 0, 22, 1], activity: 0.4, drift: 0 },
];

const OTHER_QUEUES = [[450, 0.45], [1700, 0.15], [400, 0.2], [490, 0.2]]; // ARAM, Arena, Draft, Quickplay
const HISTORY_DAYS = 160;
const RANK_DAYS = 70; // rank is only known from the day Stats was installed

const accounts = [];
const records = {};
const fill = {};

ACCOUNTS.forEach((a, slot) => {
  const puuid = `demo-puuid-${a.id}`;
  const [gameName, tagLine] = a.riotId.split('#');
  const rank = (r) => (r ? { tier: r.tier, rank: r.division, lp: r.lp, wins: r.wins, losses: r.losses, inactive: false } : null);

  // Last 5 games, newest first, all Solo/Duo (Flex for the Flex-only account).
  const mainQueue = a.solo ? 420 : a.flex ? 440 : 400;
  const games = a.champs.map((c, i) => ({
    matchId: `OC1_${900000 + slot * 10 + i}`, puuid, championName: c, championIcon: champIcon(c),
    win: rnd() < 0.58, kills: int(1, 14), deaths: int(1, 9), assists: int(2, 16),
    queueId: mainQueue, gameMode: 'CLASSIC', durationSec: int(1300, 2200),
    gameEndTimestamp: now - (i * 7 + int(2, 5)) * HOUR - (a.decayDays ? 2 * DAY : 0), remake: false,
  }));

  // Daily Records: games for every Queue, rank readings for the ranked ones,
  // walked backwards from today's rank so the lines end where the card says.
  const days = {};
  const points = { solo: a.solo && toPoints(a.solo), flex: a.flex && toPoints(a.flex), fives: a.fives && toPoints(a.fives) };
  for (let i = 0; i < HISTORY_DAYS; i++) {
    const t = now - i * DAY;
    const key = dayKey(t);
    const weekend = [0, 6].includes(new Date(t).getDay());
    const busy = rnd() < a.activity * (weekend ? 1 : 0.75);
    const queues = {};
    const rankToday = { solo: null, flex: null, fives: null };
    for (const q of ['solo', 'flex', 'fives']) {
      if (points[q] == null) continue;
      if (i < RANK_DAYS) rankToday[q] = fromPoints(points[q]);
      const played = busy ? (q === 'solo' ? int(0, 5) : int(0, 2)) : 0;
      if (!played) continue;
      let wins = 0;
      let net = 0;
      for (let g = 0; g < played; g++) {
        const win = rnd() < 0.5 + a.drift * 0.03;
        if (win) wins += 1;
        net += win ? int(18, 26) : -int(15, 22);
      }
      points[q] -= net; // the day before had this much less
      queues[q] = { games: played, wins, losses: played - wins, seconds: played * int(1500, 2000) };
    }
    if (busy) {
      for (const [qid, chance] of OTHER_QUEUES) {
        if (rnd() > chance * (a.solo ? 1 : 2)) continue;
        const played = int(1, 4);
        const wins = Math.round(played * (0.35 + rnd() * 0.35));
        queues[`q${qid}`] = { games: played, wins, losses: played - wins, seconds: played * (qid === 450 ? 1100 : qid === 1700 ? 900 : 1750) };
      }
    }
    if (Object.keys(queues).length || rankToday.solo || rankToday.flex || rankToday.fives) days[key] = { queues, rank: rankToday };
  }
  records[a.id] = days;
  const gamesTotal = Object.values(days).reduce((s, d) => s + Object.values(d.queues).reduce((x, q) => x + q.games, 0), 0);
  fill[a.id] = { token: `demo${slot}`, anchor: dayKey(now - RANK_DAYS * DAY), back: { start: 0, done: true }, rebuild: [], filledTo: dayKey(now), fwd: null, games: gamesTotal };

  const today = days[dayKey(now)] || { queues: {} };
  const wl = (q) => ({ wins: (today.queues[q] || {}).wins || 0, losses: (today.queues[q] || {}).losses || 0 });
  const playedSec = Object.values(today.queues).reduce((s, q) => s + q.seconds, 0);

  const account = {
    id: a.id, accountType: a.type, riotId: a.riotId, region: a.region, email: '', loginUsername: '', notes: '',
    tags: a.tags || [], favorite: Boolean(a.favorite), colorSlot: slot,
    cache: {
      puuid, ign: a.riotId, gameName, tagLine, summonerLevel: a.level,
      profileIcon: `${DD}/profileicon/${a.icon}.png`,
      solo: rank(a.solo), flex: rank(a.flex), fives: rank(a.fives), games, fetchedAt: now, resolvedFor: a.riotId,
    },
    inventory: { blueEssence: a.inv[0], riotPoints: a.inv[1], championsOwned: a.inv[2], championsTotal: 171,
      ownedChampionIds: Array.from({ length: a.inv[2] }, (_, i) => i + 1), ownedSkins: Array.from({ length: a.inv[3] }, (_, i) => ({ id: i + 1 })), fetchedAt: now - 3 * HOUR },
    standing: { honorLevel: a.honor, honorCheckpoint: 0, rewardsLocked: false, restrictions: [], fetchedAt: now - 3 * HOUR },
    loot: { orangeEssence: int(800, 9000), mythicEssence: pick([0, 10, 35, 60, 125]), keys: int(0, 6), keyFragments: int(0, 2),
      chests: int(0, 4), eventTokens: int(0, 1400), eventTokenName: 'Spirit Blossom Tokens', championShards: int(2, 20), skinShards: int(0, 8),
      fetchedAt: now - 3 * HOUR },
    sessionLP: { date: dayKey(now), solo: wl('solo'), flex: wl('flex'), fives: wl('fives') },
    playtimeToday: { date: dayKey(now), seconds: playedSec },
    todayMatches: null,
    ui: { historyOpen: slot === 4 },
  };
  if (a.decayDays) {
    account.decay = { daysUntilDecay: a.decayDays, readAt: now - 2 * HOUR, lastSoloGameAt: Math.max(...games.map((g) => g.gameEndTimestamp)) };
  }
  accounts.push(account);
});

// Top mastery, now on the Stats tab.
const mastery = {
  fetchedAt: now - 3 * HOUR,
  accountIds: accounts.map((a) => a.id),
  topChampions: [['Ahri', 103, 812400], ['LeeSin', 64, 604250], ['Jinx', 222, 455300], ['Thresh', 412, 391880], ['Akali', 84, 352100]]
    .map(([key, championId, total]) => ({ championId, championName: key === 'LeeSin' ? 'Lee Sin' : key, championIcon: champIcon(key), total, perAccount: { acc1: Math.round(total * 0.6), acc4: Math.round(total * 0.4) } })),
};

const write = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2));
write('accounts.json', accounts);
write('dailyRecords.json', { v: 1, records, fill });
write('mastery.json', mastery);
write('settings.json', {
  apiKey: 'RGAPI-00000000-0000-0000-0000-000000000000', apiKeySavedAt: now - HOUR,
  defaultRegion: 'oce', compactView: true, autoUpdateCheck: false, launchOnStartup: false, theme: 'dark', accentColor: 'gold',
  fivesQueueIds: [], view: 'accounts', statsPeriod: '30d', statsQueue: 'solo', statsAccounts: null,
});
console.log(`seeded ${accounts.length} accounts into ${dir}`);
