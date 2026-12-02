'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appsSource = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'apps.js'),
  'utf8'
);

function loadApp() {
  let sequence = 0;
  const timers = new Map();
  const clearedTimers = [];
  const context = {
    document: { addEventListener() {} },
    console,
    setInterval() {},
    setTimeout(callback) {
      const id = ++sequence;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) {
      clearedTimers.push(id);
      timers.delete(id);
    }
  };
  vm.runInNewContext(`${appsSource}\nglobalThis.createApp = app;`, context);
  return { state: context.createApp(), timers, clearedTimers };
}

test('a newer toast cancels the previous dismissal timer', () => {
  const { state, timers, clearedTimers } = loadApp();

  state.showToast('Pertama');
  const firstTimer = state.toastTimeoutId;
  state.showToast('Kedua');
  const secondTimer = state.toastTimeoutId;

  assert.deepEqual(clearedTimers, [firstTimer]);
  assert.equal(state.toast.message, 'Kedua');
  assert.equal(timers.has(firstTimer), false);

  timers.get(secondTimer)();
  assert.equal(state.toast.show, false);
  assert.equal(state.toastTimeoutId, null);
});

test('add song modal moves focus in and returns it to the trigger', () => {
  const { state } = loadApp();
  state.account = { name: 'Rina', division: 'office' };
  let titleFocusCount = 0;
  let triggerFocusCount = 0;

  state.$nextTick = (callback) => callback();
  state.$refs = {
    addRequestTitleInput: {
      disabled: false,
      focus() { titleFocusCount += 1; }
    },
    addRequestTrigger: {
      focus() { triggerFocusCount += 1; }
    }
  };

  state.openAddRequestModal();
  assert.equal(state.showAddRequestModal, true);
  assert.equal(titleFocusCount, 1);

  state.closeAddRequestModal();
  assert.equal(state.showAddRequestModal, false);
  assert.equal(triggerFocusCount, 1);
});

test('opening the add song form while signed out opens the account dialog', () => {
  const { state } = loadApp();
  state.$nextTick = () => {};

  state.openAddRequestModal();

  assert.equal(state.showAddRequestModal, false);
  assert.equal(state.showAuthModal, true);
  assert.equal(state.resumeAddAfterLogin, true);
});

test('only Super Admin can prioritize when the global queue already has five priority songs', () => {
  const { state } = loadApp();
  state.priorityCount = 5;

  state.isAdmin = true;
  state.adminRole = 'admin';
  assert.equal(state.priorityUnavailable, 'Slot prioritas penuh');

  state.adminRole = 'super';
  assert.equal(state.priorityUnavailable, '');
});

test('a member can remove their own request and Super Admin can remove any request', () => {
  const { state } = loadApp();
  const own = { isOwnRequest: true };
  const other = { isOwnRequest: false };
  assert.equal(state.canRemoveRequest(own), false);

  state.account = { name: 'Rina', division: 'office' };
  assert.equal(state.canRemoveRequest(own), true);
  assert.equal(state.canRemoveRequest(other), false);

  state.account = null;
  state.isAdmin = true;
  state.adminRole = 'admin';
  assert.equal(state.canRemoveRequest(other), false);

  state.adminRole = 'super';
  assert.equal(state.canRemoveRequest(other), true);
});
