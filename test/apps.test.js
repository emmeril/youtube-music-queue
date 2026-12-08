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

test('add song modal returns focus to the member’s add button', () => {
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
    addOwnRequestTrigger: {
      focus() { triggerFocusCount += 1; }
    },
    addRequestTrigger: { focus() { assert.fail('The global add button is hidden for members'); } }
  };

  state.openAddRequestModal();
  assert.equal(state.showAddRequestModal, true);
  assert.equal(titleFocusCount, 1);

  state.closeAddRequestModal();
  assert.equal(state.showAddRequestModal, false);
  assert.equal(triggerFocusCount, 1);
});

test('Request Saya includes the member’s global song and their personal waiting songs', () => {
  const { state } = loadApp();
  const first = { id: 'first', isOwnRequest: true };
  const second = { id: 'second', isOwnRequest: false };
  const waiting = { id: 'waiting', isOwnRequest: true, status: 'waiting' };
  state.queue = [first, second];
  state.waitingRequests = [waiting];
  assert.equal(state.ownRequests.length, 0);

  state.account = { username: 'rina', division: 'office' };
  assert.equal(state.ownRequests.length, 2);
  assert.equal(state.ownRequests[0], first);
  assert.equal(state.ownRequests[1], waiting);
  assert.equal(state.queue.length, 2);
  assert.equal(state.canPromoteRequest(waiting), false);
  assert.equal(state.canRemoveRequest(waiting), true);
});

test('members can submit a waiting song while the global queue is full', async () => {
  const { state } = loadApp();
  state.account = { username: 'rina', division: 'office' };
  state.queue = [{ id: 'first', isOwnRequest: true }];
  state.queueLimit = 1;
  state.newRequest = { title: 'Yellow', artist: 'Coldplay' };
  state.$nextTick = () => {};
  state.loadData = async () => {};
  const requests = [];
  state.apiRequest = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, data: { request: { status: 'waiting' }, message: 'Lagu disimpan di Request Saya' } };
  };

  await state.addRequest();
  assert.equal(requests[0]?.url, '/request-song');
  assert.equal(JSON.parse(requests[0].options.body).title, 'Yellow');
  assert.equal(state.toast.message, 'Lagu disimpan di Request Saya');
});

test('opening the add song form while signed out opens the account dialog', () => {
  const { state } = loadApp();
  state.$nextTick = () => {};

  state.openAddRequestModal();

  assert.equal(state.showAddRequestModal, false);
  assert.equal(state.showAuthModal, true);
  assert.equal(state.resumeAddAfterLogin, true);
});

test('a closed request schedule blocks the member form and lets Super Admin submit', async () => {
  const { state } = loadApp();
  state.account = { username: 'rina', division: 'QC' };
  state.requestSchedule = { enabled: true, isOpen: false, startTime: '09:00', endTime: '17:00', timeZone: 'Asia/Jakarta' };
  state.newRequest = { title: 'Yellow', artist: 'Coldplay' };
  state.$nextTick = () => {};
  state.loadData = async () => {};
  const requests = [];
  state.apiRequest = async (url) => {
    requests.push(url);
    return { ok: true, data: { queuePosition: 1 } };
  };

  assert.equal(state.requestScheduleClosed, true);
  await state.addRequest();
  assert.deepEqual(requests, []);

  state.account = null;
  state.isAdmin = true;
  state.adminRole = 'super';
  assert.equal(state.requestScheduleClosed, false);
  await state.addRequest();
  assert.deepEqual(requests, ['/request-song']);
});

test('changing modes or closing the account dialog masks the password again', () => {
  const { state } = loadApp();
  state.$nextTick = () => {};

  state.openAuthModal();
  assert.equal(state.showAuthPassword, false);
  state.showAuthPassword = true;
  state.setAuthMode('register');
  assert.equal(state.showAuthPassword, false);

  state.showAuthPassword = true;
  state.closeAuthModal();
  assert.equal(state.showAuthPassword, false);
});

test('only Super Admin can prioritize when the global queue already has five priority songs', () => {
  const { state } = loadApp();
  state.priorityCount = 5;

  state.account = { name: 'Rina', division: 'office' };
  assert.equal(state.priorityUnavailable, 'Slot prioritas penuh');

  state.account = null;
  state.isAdmin = true;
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
  state.adminRole = 'super';
  assert.equal(state.canRemoveRequest(other), true);
});

test('queue requester labels use the display name and division or an archival fallback', () => {
  const { state } = loadApp();
  assert.equal(state.requesterLabel({ requester: { name: 'Rina', division: 'QC' } }), 'Diminta oleh Rina · QC');
  assert.equal(state.requesterLabel({ addedByAdmin: true }), 'Diminta oleh Admin');
  assert.equal(state.requesterLabel({}), 'Pemohon tidak tercatat');
});

test('the dedicated password reset opens in member mode and requires one username', async () => {
  const { state } = loadApp();
  state.isAdmin = true;
  state.adminRole = 'super';
  state.$nextTick = (callback) => callback();
  state.$refs = {};
  const members = [{ username: 'rina.qc', name: 'Rina', division: 'QC' }];
  const requests = [];
  state.apiRequest = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, data: { members } };
  };

  await state.openPasswordManagementModal('member');
  assert.equal(state.passwordManagementRole, 'member');
  assert.equal(state.passwordManagementAccounts, members);
  assert.equal(requests[0].url, '/admin/members');
  state.passwordManagementValue = 'Password baru 123';
  state.passwordManagementConfirm = state.passwordManagementValue;
  await state.updateManagedPassword();
  assert.equal(state.passwordManagementError, 'Pilih akun divisi');
  assert.equal(requests.length, 1);

  state.passwordManagementUsername = 'rina.qc';
  await state.updateManagedPassword();
  assert.equal(requests[1].url, '/admin/set-password');
  assert.deepEqual(JSON.parse(requests[1].options.body), {
    role: 'member', username: 'rina.qc', password: 'Password baru 123'
  });
  assert.equal(state.isAdmin, true);
  assert.equal(state.showPasswordManagementModal, false);
  state.openPasswordManagementModal();
  assert.equal(state.passwordManagementRole, 'super');
  assert.equal(requests.length, 2);
});

test('clearing the password management fields masks both passwords again', () => {
  const { state } = loadApp();
  assert.equal(state.showManagedPassword, false);
  assert.equal(state.showManagedPasswordConfirm, false);

  state.showManagedPassword = true;
  state.showManagedPasswordConfirm = true;
  state.clearManagedPasswordFields();
  assert.equal(state.showManagedPassword, false);
  assert.equal(state.showManagedPasswordConfirm, false);
});
