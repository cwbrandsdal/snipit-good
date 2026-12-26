'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const vm = require('node:vm');

// Run the real main-process modules with only synthetic I/O. No Electron profile,
// browser, loopback socket, screen, clipboard or online services are touched.
function desktop(files = new Map()) {
  const handlers = new Map();
  const opened = Promise.withResolvers();
  let callback;
  const state = {
    files, copied: [], requests: [], puts: 0, exchanges: 0,
    session: { user: { id: 'user_test', email: 'synthetic', email_verified: true },
      access_token: 'synthetic', refresh_token: 'synthetic' },
    invoke: (name, payload) => handlers.get(name)({}, payload),
    async login(mode) {
      const result = state.invoke('auth:login', mode);
      const url = new URL(await opened.promise);
      state.params = url.searchParams;
      await callback({ url: '/auth/callback?code=test&state=' + state.params.get('state') },
        { writeHead() {}, end() {} });
      return result;
    },
  };
  const image = {
    isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }),
    toPNG: () => Buffer.from('capture'), resize: () => image, toJPEG: () => Buffer.from('thumb'),
  };
  const modules = {
    'node:crypto': require('node:crypto'), 'node:path': path, 'node:url': require('node:url'),
    'node:child_process': {}, './gdi-capture': {}, './win-enum': {},
    'node:fs': {
      existsSync: file => files.has(file), mkdirSync() {},
      readFileSync: file => files.get(file), writeFileSync: (file, data) => files.set(file, data),
      unlinkSync: file => files.delete(file), statSync: file => ({ size: files.get(file).length }),
      createReadStream: file => Readable.from([files.get(file)]),
    },
    'node:http': {
      createServer(handler) {
        callback = handler;
        return { once() {}, close() {}, listen(_port, _host, ready) { ready(); } };
      },
    },
    'node:https': {
      request(options, respond) {
        assert.equal(options.method, 'PUT');
        state.puts++;
        const req = new Writable({ write(_data, _encoding, done) { done(); } });
        req.setTimeout = () => {};
        req.on('finish', () => respond(Object.assign(Readable.from([]), { statusCode: 201 })));
        return req;
      },
    },
    electron: {
      app: { requestSingleInstanceLock: () => false, quit() {}, getPath: name => name },
      ipcMain: { on() {}, handle: (name, handler) => handlers.set(name, handler) },
      nativeImage: { createFromDataURL: () => image },
      clipboard: { writeText: text => state.copied.push(text) },
      shell: { openExternal: opened.resolve },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: Buffer.from, decryptString: b => b.toString() },
    },
  };
  function load(name, fetch) {
    const dir = path.join(__dirname, '..', 'src', 'main');
    const filename = path.join(dir, name + '.js');
    const module = { exports: {} };
    vm.runInNewContext(readFileSync(filename, 'utf8'), {
      module, __dirname: dir, require(id) { assert.ok(id in modules, id); return modules[id]; },
      fetch, process: { env: { SNIPIT_WORKOS_CLIENT_ID: 'client_test', SNIPIT_SHARE_API: 'https://local.invalid' }, argv: [] },
      URL, Buffer, AbortSignal, setTimeout, clearTimeout, clearInterval,
    }, { filename });
    return module.exports;
  }
  state.auth = modules['./auth'] = load('auth', async () => {
    state.exchanges++;
    if (state.offline) throw new Error('offline');
    return Response.json(state.session, { status: state.authStatus || 200 });
  });
  modules['./share'] = load('share', async (url, options) => {
    state.requests.push([options.method || 'GET', new URL(url).pathname]);
    return state.reply();
  });
  load('main');
  return state;
}

test('registration uses AuthKit PKCE and a verified account can use the library offline', async () => {
  const app = desktop();
  assert.equal((await app.login('sign-up')).ok, true);
  assert.equal(app.params.get('screen_hint'), 'sign-up');
  assert.equal(app.params.get('provider'), 'authkit');
  assert.equal(app.params.get('code_challenge_method'), 'S256');
  assert.ok(app.params.get('code_challenge'));
  assert.equal(app.auth.isSignedIn(), true);
  assert.equal(app.requests.length, 0);

  const restarted = desktop(app.files);
  restarted.offline = true;
  assert.equal(await restarted.auth.refresh(), true);
  assert.equal(restarted.auth.getAccessToken(), null);
  const id = restarted.invoke('library:add-variant', { dataUrl: 'synthetic' });
  assert.equal(restarted.invoke('library:list')[0].id, id);
  assert.equal(restarted.requests.length, 0);
  restarted.auth.dispose();
});

test('unverified and incomplete sign-ins never establish a desktop session', async () => {
  for (const user of [{ email_verified: false }, { email_verified: undefined }, { id: '' }]) {
    const app = desktop();
    Object.assign(app.session.user, user);
    assert.equal((await app.login()).ok, false);
    assert.equal(app.params.has('screen_hint'), false);
    assert.equal(app.auth.isSignedIn(), false);
    assert.equal(app.auth.getAccessToken(), null);
    assert.equal(app.files.size, 0);
  }
});

test('legacy sessions retain offline access, then enforce verification on the next refresh', async () => {
  const app = desktop();
  await app.login();
  const file = path.join('userData', 'auth.json');
  const legacy = JSON.parse(app.files.get(file));
  delete legacy.clientId;
  delete legacy.user.emailVerified;
  app.files.set(file, JSON.stringify(legacy));
  const restarted = desktop(app.files);
  restarted.offline = true;
  assert.equal(await restarted.auth.refresh(), true);
  assert.equal(restarted.auth.getAccessToken(), null);
  restarted.offline = false;
  restarted.session.user.email_verified = false;
  assert.equal(await restarted.auth.refresh(), false);
  assert.equal(restarted.auth.isSignedIn(), false);
  assert.equal(restarted.files.has(file), false);
  restarted.auth.dispose();
});

test('throttling preserves local access, explicit rejection clears the session', async () => {
  const app = desktop();
  await app.login();
  app.authStatus = 429;
  assert.equal(await app.auth.refresh(), true);
  app.authStatus = 401;
  assert.equal(await app.auth.refresh(), false);
  assert.equal(app.auth.getAccessToken(), null);
  assert.equal(app.files.size, 0);
  app.auth.dispose();
});

const slot = () => Response.json({ id: 'test', shareUrl: 'https://local.invalid/s/test',
  uploadUrl: 'https://storage.invalid/test' });
for (const [status, expected] of [[403, /invite-only/], [503, /try again later/i]]) {
  test(`hosting HTTP ${status} preserves local files, clipboard and sign-in at every stage`, async () => {
    const app = desktop();
    await app.login();
    const id = app.invoke('library:add-variant', { dataUrl: 'synthetic' });
    const original = new Map(app.files);
    const refusal = () => new Response(null, { status });
    app.reply = refusal;
    for (const [name, input] of [['share:create', { id }], ['share:list'], ['share:revoke', 'test']]) {
      assert.match((await app.invoke(name, input)).error, expected);
    }
    assert.equal(app.puts, 0);
    app.reply = () => { app.reply = refusal; return slot(); };
    assert.match((await app.invoke('share:create', { dataUrl: 'edited' })).error, expected);
    assert.equal(app.puts, 1);
    assert.deepEqual(app.requests.at(-1), ['POST', '/api/shares/test/complete']);
    assert.deepEqual(app.files, original);
    assert.equal(app.invoke('library:list')[0].id, id);
    assert.deepEqual(app.copied, []);
    assert.equal(app.exchanges, 1);
    assert.equal(app.auth.isSignedIn(), true);
  });
}

test('an invited session refreshes once on 401 and copies the link only after completion', async () => {
  const app = desktop();
  await app.login();
  const responses = [new Response(null, { status: 401 }), slot(), Response.json({ status: 'active' })];
  app.reply = () => responses.shift();
  const result = await app.invoke('share:create', { dataUrl: 'edited' });
  assert.equal(result.ok, true);
  assert.equal(app.exchanges, 2);
  assert.equal(app.puts, 1);
  assert.deepEqual(app.copied, ['https://local.invalid/s/test']);
});
