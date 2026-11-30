'use strict';

// User-defined account tags ("flex only", "fresh 30", "duo account", ...).
// Stored as a plain string array on each account. Everything that can set
// tags — the edit modal (via accounts:add/update) and backup restores — goes
// through normalizeTags, so a stored list is always clean: trimmed, inner
// whitespace collapsed, length-capped, no empties, no case-insensitive
// duplicates (the first spelling wins), and a bounded count.

const MAX_TAG_LENGTH = 24;
const MAX_TAGS = 12;

function normalizeTags(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const tag = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TAG_LENGTH).trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

module.exports = { normalizeTags, MAX_TAG_LENGTH, MAX_TAGS };
