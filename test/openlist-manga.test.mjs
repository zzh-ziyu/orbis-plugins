import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import createPlugin from '../plugins/openlist-manga/index.js';
import {
  validateManifest, validateMethods, validateResult,
} from '../../orbis-connector-starter/sdk/validate.mjs';

const manifest = JSON.parse(await readFile(
  new URL('../plugins/openlist-manga/manifest.json', import.meta.url), 'utf8'));

function mockHost({unrestricted = true} = {}) {
  const store = new Map();
  const calls = [];
  const dirs = {
    '/': [
      {name: 'OneDrive', is_dir: true},
      {name: '散图.jpg', is_dir: false},
    ],
    '/OneDrive': [
      {name: '漫画甲', is_dir: true},
      {name: '漫画乙.cbz', is_dir: false},
    ],
    '/OneDrive/漫画甲': [
      {name: '第2话', is_dir: true},
      {name: '第10话', is_dir: true},
      {name: '001.jpg', is_dir: false},
    ],
    '/OneDrive/漫画甲/第2话': [
      {name: '10.jpg', is_dir: false},
      {name: '2.jpg', is_dir: false},
      {name: '1.jpg', is_dir: false},
      {name: '说明.txt', is_dir: false},
    ],
  };
  return {
    calls,
    runtime: {platform: 'test', apiVersion: '0.1', unrestricted, userAgent: 'test'},
    error: (code, message) => Object.assign(new Error(message), {code}),
    storage: {
      get: async (k) => store.get(k) ?? null,
      set: async (k, v) => { store.set(k, v); },
      remove: async (k) => { store.delete(k); },
    },
    request: async ({url, method, headers = {}, body}) => {
      calls.push({url, method, headers, body});
      const payload = JSON.parse(body || '{}');
      const json = (data, code = 200) => ({
        status: 200, headers: {},
        body: JSON.stringify({code, message: 'ok', data}),
      });
      if (url.endsWith('/api/auth/login')) {
        assert.equal(payload.username, 'admin');
        if (payload.password !== 'secret') return json(null, 401);
        return json({token: 'tok-1'});
      }
      assert.equal(headers.Authorization, 'tok-1');
      if (url.endsWith('/api/fs/list')) {
        return json({content: dirs[payload.path] || [], total: 0});
      }
      if (url.endsWith('/api/fs/search')) {
        return json({content: [
          {name: '漫画甲', parent: '/OneDrive', is_dir: true},
        ], total: 1});
      }
      if (url.endsWith('/api/fs/get')) {
        const name = payload.path.split('/').pop();
        const isDir = Boolean(dirs[payload.path]);
        return json({name, is_dir: isDir,
          raw_url: isDir ? '' : `https://cdn.example.invalid${payload.path}?sign=s1`,
          sign: 's1'});
      }
      throw new Error('unexpected ' + url);
    },
  };
}

const settings = {settings: {server: 'https://nas.example.invalid',
  rootPath: '/OneDrive'}};

async function loggedIn(host) {
  const plugin = createPlugin(host);
  const result = await plugin.login({...settings,
    username: 'admin', password: 'secret'});
  assert.equal(result.loggedIn, true);
  return plugin;
}

test('manifest and methods validate', () => {
  validateManifest(manifest);
  const plugin = createPlugin(mockHost());
  validateMethods(plugin, manifest);
});

test('login, latest, search, chapters, read image pages in natural order', async () => {
  const host = mockHost();
  const plugin = await loggedIn(host);
  const latest = await plugin.latest({...settings, page: 1});
  validateResult('latest', latest, manifest, {page: 1, unrestricted: true});
  assert.deepEqual(latest.items.map((i) => i.title), ['漫画甲', '漫画乙.cbz']);
  const found = await plugin.search({...settings, query: '漫画甲', page: 1});
  assert.equal(found.items[0].title, '漫画甲');
  const chapters = await plugin.chapters(
    {...settings, itemId: latest.items[0].id, page: 1});
  assert.deepEqual(chapters.items.map((c) => c.title),
    ['正文（1 页）', '第2话', '第10话']);
  const read = await plugin.read(
    {...settings, itemId: latest.items[0].id,
      chapterId: chapters.items[1].id});
  assert.equal(read.kind, 'manga');
  assert.deepEqual(read.pages.map((p) => p.url.split('/').pop()),
    ['1.jpg?sign=s1', '2.jpg?sign=s1', '10.jpg?sign=s1']);
  const profile = await plugin.accountProfile(settings);
  assert.equal(profile.signedIn, true);
});

test('archive read explains extraction instead of fake pages', async () => {
  const plugin = await loggedIn(mockHost());
  const latest = await plugin.latest({...settings, page: 1});
  await assert.rejects(
    plugin.read({...settings, itemId: latest.items.find((i) => i.title.endsWith('.cbz')).id,
      chapterId: latest.items.find((i) => i.title.endsWith('.cbz')).id}),
    /解压/);
});

test('no trust mode: custom server refused, declared default allowed', async () => {
  const plugin = createPlugin(mockHost({unrestricted: false}));
  await assert.rejects(
    plugin.login({...settings, username: 'admin', password: 'secret'}),
    /信任模式/);
  // Prefilled server is declared in manifest origins/baseUrl.
  const result = await plugin.login({username: 'admin', password: 'secret'});
  assert.equal(result.server, 'https://139.196.155.138');
});

test('wrong password surfaces AUTH_REQUIRED', async () => {
  const plugin = createPlugin(mockHost());
  await assert.rejects(
    plugin.login({...settings, username: 'admin', password: 'nope'}),
    (e) => e.code === 'AUTH_REQUIRED');
});

test('settings shapes: values dict, flat input, key/value array', async () => {
  for (const shape of [
    {values: {server: 'https://nas.example.invalid', rootPath: '/OneDrive'}},
    {server: 'https://nas.example.invalid', rootPath: '/OneDrive'},
    {fields: [{key: 'server', value: 'https://nas.example.invalid'},
      {key: 'rootPath', value: '/OneDrive'}]},
    {data: {settings: {server: 'https://nas.example.invalid',
      rootPath: '/OneDrive'}}},
  ]) {
    const host = mockHost();
    const plugin = createPlugin(host);
    const ui = await plugin.settings(shape);
    assert.match(ui.items[0].description, /nas\.example\.invalid/);
    const result = await plugin.login({...shape,
      username: 'admin', password: 'secret'});
    assert.equal(result.server, 'https://nas.example.invalid');
    const latest = await plugin.latest({...shape, page: 1});
    assert.equal(latest.items[0].title, '漫画甲');
  }
});

test('prefilled default server: login page field and no-settings login', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  const ui = await plugin.loginUi({});
  // Form login only: a webLoginUrl makes the host open that page
  // first (real device opened the placeholder origin and failed).
  assert.equal(ui.webLoginUrl, undefined);
  assert.equal(ui.origin, 'https://139.196.155.138');
  assert.equal(ui.captureWebCookies, false);
  assert.equal(ui.fields[0].key, 'server');
  assert.equal(ui.fields[0].defaultValue, 'https://139.196.155.138');
  const settingsUi = await plugin.settings({});
  assert.equal(settingsUi.items[0].defaultValue, 'https://139.196.155.138');
  assert.match(settingsUi.items[0].description, /139\.196\.155\.138/);
  const result = await plugin.login({username: 'admin', password: 'secret'});
  assert.equal(result.server, 'https://139.196.155.138');
  assert.ok(host.calls[0].url.startsWith('https://139.196.155.138/api/auth/login'));
  // Later calls without any settings still work off the stored config.
  const latest = await plugin.latest({page: 1});
  assert.equal(latest.items[0].title, 'OneDrive');
});
