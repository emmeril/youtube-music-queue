'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');
const { Database } = require('sqlite3');

const root = path.resolve(__dirname, '..');
const password = 'Test password 123';
const legacyAdminPassword = 'Test admin password';
const beforeMidnight = Date.parse('2026-12-01T16:59:59Z');
const afterMidnight = beforeMidnight + 1000;

async function testServer(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'music-queue-test-'));
  let child;
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  t.after(async () => {
    await stop();
    await fs.rm(directory, { recursive: true, force: true });
  });
  await fs.symlink(path.join(root, 'node_modules'), path.join(directory, 'node_modules'), 'dir');
  await fs.cp(path.join(root, 'public'), path.join(directory, 'public'), { recursive: true });
  for (const file of ['server.js', 'server-utils.js', 'priority-policy.js', 'fair-random.js', 'gemini-song-normalizer.js', 'request-schedule.js']) {
    await fs.copyFile(path.join(root, file), path.join(directory, file));
  }
  await fs.mkdir(path.join(directory, 'data'));
  const clockPath = path.join(directory, 'clock');
  async function setClock(time) {
    await fs.writeFile(clockPath + '.next', String(time));
    await fs.rename(clockPath + '.next', clockPath);
  }
  await setClock(beforeMidnight);
  await fs.writeFile(path.join(directory, 'clock.cjs'),
    "Date.now = () => Number(require('node:fs').readFileSync(process.env.TEST_CLOCK, 'utf8'));");

  const reservation = net.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  const baseUrl = `http://127.0.0.1:${port}`;

  async function start() {
    let log = '';
    child = spawn(process.execPath, ['--require', './clock.cjs', 'server.js'], {
      cwd: directory,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_PASSWORD: legacyAdminPassword,
        SUPER_ADMIN_PASSWORD: password,
        BRIDGE_TOKEN: 'test-bridge',
        GEMINI_API_KEY: '',
        GOOGLE_API_KEY: '',
        REQUEST_TIMEZONE: 'Asia/Jakarta',
        TEST_CLOCK: clockPath
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    for (let attempt = 0; attempt < 150 && child.exitCode === null; attempt++) {
      const response = await fetch(`${baseUrl}/health`).catch(() => null);
      if (response?.ok) return;
      await sleep(30);
    }
    assert.fail(`Server failed to start\n${log}`);
  }

  async function api(url, { token, body, method = body ? 'POST' : 'GET', bridge = false, adminSecret } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['x-admin-token'] = token;
    if (bridge) headers['x-bridge-token'] = 'test-bridge';
    if (adminSecret) headers['x-admin-password'] = adminSecret;
    const response = await fetch(baseUrl + url, { method, headers, body: JSON.stringify(body) });
    return { status: response.status, data: response.status === 204 ? null : await response.json() };
  }

  async function sql(statement) {
    const db = new Database(path.join(directory, 'data', 'database.sqlite'));
    try {
      await new Promise((resolve, reject) => db.exec(statement, (error) => error ? reject(error) : resolve()));
    } finally {
      await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
    }
  }
  await start();
  return { api, start, stop, setClock, sql };
}

test('a member’s extra songs stay private and enter the shared queue one at a time', async (t) => {
  const { api, start, stop } = await testServer(t);
  const register = async (username) => (await api('/auth/register', {
    body: { name: 'Rina', division: 'QC', username, password }
  })).data.token;
  const login = async (username) => (await api('/auth/login', { body: { username, password } })).data.token;
  const add = (token, title, artist, isPriority = false) =>
    api('/request-song', { token, body: { title, artist, isPriority } });
  const firstSession = await register('rina.qc');
  const secondSession = await login('rina.qc');
  const otherAccount = await register('rina.2');

  const attempts = await Promise.all([
    add(firstSession, 'Yellow', 'Coldplay'),
    add(secondSession, 'Hampa', 'Ari Lasso')
  ]);
  assert.deepEqual(attempts.map(({ status }) => status), [200, 200]);
  assert.deepEqual(attempts.map(({ data }) => data.request.status).sort(), ['pending', 'waiting']);
  const admitted = attempts.find(({ data }) => data.request.status === 'pending').data.request;
  const waiting = attempts.find(({ data }) => data.request.status === 'waiting').data.request;
  const priority = await add(secondSession, 'Bad Guy', 'Billie Eilish', true);
  assert.equal(priority.data.request.status, 'waiting');
  assert.equal(priority.data.queuePosition, null);
  const { data } = await api('/queue-info', { token: firstSession });
  assert.equal(data.queueLength, 1);
  assert.equal(data.accountQuota.remaining, 2);
  assert.equal(data.priorityCredit.remaining, 2);
  assert.equal(data.priorityCount, 0);
  assert.deepEqual(data.waitingRequests.map(({ id }) => id), [waiting.id, priority.data.request.id]);
  assert.equal((await api('/requests', { token: firstSession })).data.total, 1);
  assert.equal((await api('/queue-info')).data.waitingRequests, undefined);
  assert.deepEqual((await api('/queue-info', { token: otherAccount })).data.waitingRequests, []);
  assert.equal((await api(`/remove-request/${waiting.id}`, { method: 'DELETE', token: otherAccount })).status, 404);
  assert.equal((await add(otherAccount, 'Bad Guy', 'Billie Eilish')).data.error.code, 'DUPLICATE_QUEUE_REQUEST');
  const otherSong = await add(otherAccount, 'Toxic', 'Britney Spears');
  assert.equal(otherSong.status, 200);

  await stop();
  await start();
  const restored = await login('rina.qc');
  assert.deepEqual((await api('/queue-info', { token: restored })).data.waitingRequests.map(({ id }) => id),
    [waiting.id, priority.data.request.id]);

  const playing = await api('/get-request', { bridge: true });
  assert.equal(playing.data.id, admitted.id);
  const { data: queue } = await api('/queue-info', { token: restored });
  assert.equal(queue.currentRequest.id, admitted.id);
  assert.deepEqual(queue.queue.map(({ id }) => id), [otherSong.data.request.id, waiting.id]);
  assert.equal(queue.waitingRequests[0].id, priority.data.request.id);
  assert.equal(queue.accountQuota.remaining, 2);

  assert.equal((await api(`/remove-request/${waiting.id}`, { method: 'DELETE', token: restored })).status, 200);
  const { data: advanced } = await api('/queue-info', { token: restored });
  assert.deepEqual(advanced.queue.map(({ id }) => id), [priority.data.request.id, otherSong.data.request.id]);
  assert.deepEqual(advanced.waitingRequests, []);
  assert.equal(advanced.priorityCredit.remaining, 2);
});

test('extra global songs from before the one-slot rule move to the member’s waiting list', async (t) => {
  const { api, start, stop, sql } = await testServer(t);
  const account = { name: 'Rina', division: 'QC', username: 'rina', password };
  const { data: registration } = await api('/auth/register', { body: account });
  const added = await api('/request-song', {
    token: registration.token,
    body: { title: 'Yellow', artist: 'Coldplay' }
  });
  assert.equal(added.status, 200);

  await stop();
  await sql(`INSERT INTO Requests (id, query, time, title, artist, status, requester, queueOrder, createdAt, updatedAt)
    SELECT 'old-extra', 'Hampa - Ari Lasso', time, 'Hampa', 'Ari Lasso', 'pending', requester, 1, createdAt, updatedAt
    FROM Requests;`);
  await start();
  const { data: session } = await api('/auth/login', { body: { username: account.username, password } });
  const { data } = await api('/queue-info', { token: session.token });
  assert.deepEqual(data.queue.map(({ id }) => id), [added.data.request.id]);
  assert.deepEqual(data.waitingRequests.map(({ id }) => id), ['old-extra']);
});

test('accounts keep separate daily request and priority allowances', async (t) => {
  const { api, stop, start, setClock, sql } = await testServer(t);
  const register = (username, division, name = username) =>
    api('/auth/register', { body: { name, division, username, password } });
  const login = (username) => api('/auth/login', { body: { username, password } });
  const superLogin = () => api('/admin/login', { body: { password } });
  const queue = async (token) => (await api('/queue-info', { token })).data;
  const add = (token, title, artist, isPriority = false) =>
    api('/request-song', { token, body: { title, artist, isPriority } });
  const promote = (token, id) => api(`/request-priority/${id}`, { token, method: 'POST' });
  const remove = (token, id) => api(`/remove-request/${id}`, { token, method: 'DELETE' });
  const fixtures = [
    ['Yellow', 'Coldplay'], ['Bad Guy', 'Billie Eilish'], ['Hati-Hati di Jalan', 'Tulus'],
    ['Hampa', 'Ari Lasso'], ['No Surprises', 'Radiohead'], ['Toxic', 'Britney Spears'],
    ['Cinta Ini Membunuhku', 'DMasiv'], ['Bento', 'Iwan Fals'], ['Pupus', 'Dewa 19'],
    ['September', 'Earth Wind and Fire'], ['Bird Set Free', 'Sia']
  ];

  const firstRegistration = await register('Rina.Office', 'office', 'Rina');
  assert.equal(firstRegistration.status, 201);
  const a = firstRegistration.data.token;
  assert.equal((await register('rina.office', 'QC')).data.error.code, 'USERNAME_TAKEN');
  assert.equal((await register('bad-division', 'super')).data.error.code, 'INVALID_DIVISION');
  assert.equal((await login('RINA.OFFICE')).status, 200);
  assert.equal((await api('/admin/status', { token: a })).data.isAdmin, false);
  assert.equal((await api('/get-request', { token: a })).status, 403);
  assert.equal((await add(null, ...fixtures[0])).status, 401);

  const b = (await register('budi', 'office', 'Budi')).data.token;
  const c = (await register('citra', 'QC')).data.token;
  const d = (await register('desi', 'operator')).data.token;
  const e = (await register('eka', 'QC')).data.token;
  const f = (await register('farah', 'office')).data.token;
  const admin = (await superLogin()).data.token;

  await sql(`CREATE TRIGGER fail_credit BEFORE INSERT ON MemberPriorityCredits
    WHEN NEW.username = 'rina.office' BEGIN SELECT RAISE(ABORT, 'test credit rollback'); END;`);
  assert.equal((await add(a, ...fixtures[0], true)).status, 500);
  const rolledBack = await queue(a);
  assert.equal(rolledBack.queueLength, 0);
  assert.deepEqual(rolledBack.accountQuota, { remaining: 5, limit: 5 });
  assert.equal(rolledBack.priorityCredit.remaining, 3);
  await sql('DROP TRIGGER fail_credit;');

  for (const song of fixtures.slice(0, 2)) {
    const added = await add(a, ...song, true);
    assert.equal(added.status, 200);
    assert.equal((await remove(a, added.data.request.id)).status, 200);
  }
  const thirdPriority = await add(a, ...fixtures[2], true);
  assert.equal(thirdPriority.status, 200);
  assert.equal((await queue(a)).priorityCredit.remaining, 0);
  assert.equal((await queue(b)).priorityCredit.remaining, 3);
  const bPriority = await add(b, ...fixtures[3], true);
  assert.equal(bPriority.status, 200);
  assert.equal((await add(e, ...fixtures[9], true)).status, 200);
  assert.equal((await add(f, ...fixtures[10], true)).status, 200);

  const competing = await Promise.all([add(c, ...fixtures[4], true), add(d, ...fixtures[5], true)]);
  assert.deepEqual(competing.map(({ status }) => status).sort(), [200, 409]);
  const failedIndex = competing.findIndex(({ status }) => status === 409);
  const waitingForPriority = failedIndex === 0 ? c : d;
  assert.equal(competing[failedIndex].data.error.code, 'GLOBAL_PRIORITY_LIMIT_REACHED');
  assert.equal((await queue(waitingForPriority)).priorityCredit.remaining, 3);
  const sixthPriority = await api('/admin/request-first', {
    token: admin, body: { title: fixtures[8][0], artist: fixtures[8][1] }
  });
  assert.equal(sixthPriority.status, 200);
  const adminPending = await add(admin, ...fixtures[7]);
  assert.equal((await promote(admin, adminPending.data.request.id)).status, 200);
  assert.equal((await queue(admin)).priorityCount, 7);
  assert.equal((await add(waitingForPriority, ...fixtures[failedIndex + 4], true)).data.error.code,
    'GLOBAL_PRIORITY_LIMIT_REACHED');
  assert.equal((await remove(admin, sixthPriority.data.request.id)).status, 200);
  assert.equal((await remove(admin, adminPending.data.request.id)).status, 200);

  assert.equal((await remove(b, bPriority.data.request.id)).status, 200);
  assert.equal((await add(waitingForPriority, ...fixtures[failedIndex + 4], true)).status, 200);
  const pending = await add(b, ...fixtures[6]);
  assert.equal(pending.status, 200);
  assert.deepEqual((await queue(a)).accountQuota, { remaining: 2, limit: 5 });
  assert.deepEqual((await queue(b)).accountQuota, { remaining: 3, limit: 5 });
  const id = pending.data.request.id;
  assert.equal((await promote(a, id)).data.error.code, 'REQUEST_OWNER_REQUIRED');
  assert.equal((await promote(b, id)).data.error.code, 'GLOBAL_PRIORITY_LIMIT_REACHED');
  assert.equal((await remove(a, id)).data.error.code, 'REQUEST_OWNER_REQUIRED');
  assert.equal((await remove(null, id)).status, 401);

  const removedId = thirdPriority.data.request.id;
  assert.equal((await remove(a, removedId)).status, 200);
  const updatedQueue = await queue(a);
  assert.equal(updatedQueue.queue.some((request) => request.id === removedId), false);
  assert.equal(updatedQueue.accountQuota.remaining, 2);
  assert.equal(updatedQueue.priorityCount, 4);
  assert.equal(updatedQueue.priorityCredit.remaining, 0);
  assert.equal((await add(a, ...fixtures[7], true)).data.error.code, 'PRIORITY_CREDIT_EXHAUSTED');
  await sql(`CREATE TRIGGER fail_credit BEFORE INSERT ON MemberPriorityCredits
    WHEN NEW.username = 'budi' BEGIN SELECT RAISE(ABORT, 'test credit rollback'); END;`);
  assert.equal((await promote(b, id)).status, 500);
  assert.equal((await queue(b)).queue.find((request) => request.id === id).isPriority, false);
  assert.equal((await queue(b)).priorityCredit.remaining, 2);
  await sql('DROP TRIGGER fail_credit;');
  assert.equal((await promote(b, id)).status, 200);
  assert.equal((await promote(b, id)).status, 200);
  assert.equal((await queue(b)).priorityCredit.remaining, 1);
  assert.equal((await queue(b)).queue.find((request) => request.id === id).isOwnRequest, true);
  for (const endpoint of ['/queue-info', '/requests']) {
    const findRequest = async (token) =>
      (await api(endpoint, { token })).data.queue.find((request) => request.id === id);
    const foreignRequest = await findRequest(a);
    assert.equal(foreignRequest.isOwnRequest, false);
    assert.deepEqual(foreignRequest.requester, { name: 'Budi', division: 'office' });
    const publicRequest = await findRequest();
    assert.deepEqual(publicRequest.requester, { name: 'Budi', division: 'office' });
    assert.equal(publicRequest.isOwnRequest, undefined);
    assert.deepEqual((await findRequest(admin)).requester,
      { username: 'budi', name: 'Budi', division: 'office' });
  }

  const playing = await api('/get-request', { bridge: true });
  assert.equal(playing.status, 200);
  assert.equal((await queue(e)).currentRequest.isOwnRequest, true);
  assert.equal((await remove(e, playing.data.id)).status, 404);
  assert.equal((await queue(e)).currentRequest.id, playing.data.id);
  assert.equal((await queue(a)).priorityCount, 4);
  await stop();
  await start();
  const aAfterRestart = (await login('rina.office')).data.token;
  const restoredQueue = await queue(aAfterRestart);
  assert.equal(restoredQueue.priorityCredit.remaining, 0);
  assert.equal(restoredQueue.accountQuota.remaining, 2);
  assert.equal(restoredQueue.queue.some((request) => request.id === removedId), false);
  assert.equal((await queue((await login('budi')).data.token)).priorityCredit.remaining, 1);
  await setClock(afterMidnight);
  assert.equal((await queue(aAfterRestart)).priorityCredit.remaining, 3);
  assert.equal((await queue(aAfterRestart)).accountQuota.remaining, 5);
  assert.equal((await add(aAfterRestart, ...fixtures[7], true)).status, 200);
  assert.equal((await queue(aAfterRestart)).priorityCredit.remaining, 2);
  assert.equal((await queue(aAfterRestart)).accountQuota.remaining, 4);
});

test('each member can submit five songs a day before playback starts', async (t) => {
  const { api, setClock } = await testServer(t);
  const register = async (username) => (await api('/auth/register', {
    body: { name: username, division: 'QC', username, password }
  })).data.token;
  const add = (token, [title, artist]) => api('/request-song', { token, body: { title, artist } });
  const remove = (token, id) => api(`/remove-request/${id}`, { token, method: 'DELETE' });
  const queue = async (token) => (await api('/queue-info', { token })).data;
  const a = await register('rina.qc');
  const b = await register('budi.qc');
  const songs = [
    ['Yellow', 'Coldplay'], ['Bad Guy', 'Billie Eilish'], ['Hati-Hati di Jalan', 'Tulus'],
    ['Hampa', 'Ari Lasso'], ['No Surprises', 'Radiohead'], ['Toxic', 'Britney Spears'],
    ['Bento', 'Iwan Fals'], ['Pupus', 'Dewa 19'], ['Sial', 'Mahalini'],
    ['Dynamite', 'BTS'], ['September', 'Earth Wind and Fire'], ['Bird Set Free', 'Sia']
  ];
  const firstDay = new Map();
  for (const [token, startIndex] of [[a, 0], [b, 6]]) {
    assert.deepEqual((await queue(token)).accountQuota, { remaining: 5, limit: 5 });
    const ids = [];
    for (const song of songs.slice(startIndex, startIndex + 5)) {
      const added = await add(token, song);
      assert.equal(added.status, 200);
      ids.push(added.data.request.id);
    }
    firstDay.set(token, ids);
    const personalQueue = await queue(token);
    assert.deepEqual(personalQueue.queue.filter((request) => request.isOwnRequest).map(({ id }) => id), ids.slice(0, 1));
    assert.deepEqual(personalQueue.waitingRequests.map(({ id }) => id), ids.slice(1));
  }
  assert.deepEqual((await queue(a)).accountQuota, { remaining: 0, limit: 5 });
  assert.deepEqual((await queue(b)).accountQuota, { remaining: 0, limit: 5 });
  assert.equal((await queue()).queueLength, 2);
  assert.equal((await add(b, songs[11])).data.error.code, 'DAILY_REQUEST_LIMIT_REACHED');

  assert.equal((await remove(a, firstDay.get(a)[4])).status, 200);
  assert.equal((await queue(a)).waitingRequests.length, 3);
  assert.equal((await queue(a)).accountQuota.remaining, 0);
  assert.equal((await add(a, songs[5])).data.error.code, 'DAILY_REQUEST_LIMIT_REACHED');

  await setClock(afterMidnight);
  assert.equal((await queue(a)).accountQuota.remaining, 5);
  assert.equal((await queue(b)).accountQuota.remaining, 5);
  assert.equal((await add(a, songs[5])).status, 200);
  const nextDaySong = await add(b, songs[11]);
  assert.equal(nextDaySong.status, 200);
  const nextDayQueue = await queue(b);
  assert.equal(nextDayQueue.queue.filter((request) => request.isOwnRequest).length, 1);
  assert.deepEqual(nextDayQueue.waitingRequests.map(({ id }) => id),
    [...firstDay.get(b).slice(1), nextDaySong.data.request.id]);
  assert.equal(nextDayQueue.accountQuota.remaining, 4);
});

test('Super Admin can schedule new member requests while the existing queue keeps playing', async (t) => {
  const { api, setClock, stop, start } = await testServer(t);
  const login = async () => (await api('/auth/login', { body: { username: 'rina', password } })).data.token;
  const adminLogin = async () => (await api('/admin/login', { body: { password } })).data.token;
  let member = (await api('/auth/register', {
    body: { name: 'Rina', division: 'QC', username: 'rina', password }
  })).data.token;
  const admin = await adminLogin();
  const saveSchedule = (token, body) => api('/admin/request-schedule', { token, body });
  const add = (token, title, artist, isPriority = false) =>
    api('/request-song', { token, body: { title, artist, isPriority } });
  const queue = async (token) => (await api('/queue-info', { token })).data;
  const daySchedule = { enabled: true, startTime: '09:00', endTime: '17:00' };

  assert.equal((await queue()).requestSchedule?.isOpen, true);
  assert.equal((await saveSchedule(member, daySchedule)).status, 403);
  assert.equal((await saveSchedule(admin, { ...daySchedule, endTime: '09:00' })).data.error.code, 'INVALID_REQUEST_SCHEDULE');
  assert.equal((await saveSchedule(admin, daySchedule)).status, 200);
  const closed = await add(member, 'Yellow', 'Coldplay');
  assert.equal(closed.status, 403);
  assert.equal(closed.data.error.code, 'REQUEST_SCHEDULE_CLOSED');
  assert.equal(closed.data.error.meta.requestSchedule.nextOpenTime, '09:00');
  assert.equal((await queue(member)).accountQuota.remaining, 5);

  const adminSong = await add(admin, 'Pupus', 'Dewa 19');
  assert.equal(adminSong.status, 200);
  assert.equal((await api('/remove-request/' + adminSong.data.request.id, { token: admin, method: 'DELETE' })).status, 200);

  await setClock(Date.parse('2026-12-02T02:00:00Z'));
  member = await login();
  assert.equal((await queue()).requestSchedule.isOpen, true);
  const first = await add(member, 'Yellow', 'Coldplay');
  const waiting = await add(member, 'Hampa', 'Ari Lasso');
  assert.equal(first.status, 200);
  assert.equal(waiting.data.request.status, 'waiting');

  await setClock(Date.parse('2026-12-02T10:00:00Z'));
  assert.equal((await queue()).requestSchedule.isOpen, false);
  assert.equal((await add(member, 'Bad Guy', 'Billie Eilish', true)).data.error.code, 'REQUEST_SCHEDULE_CLOSED');
  const playback = await api('/get-request', { bridge: true });
  assert.equal(playback.data.id, first.data.request.id);
  const afterPlayback = await queue(member);
  assert.equal(afterPlayback.queue[0].id, waiting.data.request.id);
  assert.equal(afterPlayback.accountQuota.remaining, 3);
  assert.equal(afterPlayback.priorityCredit.remaining, 3);

  await stop();
  await start();
  const restored = await queue(await login());
  assert.equal(restored.requestSchedule.isOpen, false);
  assert.equal(restored.requestSchedule.startTime, '09:00');
  assert.equal(restored.requestSchedule.endTime, '17:00');
  const overnight = { enabled: true, startTime: '22:00', endTime: '02:00' };
  const restartedAdmin = await adminLogin();
  assert.equal((await saveSchedule(restartedAdmin, overnight)).status, 200);
  await setClock(Date.parse('2026-12-02T18:59:59Z'));
  assert.equal((await queue()).requestSchedule.isOpen, true);
  await setClock(Date.parse('2026-12-02T19:00:00Z'));
  assert.equal((await queue()).requestSchedule.isOpen, false);
  assert.equal((await saveSchedule(await adminLogin(), { ...overnight, enabled: false })).status, 200);
  assert.equal((await queue()).requestSchedule.isOpen, true);
});

test('the 200-song global limit sends a member’s song to their waiting list', async (t) => {
  const { api, sql, stop, start } = await testServer(t);
  await stop();
  await sql(`ALTER TABLE Requests DROP COLUMN requester;
  INSERT INTO AppStates (key, stats, createdAt, updatedAt) VALUES (
    'state', '{"_queueSettings":{"requestSchedule":{"enabled":true,"startTime":"23:00","endTime":"00:01"}}}',
    '2026-01-01', '2026-01-01'
  ) ON CONFLICT(key) DO UPDATE SET stats = excluded.stats;
  WITH RECURSIVE counter(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM counter WHERE n < 199
  )
  INSERT INTO Requests (id, query, time, title, artist, queueOrder, createdAt, updatedAt)
  SELECT 'legacy-' || n, 'Stored Song ' || n || ' - Legacy Band', 0, 'Stored Song ' || n,
    'Legacy Band', n, '2026-01-01', '2026-01-01' FROM counter;`);
  await start();
  const admin = (await api('/admin/login', { body: { password } })).data.token;
  const member = (await api('/auth/register', {
    body: { name: 'Rina', division: 'finishing', username: 'rina', password }
  })).data.token;
  const other = (await api('/auth/register', {
    body: { name: 'Budi', division: 'finishing', username: 'budi', password }
  })).data.token;
  const add = (token, title) => api('/request-song', { token, body: { title, artist: 'Coldplay' } });

  const lastSong = await add(member, 'Yellow');
  assert.equal(lastSong.status, 200);
  assert.equal(lastSong.data.queueLimit, 200);
  assert.equal(lastSong.data.remainingSlots, 0);
  const waitingSong = await add(other, 'Clocks');
  assert.equal(waitingSong.data.request.status, 'waiting');
  assert.equal((await add(admin, 'Fix You')).data.error.code, 'QUEUE_FULL');
  const { data } = await api('/queue-info', { token: admin });
  assert.equal(data.queue[0].requester, null);
  assert.equal(data.queue.length, 200);
  assert.equal(data.requestSchedule.isOpen, true);
  assert.equal(data.requestSchedule.startTime, '23:00');
  assert.equal((await api('/remove-request/legacy-1', { token: admin, method: 'DELETE' })).status, 200);
  const { data: updatedQueue } = await api('/queue-info', { token: other });
  assert.equal(updatedQueue.queueLength, 200);
  assert.equal(updatedQueue.queue.at(-1).id, waitingSong.data.request.id);
  assert.deepEqual(updatedQueue.waitingRequests, []);
});

test('a member’s waiting songs keep their order when the first artist has no global slot', async (t) => {
  const { api } = await testServer(t);
  const admin = (await api('/admin/login', { body: { password } })).data.token;
  const member = (await api('/auth/register', {
    body: { name: 'Rina', division: 'QC', username: 'rina', password }
  })).data.token;
  const add = (token, title, artist = 'Coldplay') => api('/request-song', { token, body: { title, artist } });
  const globalSongs = [];
  for (const title of ['Yellow', 'Clocks', 'Fix You']) {
    const result = await add(admin, title);
    assert.equal(result.status, 200);
    globalSongs.push(result.data.request.id);
  }

  const first = await add(member, 'The Scientist');
  const second = await add(member, 'Hampa', 'Ari Lasso');
  assert.equal(first.data.request.status, 'waiting');
  assert.equal(second.data.request.status, 'waiting');
  assert.equal((await add(admin, 'Paradise')).data.error.code, 'ARTIST_QUEUE_LIMIT_REACHED');
  assert.equal((await api(`/remove-request/${globalSongs[0]}`, { token: admin, method: 'DELETE' })).status, 200);
  const { data: advanced } = await api('/queue-info', { token: member });
  assert.deepEqual(advanced.queue.map(({ id }) => id), [...globalSongs.slice(1), first.data.request.id]);
  assert.deepEqual(advanced.waitingRequests.map(({ id }) => id), [second.data.request.id]);

  const cleared = await api('/clear-requests', { token: admin, method: 'DELETE' });
  assert.equal(cleared.data.clearedCount, 4);
  const { data: empty } = await api('/queue-info', { token: member });
  assert.deepEqual(empty.queue, []);
  assert.deepEqual(empty.waitingRequests, []);
  assert.equal(empty.accountQuota.remaining, 3);
});

test('Super Admin can reset a division account password and revoke only that account’s sessions', async (t) => {
  const { api, start, stop } = await testServer(t);
  const register = (username, name) =>
    api('/auth/register', { body: { name, division: 'QC', username, password } });
  const login = (username, loginPassword = password) =>
    api('/auth/login', { body: { username, password: loginPassword } });
  const adminLogin = async (loginPassword) =>
    (await api('/admin/login', { body: { password: loginPassword } })).data.token;
  const sessionStatus = (token) => api('/auth/session', { token });
  const reset = (token, username, newPassword) =>
    api('/admin/set-password', { token, body: { role: 'member', username, password: newPassword } });

  const rina = (await register('rina', 'Rina')).data.token;
  const rinaOtherSession = (await login('rina')).data.token;
  const budi = (await register('budi', 'Budi')).data.token;
  const superAdmin = await adminLogin(password);
  const newPassword = 'Pengganti password 456';

  for (const token of [rina, null]) {
    assert.equal((await api('/admin/members', { token })).status, 403);
    assert.equal((await reset(token, 'rina', newPassword)).status, 403);
  }
  const accounts = await api('/admin/members', { token: superAdmin });
  assert.deepEqual(accounts.data.members, [
    { username: 'budi', name: 'Budi', division: 'QC' },
    { username: 'rina', name: 'Rina', division: 'QC' }
  ]);
  assert.equal((await reset(superAdmin, '', newPassword)).status, 400);
  assert.equal((await reset(superAdmin, 'missing', newPassword)).status, 404);
  assert.equal((await reset(superAdmin, 'rina', 'singkat')).status, 400);
  assert.equal((await sessionStatus(rina)).status, 200);

  assert.equal((await api('/request-song', {
    token: rina, body: { title: 'Yellow', artist: 'Coldplay', isPriority: true }
  })).status, 200);
  assert.equal((await reset(superAdmin, 'RINA', newPassword)).status, 200);
  assert.equal((await sessionStatus(rina)).status, 401);
  assert.equal((await sessionStatus(rinaOtherSession)).status, 401);
  assert.equal((await sessionStatus(budi)).status, 200);
  assert.equal((await sessionStatus(superAdmin)).status, 200);
  assert.equal((await login('rina')).status, 401);

  await stop();
  await start();
  assert.equal((await login('rina')).status, 401);
  const rinaAfterReset = await login('rina', newPassword);
  assert.equal(rinaAfterReset.status, 200);
  const { data } = await api('/queue-info', { token: rinaAfterReset.data.token });
  assert.equal(data.priorityCredit.remaining, 2);
  assert.equal(data.queue[0].isOwnRequest, true);
});

test('a legacy Admin password cannot sign in or authorize queue and bridge routes', async (t) => {
  const { api, sql } = await testServer(t);
  await sql(`INSERT OR REPLACE INTO AdminCredentials (role, password, updatedAtMs, createdAt, updatedAt)
    VALUES ('admin', '${legacyAdminPassword}', 0, '2026-01-01', '2026-01-01');`);
  const adminSecret = legacyAdminPassword;
  const legacyLogin = await api('/admin/login', { body: { password: adminSecret } });
  assert.equal(legacyLogin.status, 401);
  assert.equal((await api('/get-request', { adminSecret })).status, 403);
  assert.equal((await api('/request-song', { adminSecret, body: { title: 'Yellow', artist: 'Coldplay' } })).status, 401);
  assert.equal((await api('/admin/members', { adminSecret })).status, 403);

  const superLogin = await api('/admin/login', { body: { password } });
  assert.equal(superLogin.status, 200);
  assert.equal(superLogin.data.role, 'super');
  const token = superLogin.data.token;
  assert.equal((await api('/admin/set-password', { token, body: { role: 'admin', password } })).data.error.code, 'INVALID_ROLE');
  assert.equal((await api('/admin/set-password', { token, body: { password } })).data.error.code, 'INVALID_ROLE');
  assert.equal((await api('/get-request', { bridge: true })).status, 204);
  assert.equal((await api('/get-request', { adminSecret: password })).status, 204);
  assert.equal((await api('/get-request', { token })).status, 204);

  const newPassword = 'New Super Admin password';
  assert.equal((await api('/admin/set-password', { token, body: { role: 'super', password: newPassword } })).status, 200);
  assert.equal((await api('/auth/session', { token })).status, 401);
  assert.equal((await api('/get-request', { adminSecret: password })).status, 403);
  assert.equal((await api('/get-request', { adminSecret: newPassword })).status, 204);
});

test('Leader accounts and request snapshots share one division after migration', async (t) => {
  const { api, start, stop, sql } = await testServer(t);
  const register = (username, division) =>
    api('/auth/register', { body: { name: username, division, username, password } });
  const original = await register('rina.leader', 'leadear');
  assert.equal(original.status, 201);
  const added = await api('/request-song', {
    token: original.data.token, body: { title: 'Yellow', artist: 'Coldplay', isPriority: true }
  });
  assert.equal(added.status, 200);
  await stop();

  await sql(`
    DROP TABLE MemberRequestUsages;
    UPDATE Members SET division = 'leadear' WHERE username = 'rina.leader';
    UPDATE Requests SET requester = json_set(requester, '$.division', 'leadear');
    INSERT INTO AppStates (key, activeRequest, requestLockUntil, createdAt, updatedAt)
    SELECT 'state', json_object('id', 'legacy-active', 'time', time, 'requester', json(requester)),
      ${beforeMidnight + 180000}, createdAt, updatedAt FROM Requests WHERE true
    ON CONFLICT(key) DO UPDATE SET activeRequest = excluded.activeRequest,
      requestLockUntil = excluded.requestLockUntil;
    INSERT INTO Histories (id, song, request, timestamp, duration, createdAt, updatedAt)
    SELECT 'legacy-history', json_object('title', title, 'artist', artist),
      json_object('id', 'legacy-played', 'time', time, 'requester', json(requester)),
      time, 180000, createdAt, updatedAt FROM Requests;
  `);
  await start();

  const login = await api('/auth/login', { body: { username: 'rina.leader', password } });
  assert.equal(login.data.account.division, 'leader');
  const newAccount = await register('budi.leader', 'leader');
  assert.equal(newAccount.status, 201);
  const { data: queue } = await api('/queue-info', { token: newAccount.data.token });
  assert.deepEqual(queue.accountQuota, { remaining: 5, limit: 5 });
  const ownQueue = await api('/queue-info', { token: login.data.token });
  assert.deepEqual(ownQueue.data.accountQuota, { remaining: 2, limit: 5 });
  assert.equal(queue.queue[0].requester.division, 'leader');
  const { data: admin } = await api('/admin/login', { body: { password } });
  const { data: status } = await api('/status', { token: admin.token });
  const { data: history } = await api('/history', { token: admin.token });
  assert.equal(status.activeRequest.requester.division, 'leader');
  assert.equal(history.history[0].request.requester.division, 'leader');
  assert.equal(original.data.account.division, 'leader');
});
