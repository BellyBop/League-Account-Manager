'use strict';

// The periodic Decay check (lib/notifications.js): reads the stored Accounts
// and the decayNotify setting and shows desktop notifications. The rule itself
// (3 or fewer days, once per Account per local day) is in test/decay.test.js.

process.env.TZ = 'Australia/Sydney';

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('Decay notifications', () => {
  freshWorld();

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const { installElectronStub } = require('./helpers/stubs');

  const { electron } = installElectronStub();
  const shown = [];
  electron.Notification = class {
    static isSupported() { return true; }
    constructor(opts) { this.opts = opts; }
    show() { shown.push(this.opts); }
  };

  const store = require('../lib/store');
  const { checkDecayNotifications } = require('../lib/notifications');

  const NOW = new Date(2026, 2, 5, 10).getTime();
  const DAY = 24 * 3600 * 1000;
  const diamond = (id, riotId, daysUntilDecay) => ({
    id, accountType: 'Main', riotId, region: 'oce',
    cache: { solo: { tier: 'DIAMOND', rank: 'I', lp: 50, inactive: false }, games: [] },
    decay: { daysUntilDecay, readAt: NOW, lastSoloGameAt: null },
  });

  test('nothing while the setting is off; once per Account per day when on', () => {
    store.saveAccounts([diamond('a', 'Close#OCE', 2), diamond('b', 'Far#OCE', 20)]);

    store.saveSettings({ ...store.getSettings(), decayNotify: false });
    checkDecayNotifications(NOW);
    assert.deepEqual(shown, []);

    store.saveSettings({ ...store.getSettings(), decayNotify: true });
    checkDecayNotifications(NOW);
    assert.equal(shown.length, 1);
    assert.match(shown[0].title, /Close#OCE/);
    assert.match(shown[0].body, /2 days/);

    checkDecayNotifications(NOW + 3600 * 1000);
    assert.equal(shown.length, 1, 'already told today');

    checkDecayNotifications(NOW + DAY);
    assert.equal(shown.length, 2);
    assert.match(shown[1].body, /1 day\b/);
  });
});
