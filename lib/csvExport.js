'use strict';

// Accounts → CSV, for spreadsheets and record keeping. Built from the
// stored accounts in the main process; saved passwords are never included
// (the encrypted blob isn't even read here). Pure apart from the inputs, so
// it's tested directly (test/csvExport.test.js).

const { REGIONS } = require('./regions');

const APEX_TIERS = ['MASTER', 'GRANDMASTER', 'CHALLENGER'];

const COLUMNS = [
  ['Account Type', (a) => a.accountType],
  ['Riot ID', (a) => (a.cache && a.cache.ign) || a.riotId],
  ['Region', (a) => (REGIONS[a.region] && REGIONS[a.region].label) || a.region],
  ['Level', (a) => a.cache && a.cache.summonerLevel],
  ['Tags', (a) => (Array.isArray(a.tags) ? a.tags.join('; ') : '')],
  ['Solo/Duo', (a) => rankText(a.cache && a.cache.solo)],
  ['Solo/Duo W/L', (a) => winLossText(a.cache && a.cache.solo)],
  ['Flex', (a) => rankText(a.cache && a.cache.flex)],
  ['Flex W/L', (a) => winLossText(a.cache && a.cache.flex)],
  ['5s', (a) => rankText(a.cache && a.cache.fives)],
  ['5s W/L', (a) => winLossText(a.cache && a.cache.fives)],
  ['Goal', (a) => (a.goal ? titleCase(a.goal.tier) + (a.goal.rank ? ` ${a.goal.rank}` : '') : '')],
  ['Blue Essence', (a) => a.inventory && a.inventory.blueEssence],
  ['Champions owned', (a) => a.inventory && a.inventory.championsOwned],
  ['Skins owned', (a) => a.inventory && Array.isArray(a.inventory.ownedSkins) ? a.inventory.ownedSkins.length : ''],
  ['Email', (a) => a.email],
  ['Login username', (a) => a.loginUsername],
  ['Favorite', (a) => (a.favorite ? 'Yes' : '')],
  ['Notes', (a) => a.notes],
  ['Last refreshed', (a) => isoDate(a.cache && a.cache.fetchedAt)],
];

// A hand-edited or corrupt timestamp becomes an empty cell rather than a
// RangeError that fails the whole export.
function isoDate(ms) {
  if (ms == null || ms === '') return '';
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : '';
}

function titleCase(s) {
  return typeof s === 'string' && s ? s.charAt(0) + s.slice(1).toLowerCase() : '';
}

function rankText(r) {
  if (!r || typeof r.tier !== 'string') return 'Unranked';
  const division = APEX_TIERS.includes(r.tier) || !r.rank ? '' : ` ${r.rank}`;
  return `${titleCase(r.tier)}${division} ${Number(r.lp) || 0} LP`;
}

function winLossText(r) {
  if (!r) return '';
  const wins = Number(r.wins) || 0;
  const losses = Number(r.losses) || 0;
  const total = wins + losses;
  return `${wins}W ${losses}L${total ? ` (${Math.round((wins / total) * 100)}%)` : ''}`;
}

// RFC 4180 quoting, plus a guard against CSV/formula injection: a cell that
// starts with = + - @ (or a tab / carriage return) would be evaluated as a
// formula by Excel or Sheets, so it's prefixed with a ' to stay plain text.
// Notes and tags are free text, so this matters.
function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

function buildAccountsCsv(accounts) {
  const rows = [COLUMNS.map(([header]) => header)];
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || typeof account !== 'object') continue;
    rows.push(COLUMNS.map(([, get]) => get(account)));
  }
  // BOM so Excel opens it as UTF-8 (Riot IDs and notes aren't ASCII-only);
  // CRLF line endings per RFC 4180.
  return '﻿' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

module.exports = { buildAccountsCsv, csvCell };
