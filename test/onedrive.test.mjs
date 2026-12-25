import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import createPlugin from '../plugins/onedrive/index.js';

const folder = { id: 'folder1', name: '小说', folder: { childCount: 3 }, size: 999,
  lastModifiedDateTime: '2026-12-20T00:00:00Z', webUrl: 'https://onedrive.live.com/folder1',
  parentReference: { path: '/drive/root:/Archive/04_阅读' } };
const txt = { id: 'file1', name: '测试书.txt', file: {}, size: 2048,
  lastModifiedDateTime: '2026-12-21T00:00:00Z', webUrl: 'https://onedrive.live.com/file1',
  parentReference: { path: '/drive/root:/Archive/04_阅读/小说' } };
const epub = { id: 'file2', name: '另一本.epub', file: {}, size: 4096,
  lastModifiedDateTime: '2026-12-22T00:00:00Z', webUrl: 'https://onedrive.live.com/file2',
  parentReference: { path: '/drive/root:/Archive/04_阅读/小说' } };
const cbz = { id: 'file3', name: '漫画.cbz', file: {}, size: 999999,
  lastModifiedDateTime: '2026-12-22T00:00:00Z', webUrl: 'https://onedrive.live.com/file3',
  parentReference: { path: '/drive/root:/Archive/04_阅读/小说' } };

function mockHost() {
  const storage = new Map();
  const requests = [];
  return {
    requests,
    error: (code, message) => Object.assign(new Error(message), { code }),
    crypto: { sha256: async (text) => createHash('sha256').update(text).digest('hex') },
    storage: {
      get: async (key) => storage.get(key) ?? null,
      set: async (key, value) => { storage.set(key, value); },
    },
    request: async ({ url, method, headers, body }) => {
      requests.push({ url, method });
      if (url.includes('login.microsoftonline.com')) {
        assert.match(body, /grant_type=refresh_token/);
        assert.match(body, /refresh_token=refresh-1/);
        return { status: 200, headers: {}, body: JSON.stringify({
          access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 }) };
      }
      assert.equal(headers.Authorization, 'Bearer access-1');
      if (url.includes('/root:/Archive/04_%E9%98%85%E8%AF%BB:/children')) {
        return { status: 200, headers: {}, body: JSON.stringify({ value: [folder, txt] }) };
      }
      if (url.includes('/items/folder1/children')) {
        return { status: 200, headers: {}, body: JSON.stringify({ value: [txt, epub, cbz] }) };
      }
      if (url.includes('/items/folder1?')) {
        return { status: 200, headers: {}, body: JSON.stringify(folder) };
      }
      if (url.includes('/items/file1') && !url.includes('$select')) {
        return { status: 200, headers: {}, body: JSON.stringify({
          ...txt, '@microsoft.graph.downloadUrl': 'https://storage.live.com/download?token=temporary' }) };
      }
      if (url.includes('/search(')) {
        return { status: 200, headers: {}, body: JSON.stringify({ value: [txt, cbz] }) };
      }
      return { status: 404, headers: {}, body: '{}' };
    },
  };
}

const input = { settings: { clientId: 'client-1', refreshToken: 'refresh-1', rootPath: 'Archive/04_阅读' } };

test('onedrive plugin: browse/detail/chapters/read, cbz excluded from chapters', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);

  const latest = await plugin.latest({ ...input, page: 1 });
  assert.deepEqual(latest.items.map((i) => i.id), ['d:folder1', 'f:file1']);

  const detail = await plugin.detail({ ...input, itemId: 'd:folder1' });
  assert.match(detail.description, /可读文件 2 个/);
  assert.match(detail.description, /漫画\.cbz/);

  const chapters = await plugin.chapters({ ...input, itemId: 'd:folder1', page: 1 });
  assert.deepEqual(chapters.items.map((c) => c.id), ['file2', 'file1'].sort((a, b) =>
    '另一本'.localeCompare('测试书', 'zh-CN') < 0 ? (a === 'file2' ? -1 : 1) : (a === 'file1' ? -1 : 1)));
  assert.ok(chapters.items.every((c) => !c.title.includes('漫画')));

  const content = await plugin.read({ ...input, itemId: 'd:folder1', chapterId: 'file1' });
  assert.equal(content.kind, 'ebook');
  assert.equal(content.format, 'txt');
  assert.match(content.resource.url, /^https:\/\/storage\.live\.com\//);

  const found = await plugin.search({ ...input, query: '测试', page: 1 });
  assert.deepEqual(found.items.map((i) => i.id), ['f:file1']);

  // access token exchanged once, then reused from storage
  const tokenRequests = host.requests.filter((r) => r.url.includes('login.microsoftonline.com'));
  assert.equal(tokenRequests.length, 1);
});

test('onedrive plugin: missing credentials is AUTH_REQUIRED', async () => {
  const plugin = createPlugin(mockHost());
  await assert.rejects(plugin.latest({ settings: {}, page: 1 }),
    (error) => error.code === 'AUTH_REQUIRED');
});
