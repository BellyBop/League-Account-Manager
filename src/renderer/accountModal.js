// ---------------------------------------------------------------------------
// Account modal: add or edit one Account (Riot ID, type, region, login,
// password, goal, notes) with its tag editor, then save it through the main
// process and refresh that card.
//
// Interface: openAccountModal(id | null), closeAccountModal(),
// setupAccountModal() wires its buttons and the tag editor once at start-up.
// ---------------------------------------------------------------------------

import {
  el, accounts, settings, setAccounts, friendlyError, DEFAULT_ACCOUNT_TYPE, APEX_TIERS,
  normalizeTagList, accountTags, tagChip, MAX_TAGS,
} from './shared.js';
import { refreshOne } from './accountActions.js';
import { render } from './accountList.js';
import { allTagsInUse } from './filters.js';

let editingId = null; // null => adding a new account
// Tags being edited in the account modal (see setupTagEditor).
let modalTags = [];

// The Type dropdown lists Smurf and Main, but older data and backups can hold
// any text. Setting a select to a value it has no option for leaves it empty
// (which saves as the default), so an unlisted stored type gets an option of
// its own while that Account is open. It is removed on the next open.
function setAccountTypeField(accountType) {
  const select = el('fieldAccountType');
  for (const opt of select.querySelectorAll('option')) {
    if (opt.dataset.unlisted !== undefined) opt.remove();
  }
  const listed = [...select.querySelectorAll('option')].some((opt) => opt.value === accountType);
  if (!listed) {
    const opt = document.createElement('option');
    opt.value = accountType;
    opt.textContent = accountType;
    opt.dataset.unlisted = '';
    select.appendChild(opt);
  }
  select.value = accountType;
}

export function openAccountModal(id) {
  editingId = id || null;
  const isEdit = Boolean(id);
  el('accountModalTitle').textContent = isEdit ? 'Edit account' : 'Add account';

  // The password field always opens blank, whether adding or editing — a
  // saved password is never decrypted just to redisplay it. Leaving it
  // blank on save means "keep whatever's already saved"; the "remove saved
  // password" checkbox is the only way to clear one, and only makes sense
  // (and only shows) when editing an account that actually has one.
  el('fieldPassword').value = '';
  el('fieldRemovePassword').checked = false;

  if (isEdit) {
    const a = accounts.find((x) => x.id === id);
    setAccountTypeField(a.accountType || DEFAULT_ACCOUNT_TYPE);
    el('fieldRiotId').value = a.riotId || '';
    el('fieldRegion').value = a.region || settings.defaultRegion;
    el('fieldEmail').value = a.email || '';
    el('fieldLoginUsername').value = a.loginUsername || '';
    el('fieldGoalTier').value = (a.goal && a.goal.tier) || '';
    el('fieldGoalDivision').value = (a.goal && a.goal.rank) || 'IV';
    el('fieldNotes').value = a.notes || '';
    setModalTags(accountTags(a));
    el('fieldRemovePasswordRow').classList.toggle('hidden', !a.hasPassword);
  } else {
    setAccountTypeField(DEFAULT_ACCOUNT_TYPE);
    el('fieldRiotId').value = '';
    el('fieldRegion').value = settings.defaultRegion || 'oce';
    el('fieldEmail').value = '';
    el('fieldLoginUsername').value = '';
    el('fieldGoalTier').value = '';
    el('fieldGoalDivision').value = 'IV';
    el('fieldNotes').value = '';
    setModalTags([]);
    el('fieldRemovePasswordRow').classList.add('hidden');
  }
  updateGoalDivisionField();
  el('accountModal').classList.remove('hidden');
  el('fieldAccountType').focus();
}

function updateGoalDivisionField() {
  const tier = el('fieldGoalTier').value;
  el('fieldGoalDivision').disabled = !tier || APEX_TIERS.includes(tier);
}

function renderModalTags() {
  const editor = el('fieldTags');
  const input = el('fieldTagInput');
  for (const chip of [...editor.querySelectorAll('.tag-chip')]) chip.remove();
  modalTags.forEach((tag, i) => {
    const chip = tagChip(tag);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'tag-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove tag ${tag}`);
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      modalTags.splice(i, 1);
      renderModalTags();
      input.focus();
    });
    chip.appendChild(remove);
    editor.insertBefore(chip, input);
  });
  input.placeholder = modalTags.length ? '' : 'Add a tag…';
  input.disabled = modalTags.length >= MAX_TAGS;
  if (input.disabled) input.placeholder = `Up to ${MAX_TAGS} tags`;
}

// Adds whatever's typed (split on commas) to the modal's tag list.
function commitTagInput() {
  const input = el('fieldTagInput');
  const typed = input.value.split(',');
  input.value = '';
  const next = normalizeTagList([...modalTags, ...typed]);
  if (next.length !== modalTags.length) {
    modalTags = next;
    renderModalTags();
  }
}

function setModalTags(tags) {
  modalTags = normalizeTagList(tags);
  el('fieldTagInput').value = '';
  // Suggest tags already used on other accounts.
  const list = el('tagSuggestions');
  list.innerHTML = '';
  for (const tag of allTagsInUse()) list.appendChild(new Option(tag));
  renderModalTags();
}

function setupTagEditor() {
  const editor = el('fieldTags');
  const input = el('fieldTagInput');
  editor.addEventListener('click', (e) => { if (e.target === editor) input.focus(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      // Enter adds a tag instead of submitting/closing anything.
      if (input.value.trim()) {
        e.preventDefault();
        commitTagInput();
      } else if (e.key === ',') {
        e.preventDefault();
      }
    } else if (e.key === 'Backspace' && !input.value && modalTags.length) {
      modalTags.pop();
      renderModalTags();
    }
  });
  // Pasting "a, b, c" or picking a suggestion that contains a comma.
  input.addEventListener('input', () => { if (input.value.includes(',')) commitTagInput(); });
  // Anything typed but not yet committed still counts when focus leaves.
  input.addEventListener('blur', () => { if (input.value.trim()) commitTagInput(); });
}

export function closeAccountModal() {
  el('accountModal').classList.add('hidden');
  el('fieldPassword').value = '';
  editingId = null;
}

async function saveAccountModal() {
  const accountType = el('fieldAccountType').value.trim() || DEFAULT_ACCOUNT_TYPE;
  const riotId = el('fieldRiotId').value.trim();
  const region = el('fieldRegion').value;
  const email = el('fieldEmail').value.trim();
  const loginUsername = el('fieldLoginUsername').value.trim();
  const password = el('fieldPassword').value;
  const removePassword = el('fieldRemovePassword').checked;
  const goalTier = el('fieldGoalTier').value;
  const goalDivision = el('fieldGoalDivision').value;
  const notes = el('fieldNotes').value;
  commitTagInput(); // a tag typed but not yet entered still counts
  const tags = [...modalTags];

  if (!riotId.includes('#')) {
    alert('Riot ID must be in the form GameName#TAG (e.g. Faker#KR1).');
    return;
  }

  // The main process enforces Account Identity on add and edit; a refusal
  // comes back as { ok: false, error } and the modal stays open.
  const fields = { accountType, riotId, region, email, loginUsername, notes, tags };
  let targetId = editingId;
  let result;
  try {
    result = editingId
      ? await window.api.updateAccount(editingId, fields)
      : await window.api.addAccount(fields);
  } catch (e) {
    // Main refuses to write when accounts.json can't be read (see
    // getAccounts in lib/store.js); nothing was changed. Any other failure
    // may have come after the save, so don't claim nothing changed.
    const message = String((e && e.message) || '');
    alert(message.includes('ACCOUNTS_UNREADABLE')
      ? friendlyError('ACCOUNTS_UNREADABLE')
      : 'Something went wrong saving this Account. Check the list before trying again: the change may have been saved.');
    return;
  }
  if (!result || !result.ok) {
    alert(friendlyError(result && result.error));
    return;
  }
  if (!editingId) {
    setAccounts(result.accounts);
    targetId = accounts[accounts.length - 1].id;
  }

  // A typed password always wins over the checkbox — blank means "leave
  // whatever's saved alone", so setAccountPassword only needs to run when
  // there's actually a change to make.
  if (password || removePassword) {
    const pwResult = await window.api.setAccountPassword(targetId, password);
    if (!pwResult.ok) {
      alert(`Everything else saved, but the password didn't: ${pwResult.error}`);
    }
  }

  if (goalTier) {
    await window.api.setAccountGoal(targetId, goalTier, goalDivision);
  } else {
    await window.api.clearAccountGoal(targetId);
  }
  setAccounts(await window.api.getAccounts());

  closeAccountModal();
  render();
  refreshOne(targetId);
}

export function setupAccountModal() {
  el('accountCancelBtn').addEventListener('click', closeAccountModal);
  el('accountSaveBtn').addEventListener('click', saveAccountModal);
  el('fieldGoalTier').addEventListener('change', updateGoalDivisionField);
  setupTagEditor();
}
