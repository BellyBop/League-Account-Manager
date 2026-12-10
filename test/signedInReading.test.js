'use strict';

// reconcileSignedInReading: what one League Client reading does to the stored
// Accounts, as plain data (lib/signedInReading.js). No IPC, no League Client.

const test = require('node:test');
const assert = require('node:assert/strict');
const { installElectronStub } = require('./helpers/stubs');

installElectronStub();
const { reconcileSignedInReading } = require('../lib/signedInReading');

const NOW = Date.UTC(2026, 11, 10, 9, 0);
const stored = (extra = {}) => ({ id: 'a', riotId: 'A#1', region: 'oce', cache: { puuid: 'p1' }, ...extra });
const reading = (extra = {}) => ({ signedIn: true, puuid: 'p1', gameName: 'A', tagLine: '1', region: 'oce', ...extra });
const inv = (extra = {}) => ({ blueEssence: 100, riotPoints: 5, ownedChampionIds: [1, 2], ownedSkins: [], fetchedAt: NOW, ...extra });
const roster = new Set([1, 2, 3]);

test('a full inventory read is stored, and the renderer is told it changed', () => {
  const r = reconcileSignedInReading([stored()], reading({ inventory: inv() }), { validChampionIds: roster, now: NOW });
  assert.equal(r.matched.id, 'a');
  assert.deepEqual(
    { owned: r.inventory.championsOwned, total: r.inventory.championsTotal, skinsLoaded: r.inventory.skinsLoaded },
    { owned: 2, total: 3, skinsLoaded: true },
  );
  assert.deepEqual(Object.keys(r.patches), ['a']);
  assert.equal(r.changed.inventory, true);
});

test('the same inventory again changes nothing', () => {
  const first = reconcileSignedInReading([stored()], reading({ inventory: inv() }), { validChampionIds: roster, now: NOW });
  const again = reconcileSignedInReading([stored({ inventory: first.inventory })], reading({ inventory: inv({ fetchedAt: NOW + 1 }) }), { validChampionIds: roster, now: NOW });
  assert.deepEqual(again.patches, {});
  assert.equal(again.changed.inventory, false);
});

test('skins loading for the first time on an Account with none counts as a change', () => {
  const before = { blueEssence: 100, riotPoints: 5, championsOwned: 2, championsTotal: 3, ownedChampionIds: [1, 2], ownedSkins: [], fetchedAt: NOW - 1 };
  const r = reconcileSignedInReading([stored({ inventory: before })], reading({ inventory: inv() }), { validChampionIds: roster, now: NOW });
  assert.equal(r.inventory.skinsLoaded, true);
  assert.equal(r.changed.inventory, true, 'so the renderer and Find learn the skins are known');
});

test('a list the client could not read yet is unknown: the stored collection is kept', () => {
  const full = { blueEssence: 1, riotPoints: 0, championsOwned: 2, championsTotal: 3, ownedChampionIds: [1, 2], ownedSkins: [{ id: 9 }], skinsLoaded: true, fetchedAt: NOW - 1 };
  const r = reconcileSignedInReading([stored({ inventory: full })], reading({ inventory: inv({ blueEssence: 50, ownedChampionIds: null, ownedSkins: null }) }), { validChampionIds: roster, now: NOW });
  assert.deepEqual(r.inventory.ownedChampionIds, [1, 2]);
  assert.deepEqual(r.inventory.ownedSkins, [{ id: 9 }]);
  assert.equal(r.inventory.blueEssence, 50);
});

test('the standing goes to the Account with its puuid, and only when it changed', () => {
  const accounts = [stored(), { id: 'b', riotId: 'B#2', region: 'oce', cache: { puuid: 'p2' } }];
  const standing = { puuid: 'p2', riotId: 'B#2', honorLevel: 3, honorCheckpoint: 1, rewardsLocked: false, restrictions: [], restrictionsKnown: true, fetchedAt: NOW };
  const r = reconcileSignedInReading(accounts, reading({ standing }), { now: NOW });
  assert.equal(r.standing.accountId, 'b');
  assert.deepEqual(Object.keys(r.patches), ['b']);
  assert.equal(r.changed.standing, true);
  const again = reconcileSignedInReading([accounts[0], { ...accounts[1], standing: r.standing.standing }], reading({ standing: { ...standing, fetchedAt: NOW + 5 } }), { now: NOW });
  assert.deepEqual(again.patches, {});
});

test('signed out: nothing is matched, but a ban on a tracked Account is still saved', () => {
  const standing = { puuid: 'p1', riotId: 'A#1', honorLevel: null, restrictions: [{ type: 'BAN' }], restrictionsKnown: true, fetchedAt: NOW };
  const r = reconcileSignedInReading([stored()], { signedIn: false, standing }, { now: NOW });
  assert.equal(r.matched, null);
  assert.deepEqual(r.patches.a.standing.restrictions, [{ type: 'BAN' }]);
});

test('a captured LP change rides in the matched Account\'s patch', () => {
  const lpDelta = { queue: 'solo', lpChange: 20 };
  const r = reconcileSignedInReading([stored()], reading({ lpDelta }), { now: NOW });
  assert.deepEqual(r.patches.a, { lpDelta });
});
