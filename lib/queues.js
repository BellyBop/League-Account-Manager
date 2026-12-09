'use strict';

// Display names for Daily Record Queue keys (see lib/dailyRecords.js). Taken
// from Riot's published queue list (static.developer.riotgames.com/docs/lol/
// queues.json); several ids share a name (the Co-op vs AI levels, the Arena
// and Swarm variants), so the Stats tab shows them as one Queue. Ids not
// listed here (new or rotating Queues) are shown as "Other" until a name is
// added: their records keep the id either way.
const RANKED_QUEUE_NAMES = { solo: 'Solo/Duo', flex: 'Flex', fives: 'Ranked 5s' };

const QUEUE_ID_NAMES = {
  0: 'Custom',
  400: 'Normal Draft',
  430: 'Normal Blind',
  450: 'ARAM',
  480: 'Swiftplay',
  490: 'Quickplay',
  700: 'Clash',
  720: 'ARAM Clash',
  830: 'Co-op vs AI',
  840: 'Co-op vs AI',
  850: 'Co-op vs AI',
  870: 'Co-op vs AI',
  880: 'Co-op vs AI',
  890: 'Co-op vs AI',
  900: 'ARURF',
  1010: 'Snow ARURF',
  1020: 'One for All',
  1300: 'Nexus Blitz',
  1400: 'Ultimate Spellbook',
  1700: 'Arena',
  1710: 'Arena',
  1810: 'Swarm',
  1820: 'Swarm',
  1830: 'Swarm',
  1840: 'Swarm',
  1900: 'Pick URF',
  2000: 'Tutorial',
  2010: 'Tutorial',
  2020: 'Tutorial',
};

// { [queueKey]: name } for every key with a known name, sent to the renderer
// with the records so the names live in one place.
function queueDisplayNames() {
  const names = { ...RANKED_QUEUE_NAMES };
  for (const [id, name] of Object.entries(QUEUE_ID_NAMES)) names[`q${id}`] = name;
  return names;
}

module.exports = { queueDisplayNames };
