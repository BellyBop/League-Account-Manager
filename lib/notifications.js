'use strict';

// --- API key expiry notifications --------------------------------------------
// Riot dev keys expire ~24h after issue and there's no endpoint to check their
// remaining lifetime, so we approximate using when the key was pasted in.

const { Notification } = require('electron');
const { getSettings, getAccounts } = require('./store');
const { takeDecayNotifications } = require('./decay');
const { HOUR } = require('./constants');

let notifiedExpiringForKey = null;
let notifiedExpiredForKey = null;

function notify(title, body) {
  if (!Notification.isSupported()) return;
  new Notification({ title, body }).show();
}

function checkApiKeyExpiry() {
  const settings = getSettings();
  if (!settings.apiKey || !settings.apiKeySavedAt) return;
  const age = Date.now() - settings.apiKeySavedAt;

  if (age >= 23.5 * HOUR && age < 24 * HOUR && notifiedExpiringForKey !== settings.apiKey) {
    notifiedExpiringForKey = settings.apiKey;
    notify('Riot API key expiring soon', 'Your dev key expires in about 30 minutes — grab a fresh one from developer.riotgames.com.');
  }
  if (age >= 24 * HOUR && notifiedExpiredForKey !== settings.apiKey) {
    notifiedExpiredForKey = settings.apiKey;
    notify('Riot API key expired', 'Paste a fresh key in Settings to keep your account cards updating.');
  }
}

// Called whenever a new key is saved, so the old key's notification state
// doesn't suppress notifications for the new one.
function resetApiKeyExpiryNotifications() {
  notifiedExpiringForKey = null;
  notifiedExpiredForKey = null;
}

// --- Decay notifications ----------------------------------------------------
// Optional (settings.decayNotify): a Diamond+ Account at 3 or fewer Days Until
// Decay (see lib/decay.js), at most once per Account per local day. Which
// Accounts were told today is kept in memory only, so a restart can repeat it.
const decayNotifiedOn = new Map();

function checkDecayNotifications(now = Date.now()) {
  if (!getSettings().decayNotify) return;
  for (const { account, daysLeft } of takeDecayNotifications(getAccounts(), now, decayNotifiedOn)) {
    const when = daysLeft === 0 ? 'starts today' : `in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;
    notify(`Decay soon: ${account.riotId}`, `Solo/Duo Decay ${when}. Play a ranked Solo/Duo game to keep your rank.`);
  }
}

module.exports = { checkApiKeyExpiry, resetApiKeyExpiryNotifications, checkDecayNotifications };
