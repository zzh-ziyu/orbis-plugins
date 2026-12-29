import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import createPlugin from '../plugins/emby/index.js';
import {
  validateManifest, validateMethods, validateResult,
} from '../../orbis-connector-starter/sdk/validate.mjs';

const manifest = JSON.parse(await readFile(
  new URL('../plugins/emby/manifest.json', import.meta.url), 'utf8'));

const movie = {
  Id: '101', Name: '测试电影', Type: 'Movie', ProductionYear: 2024,
  CommunityRating: 8.25, RunTimeTicks: 72000000000, Overview: '电影简介',
  Genres: ['剧情'], ImageTags: {Primary: 'tag101'},
  DateCreated: '2026-12-25T10:00:00Z',
  People: [{Name: '导演甲', Type: 'Director'}, {Name: '演员乙', Type: 'Actor'}],
};
const series = {
  Id: '202', Name: '测试剧集', Type: 'Series', ProductionYear: 2025,
  RecursiveItemCount: 14, ChildCount: 2, ImageTags: {Primary: 'tag202'},
  DateCreated: '2026-12-24T10:00:00Z',
};

// All fixtures are mocks; no real server, account, or key is ever used.
function mockHost({
  unrestricted = true,
  acceptedTokens = ['token-1'],
  authStatus = 200,
  networkDown = false,
  items = null,
  playback = null,
  emptyDetail = false,
  idsResponse = null,
  singleResponse = null,
  listHandler = null,
  networkError = 'socket hang up',
  storageAsObject = false,
} = {}) {
  const store = new Map();
  const calls = [];
  const favorites = new Set();
  return {
    calls,
    favorites,
    runtime: {platform: 'test', apiVersion: '0.1', unrestricted, userAgent: 'test'},
    error: (code, message) => Object.assign(new Error(message), {code}),
    storage: {
      // storageAsObject simulates a host whose storage.get returns the
      // already-parsed object instead of the stored JSON string.
      get: async (key) => {
        const value = store.get(key) ?? null;
        if (!storageAsObject || typeof value !== 'string') return value;
        try { return JSON.parse(value); } catch { return value; }
      },
      set: async (key, value) => { store.set(key, value); },
      remove: async (key) => { store.delete(key); },
    },
    request: async ({url, method = 'GET', headers = {}, body, maxBytes}) => {
      calls.push({url, method, headers, body, maxBytes});
      if (networkDown) throw new Error(networkError);
      const json = (data, status = 200) => ({
        status, headers: {}, body: JSON.stringify(data),
      });
      const path = url.split('?')[0];
      if (url.includes('/Users/AuthenticateByName')) {
        if (authStatus !== 200) return json({}, authStatus);
        const payload = JSON.parse(body);
        assert.equal(payload.Username, 'zhang');
        assert.equal(payload.Pw, 'secret');
        return json({AccessToken: 'token-1', User: {Id: 'user-1', Name: 'Zhang'}});
      }
      assert.ok(acceptedTokens.includes(headers['X-Emby-Token']),
        `unexpected token for ${url}`);
      if (/\/emby\/Users$/.test(path)) {
        return json([
          {Id: 'disabled-1', Name: '停用', Policy: {IsDisabled: true}},
          {Id: 'user-1', Name: 'Zhang'},
        ]);
      }
      if (/\/emby\/Users\/user-1$/.test(path)) {
        return json({Id: 'user-1', Name: 'Zhang'});
      }
      if (url.includes('/Views')) {
        return json({Items: [
          {Id: 'lib-movies', Name: '电影', CollectionType: 'movies'},
          {Id: 'lib-tv', Name: '剧集', CollectionType: 'tvshows'},
          {Id: 'lib-music', Name: '音乐', CollectionType: 'music'},
          {Id: 'lib-home', Name: '家庭视频', CollectionType: 'homevideos'},
        ]});
      }
      if (url.includes('/Shows/202/Episodes')) {
        return json({TotalRecordCount: 2, Items: [
          {Id: 'ep1', Name: '第一集', ParentIndexNumber: 1, IndexNumber: 1,
            RunTimeTicks: 27000000000, ImageTags: {Primary: 'tagep1'}},
          {Id: 'ep2', Name: '第二集', ParentIndexNumber: 1, IndexNumber: 2},
        ]});
      }
      if (url.includes('/PlaybackInfo')) {
        return json(playback || {MediaSources: [{
          Id: 'ms1', Container: 'mkv', SupportsDirectPlay: true,
          SupportsDirectStream: true,
          TranscodingUrl: '/videos/101/master.m3u8?MediaSourceId=ms1',
          MediaStreams: [
            {Type: 'Video', Index: 0},
            {Type: 'Subtitle', Index: 2, Language: 'chi', DisplayTitle: '中文',
              IsExternal: true, DeliveryMethod: 'External', Codec: 'srt'},
            {Type: 'Subtitle', Index: 3, Language: 'eng', DisplayTitle: '内嵌英文',
              IsExternal: false, DeliveryMethod: 'Embed', Codec: 'srt'},
          ],
        }, {
          Id: 'ms2', Container: 'mkv', SupportsDirectPlay: true,
          MediaStreams: [
            {Type: 'Subtitle', Index: 2, Language: 'chi', DisplayTitle: '中文',
              IsExternal: true, DeliveryMethod: 'External', Codec: 'srt'},
          ],
        }]});
      }
      const favoriteMatch = path.match(/\/FavoriteItems\/([^/]+)$/);
      if (favoriteMatch) {
        if (method === 'POST') favorites.add(favoriteMatch[1]);
        if (method === 'DELETE') favorites.delete(favoriteMatch[1]);
        return json({});
      }
      if (url.includes('/Items?') && url.includes('Ids=')) {
        const ids = new URL(url).searchParams.get('Ids');
        if (emptyDetail && ids === '101') {
          return {status: 200, headers: {}, body: ''};
        }
        if (idsResponse) return json(idsResponse(ids, url));
        const found = ids === '101'
          ? {...movie, UserData: {IsFavorite: favorites.has('101')}}
          : ids === '202' ? series : null;
        return json({Items: found ? [found] : [], TotalRecordCount: found ? 1 : 0});
      }
      const singleMatch = path.match(/\/emby\/Users\/user-1\/Items\/([^/]+)$/);
      if (singleMatch) {
        const id = decodeURIComponent(singleMatch[1]);
        if (emptyDetail && id === '101') {
          return {status: 200, headers: {}, body: ''};
        }
        if (singleResponse) return json(singleResponse(id, url));
        if (id === '101') {
          return json({...movie, UserData: {IsFavorite: favorites.has('101')}});
        }
        if (id === '202') return json(series);
        return json({}, 404);
      }
      if (url.includes('/Items?')) {
        if (listHandler) return json(listHandler(new URL(url)));
        // Server ignores Filters=IsFavorite but returns UserData when
        // asked: library() must client-filter or favorites flood.
        const list = (items || [movie, series]).map((item) => ({
          ...item, UserData: {IsFavorite: favorites.has(String(item.Id))},
        }));
        return json({Items: list, TotalRecordCount: list.length});
      }
      throw new Error('unexpected url ' + url);
    },
  };
}

test('emby plugin manifest and methods validate', () => {
  validateManifest(manifest, {unrestricted: true});
  assert.equal(manifest.version, '0.1.18');
  assert.deepEqual(manifest.permissions.network.origins, ['https://c2.zdz.plus']);
  assert.match(manifest.description, /信任模式/);
  assert.match(manifest.description, /仅登录时回退/);
  assert.match(manifest.description, /会话绑定的服务器/);
  assert.match(manifest.description, /未登录不会自动连接默认服务器/);
  assert.match(manifest.description, /发现页默认显示最近上映的电影/);
  assert.match(manifest.description, /分类按媒体库划分/);
  assert.match(manifest.description, /API 密钥/);
  const plugin = createPlugin(mockHost());
  validateMethods(plugin, manifest);
});

test('emby login, browse, detail, chapters, resolve, favorites', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  const settings = {server: '192.168.1.10:8096'};

  const login = await plugin.login({
    settings, values: {username: 'zhang', password: 'secret'},
  });
  assert.equal(login.loggedIn, true);
  assert.equal(login.server, 'http://192.168.1.10:8096');
  assert.match(login.message, /192\.168\.1\.10:8096/);
  assert.ok(host.calls[0].url.startsWith(
    'http://192.168.1.10:8096/emby/Users/AuthenticateByName'));
  // Per-install random DeviceId, Version matches the manifest.
  assert.match(host.calls[0].headers['X-Emby-Authorization'],
    /DeviceId="orbis-[^"]+", Version="0\.1\.18"/);
  assert.doesNotMatch(host.calls[0].headers['X-Emby-Authorization'],
    /orbis-emby-plugin/);

  const profile = await plugin.profile({settings});
  assert.equal(profile.loggedIn, true);
  assert.equal(profile.nickname, 'Zhang');
  assert.equal(profile.username, 'Zhang');
  assert.equal(profile.server, 'http://192.168.1.10:8096');
  assert.match(profile.message, /已登录 http:\/\/192\.168\.1\.10:8096（用户 Zhang）/);
  const account = await plugin.accountProfile({settings});
  validateResult('accountProfile', account, manifest);
  assert.equal(account.signedIn, true);
  assert.equal(account.displayName, 'Zhang');

  const latest = await plugin.latest({page: 1, settings});
  validateResult('latest', latest, manifest, {page: 1}, {unrestricted: true});
  assert.equal(latest.items.length, 2);
  assert.match(latest.items[0].cover.url, /\/Items\/101\/Images\/Primary/);
  assert.equal(latest.items[1].chapterCount, 12); // 14 recursive - 2 seasons
  assert.equal(latest.nextPage, null);
  const listCall = host.calls.find((call) => call.url.includes('/Items?'));
  assert.doesNotMatch(decodeURIComponent(listCall.url), /Overview/);

  const filters = await plugin.filters({settings});
  validateResult('filters', filters, manifest, {}, {unrestricted: true});
  assert.deepEqual(Object.keys(filters), ['items']);
  assert.deepEqual(Object.keys(filters.items), ['library', 'type', 'sort']);
  assert.equal(filters.items.library.title, '分类');
  assert.equal(filters.items.library.default, '');
  assert.deepEqual(filters.items.library.options,
    {'': '全部', 'lib-movies': '电影', 'lib-tv': '剧集'});
  assert.equal(filters.items.type.title, '类型');
  assert.equal(filters.items.type.default, 'Movie');
  assert.deepEqual(filters.items.type.options,
    {'': '全部', Movie: '电影', Series: '剧集'});
  assert.equal(filters.items.sort.title, '排序');
  assert.equal(filters.items.sort.default, 'premiere');
  assert.deepEqual(filters.items.sort.options, {
    premiere: '最近上映', added: '最近入库',
    rating: '评分最高', year: '年份最新',
  });

  const detail = await plugin.detail({itemId: '101', settings});
  validateResult('detail', detail, manifest, {itemId: '101'}, {unrestricted: true});
  // People is never fetched (no count limit upstream; cast-heavy
  // series would blow the host response cap), so authors stays [].
  assert.deepEqual(detail.authors, []);
  const detailCall = host.calls.find((call) => call.url.includes('Ids=101'));
  assert.ok(detailCall, 'detail fetches single item via Ids query');
  const detailFields = new URL(detailCall.url).searchParams.get('Fields');
  assert.match(detailFields, /Overview/);
  assert.doesNotMatch(detailFields, /People|MediaStreams|Chapters/);
  assert.equal(detailCall.maxBytes, 8 * 1024 * 1024);
  // Ids hit with matching Id: no single-item fallback request.
  assert.equal(host.calls.filter((call) =>
    /\/Users\/user-1\/Items\/101(\?|$)/.test(call.url)).length, 0);

  const chapters = await plugin.chapters({itemId: '202', page: 1, settings});
  validateResult('chapters', chapters, manifest,
    {itemId: '202', page: 1}, {unrestricted: true});
  assert.equal(chapters.items[0].title, 'S01E01 第一集');
  assert.equal(chapters.items[0].group, '第1季');
  const episodeCall = host.calls.find((call) => call.url.includes('/Episodes'));
  assert.match(episodeCall.url, /StartIndex=0/);
  assert.match(episodeCall.url, /Limit=200/);
  assert.match(decodeURIComponent(episodeCall.url), /Overview/); // chapter synopsis

  const before = Date.now();
  const resolved = await plugin.resolve(
    {itemId: '202', chapterId: 'ep1', settings});
  validateResult('resolve', resolved, manifest,
    {itemId: '202', chapterId: 'ep1'}, {unrestricted: true});
  assert.match(resolved.sources[0].url, /\/Videos\/ep1\/stream\.mkv\?.*Static=true/);
  assert.equal(resolved.sources[0].mimeType, 'video/x-matroska');
  const hls = resolved.sources.find((source) => source.id.startsWith('hls-'));
  assert.match(hls.url, /master\.m3u8.*api_key=token-1/);
  for (const source of resolved.sources) {
    assert.ok(Number.isSafeInteger(source.expiresAt));
    assert.ok(source.expiresAt > before);
    assert.ok(source.expiresAt <= before + 6 * 60 * 60 * 1000 + 5000);
  }
  // Embedded subtitle skipped, duplicate external subtitle deduped.
  assert.equal(resolved.subtitles.length, 1);
  assert.match(resolved.subtitles[0].url, /Subtitles\/2\/Stream\.vtt/);
  const playbackCall = host.calls.find((call) => call.url.includes('/PlaybackInfo'));
  const playbackBody = JSON.parse(playbackCall.body);
  assert.equal(playbackBody.MaxStreamingBitrate, 40000000);
  assert.doesNotMatch(
    playbackBody.DeviceProfile.DirectPlayProfiles[0].Container, /avi|wmv|flv/);
  assert.doesNotMatch(
    playbackBody.DeviceProfile.DirectPlayProfiles[0].AudioCodec, /dts|flac/);

  const added = await plugin.addToLibrary({itemId: '101', settings});
  assert.equal(added.ok, true);
  assert.ok(host.favorites.has('101'));
  const removed = await plugin.removeFromLibrary({itemId: '101', settings});
  assert.equal(removed.ok, true);
  assert.ok(!host.favorites.has('101'));
  const favoriteCalls = host.calls.filter((call) => call.url.includes('/FavoriteItems/'));
  assert.deepEqual(favoriteCalls.map((call) => call.method), ['POST', 'DELETE']);

  const library = await plugin.library({page: 1, settings});
  // Favorite was removed above and the mock server ignores the
  // IsFavorite filter: client-side filtering must keep library empty.
  assert.equal(library.items.length, 0);
  const libraryCall = host.calls.filter((call) => call.url.includes('/Items?')).at(-1);
  assert.match(decodeURIComponent(libraryCall.url),
    /IncludeItemTypes=Movie,Series,Episode/);
});

test('loginUi and settings show the effective server address', async () => {
  const plugin = createPlugin(mockHost());

  const filled = await plugin.loginUi({settings: {server: 'https://emby.example.org:8920'}});
  assert.match(filled.tips, /将连接 https:\/\/emby\.example\.org:8920/);
  assert.match(filled.tips, /信任模式/);
  assert.match(filled.tips, /API 密钥会出现在媒体 URL/);
  assert.doesNotMatch(filled.tips, /将连接 https:\/\/c2\.zdz\.plus/);
  assert.deepEqual(filled.fields.map((f) => f.key),
    ['username', 'password', 'apiKey', 'userId']);

  const empty = await plugin.loginUi({settings: {server: ''}});
  assert.match(empty.tips, /将连接 https:\/\/c2\.zdz\.plus/);

  const noSettings = await plugin.loginUi();
  assert.match(noSettings.tips, /未填时为默认 https:\/\/c2\.zdz\.plus/);

  const lan = await plugin.loginUi({settings: {server: 'http://192.168.1.10:8096'}});
  assert.match(lan.tips, /明文传输/);

  // Settings: server address only, short description, no key fields.
  const unfilled = await plugin.settings({settings: {server: ''}});
  assert.deepEqual(unfilled.items.map((f) => f.key), ['server']);
  assert.match(unfilled.items[0].description,
    /留空登录默认 https:\/\/c2\.zdz\.plus/);
  assert.equal('defaultValue' in unfilled.items[0], false);

  const settings = await plugin.settings({settings: {server: 'https://emby.example.org'}});
  assert.deepEqual(settings.items.map((f) => f.key), ['server']);
  assert.match(settings.items[0].description,
    /当前：https:\/\/emby\.example\.org/);
  assert.match(settings.items[0].description, /信任模式/);
});

test('api-key login from the login page persists and binds to its server', async () => {
  const host = mockHost({acceptedTokens: ['mock-api-key']});
  const plugin = createPlugin(host);
  const login = await plugin.login({
    settings: {server: 'https://a.example.org'},
    values: {apiKey: 'mock-api-key'},
  });
  assert.equal(login.loggedIn, true);
  // No apiKey in settings anymore: stored key drives browsing, even
  // with the server setting empty (bound server is reused).
  const latest = await plugin.latest({page: 1, settings: {server: ''}});
  assert.ok(latest.items.length > 0);
  // Changing the server must not send the bound key to the new address.
  await assert.rejects(
    plugin.latest({page: 1, settings: {server: 'https://b.example.org'}}),
    (error) => error.code === 'AUTH_REQUIRED' && /绑定/.test(error.message));
  await plugin.logout({settings: {server: 'https://a.example.org'}});
  await assert.rejects(
    plugin.latest({page: 1, settings: {server: 'https://a.example.org'}}),
    (error) => error.code === 'AUTH_REQUIRED');
});

test('non-declared servers require trust mode with an actionable error', async () => {
  const host = mockHost({unrestricted: false});
  const plugin = createPlugin(host);
  for (const server of [
    'https://emby.example.org',
    'http://192.168.1.10:8096',
    'https://[::1]:8920',
    'http://2130706433:8096',
    'http://100.64.1.5:8096',
    'http://nas.local:8096',
  ]) {
    await assert.rejects(
      plugin.login({settings: {server}, values: {username: 'zhang', password: 'secret'}}),
      (error) => error.code === 'ACCESS_DENIED' && /信任模式/.test(error.message),
      server);
  }
  assert.equal(host.calls.length, 0); // credentials never sent
});

test('malformed server addresses are rejected', async () => {
  const plugin = createPlugin(mockHost());
  for (const server of [
    'https://user:pass@emby.example.org',
    'https://emby.example.org/?token=1',
    'https://emby.example.org/#frag',
    'ftp://emby.example.org',
  ]) {
    await assert.rejects(
      plugin.login({settings: {server}, values: {username: 'zhang', password: 'secret'}}),
      (error) => error.code === 'BAD_INPUT', server);
  }
});

test('changing the server invalidates the account session', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  const settingsA = {server: 'https://a.example.org'};
  const settingsB = {server: 'https://b.example.org'};
  await plugin.login({settings: settingsA, values: {username: 'zhang', password: 'secret'}});
  const callsAfterLogin = host.calls.length;

  await assert.rejects(
    plugin.latest({page: 1, settings: settingsB}),
    (error) => error.code === 'AUTH_REQUIRED'
      && /旧登录会话已失效/.test(error.message)
      && /a\.example\.org/.test(error.message)
      && /b\.example\.org/.test(error.message));
  // The old token was never sent to the new server.
  assert.equal(host.calls.length, callsAfterLogin);
  assert.ok(host.calls.every((call) => !call.url.includes('b.example.org')));

  const profileB = await plugin.profile({settings: settingsB});
  assert.equal(profileB.loggedIn, false);
  // Session was cleared, not parked: switching back still needs a login.
  const profileA = await plugin.profile({settings: settingsA});
  assert.equal(profileA.loggedIn, false);
});

test('api key is bound to its server and the first user is cached', async () => {
  const host = mockHost({acceptedTokens: ['mock-api-key']});
  const plugin = createPlugin(host);
  const settingsA = {server: 'https://a.example.org', apiKey: 'mock-api-key'};
  const settingsB = {server: 'https://b.example.org', apiKey: 'mock-api-key'};

  await plugin.latest({page: 1, settings: settingsA});
  await plugin.latest({page: 1, settings: settingsA});
  const userListCalls = host.calls.filter(
    (call) => /\/emby\/Users$/.test(call.url.split('?')[0]));
  assert.equal(userListCalls.length, 1); // cached, bound to server A

  const callsBefore = host.calls.length;
  await assert.rejects(
    plugin.latest({page: 1, settings: settingsB}),
    (error) => error.code === 'AUTH_REQUIRED'
      && /API 密钥绑定的是 https:\/\/a\.example\.org/.test(error.message)
      && /退出登录清除绑定/.test(error.message));
  assert.equal(host.calls.length, callsBefore); // key never sent to B

  const logout = await plugin.logout({settings: settingsB});
  assert.equal(logout.loggedIn, false);
  assert.match(logout.message, /已被屏蔽/);
  // The legacy settings key must not resurrect the session after
  // logout, on either server.
  await assert.rejects(
    plugin.latest({page: 1, settings: settingsB}),
    (error) => error.code === 'AUTH_REQUIRED');
  assert.equal((await plugin.profile({settings: settingsA})).loggedIn, false);
  // Explicitly re-entering the key on the login page lifts the
  // tombstone and binds it to B.
  const relogin = await plugin.login(
    {settings: settingsB, values: {apiKey: 'mock-api-key'}});
  assert.equal(relogin.loggedIn, true);
  const latestB = await plugin.latest({page: 1, settings: settingsB});
  assert.equal(latestB.items.length, 2);
});

test('login 401, network failure, and profile/filters distinguish states', async () => {
  const badPassword = createPlugin(mockHost({authStatus: 401}));
  await assert.rejects(
    badPassword.login({
      settings: {server: 'https://a.example.org'},
      values: {username: 'zhang', password: 'wrong'},
    }),
    (error) => error.code === 'AUTH_REQUIRED'
      && /用户名或密码不对/.test(error.message)
      && /a\.example\.org/.test(error.message));

  const downHost = mockHost({networkDown: true});
  const down = createPlugin(downHost);
  const settings = {server: 'https://a.example.org', apiKey: 'mock-api-key'};
  downHost.calls.length = 0;
  await assert.rejects(
    down.profile({settings: {...settings, userId: 'user-1'}}),
    (error) => error.code === 'NETWORK_ERROR'
      && /无法连接 Emby 服务器 https:\/\/a\.example\.org/.test(error.message));
  await assert.rejects(
    down.filters({settings: {...settings, userId: 'user-1'}}),
    (error) => error.code === 'NETWORK_ERROR');

  // Not logged in: profile says so, filters return the full static
  // groups (分类 = 全部 only) so the category panel still renders.
  const fresh = createPlugin(mockHost());
  const freshProfile = await fresh.profile(
    {settings: {server: 'https://a.example.org'}});
  assert.equal(freshProfile.loggedIn, false);
  assert.equal(freshProfile.server, 'https://a.example.org');
  assert.match(freshProfile.message, /未登录 https:\/\/a\.example\.org/);
  const filters = await fresh.filters({settings: {server: 'https://a.example.org'}});
  validateResult('filters', filters, manifest, {}, {unrestricted: true});
  assert.deepEqual(Object.keys(filters.items), ['library', 'type', 'sort']);
  assert.deepEqual(filters.items.library.options, {'': '全部'});
  assert.equal(filters.items.library.default, '');
  assert.equal(filters.items.type.default, 'Movie');
  assert.equal(filters.items.sort.default, 'premiere');
});

test('item mapping filters bad rows and falls back for covers', async () => {
  const items = [
    {Name: '没有 ID', Type: 'Movie'},
    {...movie, Id: '301', CommunityRating: 'not-a-number',
      ImageTags: {Thumb: 'thumb301'}},
    {...movie, Id: '302', CommunityRating: 0,
      ImageTags: {}, BackdropImageTags: ['backdrop302']},
  ];
  const host = mockHost({items});
  const plugin = createPlugin(host);
  const settings = {server: 'https://a.example.org'};
  await plugin.login({settings, values: {username: 'zhang', password: 'secret'}});
  const latest = await plugin.latest({page: 1, settings});
  assert.deepEqual(latest.items.map((item) => item.id), ['301', '302']);
  assert.doesNotMatch(latest.items[0].subtitle || '', /NaN/);
  assert.match(latest.items[0].cover.url, /\/Images\/Thumb/);
  assert.match(latest.items[1].cover.url, /\/Images\/Backdrop/);
  // UI fields: numeric rating omitted at 0, tags/tagIds/metadata aligned.
  assert.equal(latest.items[1].rating, undefined);
  for (const item of latest.items) {
    if (item.tags) {
      assert.deepEqual(Object.keys(item.tagIds).sort(), [...item.tags].sort());
      assert.deepEqual(item.metadata.genres, item.tags);
    }
  }

  await assert.rejects(
    plugin.latest({page: 1, settings, filter: {type: 'Music'}}),
    (error) => error.code === 'BAD_INPUT');
  const typed = await plugin.latest({page: 1, settings, filter: {type: 'movie'}});
  assert.ok(typed.items.length > 0);
});

test('discover defaults to recent-premiere movies; filters and search honor choices', async () => {
  const settings = {server: 'https://a.example.org'};
  // Fresh plugin per case so the page cache cannot mask the request.
  async function capture(run) {
    const host = mockHost();
    const plugin = createPlugin(host);
    await plugin.login(
      {settings, values: {username: 'zhang', password: 'secret'}});
    host.calls.length = 0;
    await run(plugin);
    const call = host.calls.find((row) => row.url.includes('/Items?'));
    assert.ok(call, 'expected an Items request');
    return new URL(call.url).searchParams;
  }

  // No filter / empty filter: 最近上映的电影.
  for (const input of [{page: 1, settings}, {page: 1, settings, filter: {}}]) {
    const params = await capture((plugin) => plugin.latest(input));
    assert.equal(params.get('IncludeItemTypes'), 'Movie');
    assert.equal(params.get('SortBy'), 'PremiereDate');
    assert.equal(params.get('SortOrder'), 'Descending');
    assert.equal(params.get('ParentId'), null);
  }

  // Explicit choices (host FilterValues array form): type '' = 全部.
  const all = await capture((plugin) => plugin.latest({
    page: 1, settings,
    filter: {library: ['lib-tv'], type: [''], sort: ['added']},
  }));
  assert.equal(all.get('ParentId'), 'lib-tv');
  assert.equal(all.get('IncludeItemTypes'), 'Movie,Series');
  assert.equal(all.get('SortBy'), 'DateCreated');
  assert.equal(all.get('SortOrder'), 'Descending');

  const seriesRated = await capture((plugin) => plugin.latest({
    page: 1, settings, filter: {type: 'Series', sort: 'rating'},
  }));
  assert.equal(seriesRated.get('IncludeItemTypes'), 'Series');
  assert.equal(seriesRated.get('SortBy'), 'CommunityRating');
  assert.equal(seriesRated.get('SortOrder'), 'Descending');

  const byYear = await capture((plugin) => plugin.latest({
    page: 1, settings, filter: {sort: 'year'},
  }));
  assert.equal(byYear.get('IncludeItemTypes'), 'Movie'); // type default kept
  assert.equal(byYear.get('SortBy'), 'ProductionYear');

  // Search is not restricted to the discover movie default.
  const search = await capture((plugin) => plugin.search(
    {page: 1, settings, query: '测试'}));
  assert.equal(search.get('IncludeItemTypes'), 'Movie,Series');
  assert.equal(search.get('SortBy'), 'SortName');
  assert.equal(search.get('SortOrder'), 'Ascending');
  assert.equal(search.get('SearchTerm'), '测试');

  const searchTyped = await capture((plugin) => plugin.search(
    {page: 1, settings, query: '测试', filter: {type: ['Series']}}));
  assert.equal(searchTyped.get('IncludeItemTypes'), 'Series');

  // Unknown sort values fall back to the default ordering instead of
  // failing the page (stale host filter state).
  const host = mockHost();
  const plugin = createPlugin(host);
  await plugin.login(
    {settings, values: {username: 'zhang', password: 'secret'}});
  const bogusSort = await plugin.latest(
    {page: 1, settings, filter: {sort: 'bogus'}});
  assert.ok(bogusSort.items.length > 0);
  const bogusCall = host.calls.filter((call) => call.url.includes('/Items?')).at(-1);
  assert.equal(new URL(bogusCall.url).searchParams.get('SortBy'), 'PremiereDate');
});

test('empty detail body and cross-origin transcoding URL handling', async () => {
  const emptyHost = mockHost({emptyDetail: true});
  const emptyPlugin = createPlugin(emptyHost);
  const settings = {server: 'https://a.example.org'};
  await emptyPlugin.login({settings, values: {username: 'zhang', password: 'secret'}});
  await assert.rejects(
    emptyPlugin.detail({itemId: '101', settings}),
    (error) => error.code === 'NOT_FOUND' && /空内容/.test(error.message));

  const playback = {MediaSources: [
    {
      Id: 'avi1', Container: 'avi', SupportsDirectPlay: false,
      SupportsDirectStream: true,
      TranscodingUrl: 'https://cdn.example.net/master.m3u8?api_key=leaked',
      MediaStreams: [],
    },
  ]};
  const host = mockHost({playback});
  const plugin = createPlugin(host);
  await plugin.login({settings, values: {username: 'zhang', password: 'secret'}});
  const resolved = await plugin.resolve({itemId: '101', chapterId: '101', settings});
  validateResult('resolve', resolved, manifest,
    {itemId: '101', chapterId: '101'}, {unrestricted: true});
  // HLS ranks before the avi direct-stream; Static is not used for
  // DirectStream-only sources.
  assert.equal(resolved.sources[0].id, 'hls-avi1');
  assert.doesNotMatch(resolved.sources[0].url, /api_key/);
  const direct = resolved.sources.find((source) => source.id === 'direct-avi1');
  assert.doesNotMatch(direct.url, /Static=true/);
  assert.match(direct.url, /stream\.avi/);
});

test('detail validates Id and falls back when server ignores Ids', async () => {
  const settings = {server: 'https://a.example.org'};
  const other = {Id: '999', Name: '库里第一条', Type: 'Movie'};

  // Server ignores Ids/Limit without ParentId and returns another
  // item: detail must fall back to the single-item endpoint and
  // return the requested id, never the wrong item.
  const host = mockHost({
    idsResponse: () => ({Items: [other], TotalRecordCount: 500}),
  });
  const plugin = createPlugin(host);
  await plugin.login({settings, values: {username: 'zhang', password: 'secret'}});
  const detail = await plugin.detail({itemId: '101', settings});
  validateResult('detail', detail, manifest, {itemId: '101'}, {unrestricted: true});
  assert.equal(detail.id, '101');
  assert.equal(detail.title, '测试电影');
  const singleCall = host.calls.find((call) =>
    /\/Users\/user-1\/Items\/101(\?|$)/.test(call.url));
  assert.ok(singleCall, 'falls back to single-item endpoint');
  assert.match(new URL(singleCall.url).searchParams.get('Fields'), /Overview/);
  assert.equal(
    new URL(singleCall.url).searchParams.get('EnableImages'), 'false');
  assert.equal(singleCall.maxBytes, 8 * 1024 * 1024);

  // Ids ignored but the wanted row is present later in the returned
  // list: pick it directly, no fallback request.
  const listHost = mockHost({
    idsResponse: () => ({Items: [other, movie], TotalRecordCount: 500}),
  });
  const listPlugin = createPlugin(listHost);
  await listPlugin.login(
    {settings, values: {username: 'zhang', password: 'secret'}});
  const listDetail = await listPlugin.detail({itemId: '101', settings});
  assert.equal(listDetail.id, '101');
  assert.equal(listHost.calls.filter((call) =>
    /\/Users\/user-1\/Items\/101(\?|$)/.test(call.url)).length, 0);

  // Both endpoints return a different item: locatable error naming
  // the ids seen, no faked detail.
  const wrongHost = mockHost({
    idsResponse: () => ({Items: [other], TotalRecordCount: 500}),
    singleResponse: () => ({Id: '888', Name: '还是别的', Type: 'Series'}),
  });
  const wrongPlugin = createPlugin(wrongHost);
  await wrongPlugin.login(
    {settings, values: {username: 'zhang', password: 'secret'}});
  await assert.rejects(
    wrongPlugin.detail({itemId: '101', settings}),
    (error) => error.code === 'PARSE_ERROR'
      && /请求 ID 101/.test(error.message)
      && /Ids 查询返回 999/.test(error.message)
      && /单条目接口返回 888/.test(error.message));

  // Chapters go through the same guard: a Series fetched via fallback
  // still yields episodes, not a lone 正片 from a wrong Movie row.
  const chapterHost = mockHost({
    idsResponse: () => ({Items: [other], TotalRecordCount: 500}),
  });
  const chapterPlugin = createPlugin(chapterHost);
  await chapterPlugin.login(
    {settings, values: {username: 'zhang', password: 'secret'}});
  const chapters = await chapterPlugin.chapters(
    {itemId: '202', page: 1, settings});
  assert.equal(chapters.items[0].title, 'S01E01 第一集');
});

test('device id persists across plugin instances', async () => {
  const host = mockHost();
  const settings = {server: 'https://a.example.org'};
  const first = createPlugin(host);
  await first.login({settings, values: {username: 'zhang', password: 'secret'}});
  const second = createPlugin(host);
  await second.latest({page: 1, settings});
  const deviceIds = host.calls.map((call) => call.headers['X-Emby-Authorization']
    .match(/DeviceId="([^"]+)"/)[1]);
  assert.ok(deviceIds.length >= 2);
  assert.ok(deviceIds.every((id) => id === deviceIds[0]));
});

const manyItems = (count) => Array.from({length: count}, (_, i) => ({
  Id: String(i + 1), Name: `条目${i + 1}`, Type: 'Movie',
  ImageTags: {Primary: `tag${i + 1}`},
}));
const idsOf = (result) => result.items.map((item) => Number(item.id));
const range = (from, to) => Array.from(
  {length: to - from + 1}, (_, i) => from + i);

test('non-login calls without settings.server never connect to the default', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  const unconfigured = (error) => error.code === 'BAD_INPUT'
    && /未配置 Emby 服务器地址且没有已登录会话/.test(error.message)
    && /先在插件里点登录/.test(error.message);

  await assert.rejects(plugin.latest({page: 1}), unconfigured);
  await assert.rejects(plugin.search({page: 1, query: 'x'}), unconfigured);
  await assert.rejects(plugin.detail({itemId: '101'}), unconfigured);
  // filters() is static when logged out: full groups, no connection.
  const unconfiguredFilters = await plugin.filters({});
  validateResult('filters', unconfiguredFilters, manifest, {},
    {unrestricted: true});
  assert.deepEqual(Object.keys(unconfiguredFilters.items),
    ['library', 'type', 'sort']);
  assert.deepEqual(unconfiguredFilters.items.library.options, {'': '全部'});
  // An API key with no configured server is not sent to / bound to default.
  await assert.rejects(
    plugin.latest({page: 1, settings: {server: '', apiKey: 'mock-api-key'}}),
    unconfigured);
  assert.equal(host.calls.length, 0);

  // Profile reports unconfigured instead of throwing or connecting.
  const profile = await plugin.profile({});
  assert.equal(profile.loggedIn, false);
  assert.match(profile.message, /未配置 Emby 服务器地址/);
  assert.equal('server' in profile, false);
  assert.equal(host.calls.length, 0);

  // Login is the one default fallback, and says so in the result.
  const login = await plugin.login({
    settings: {server: ''}, values: {username: 'zhang', password: 'secret'},
  });
  assert.equal(login.server, 'https://c2.zdz.plus');
  assert.match(login.message, /已登录 https:\/\/c2\.zdz\.plus/);
  assert.ok(host.calls[0].url.startsWith(
    'https://c2.zdz.plus/emby/Users/AuthenticateByName'));

  // Device regression: after logging in via the default address, an
  // empty settings.server (or no settings at all) reuses the session's
  // bound server instead of erroring as unconfigured.
  const latestEmpty = await plugin.latest({page: 1, settings: {server: ''}});
  assert.equal(latestEmpty.items.length, 2);
  const latestNoSettings = await plugin.latest({page: 1});
  assert.equal(latestNoSettings.items.length, 2);
  const boundProfile = await plugin.profile({settings: {server: ''}});
  assert.equal(boundProfile.loggedIn, true);
  assert.equal(boundProfile.server, 'https://c2.zdz.plus');

  // Filling a different address still invalidates the old session
  // instead of sending its token to the new server.
  await assert.rejects(
    plugin.latest({page: 1, settings: {server: 'https://other.example.org'}}),
    (error) => error.code === 'AUTH_REQUIRED' && /旧登录会话已失效/.test(error.message));
});

test('local pagination caches a full set returned on page 1', async () => {
  const all = manyItems(60);
  const host = mockHost({
    // Server ignores StartIndex/Limit and returns everything.
    listHandler: () => ({Items: all, TotalRecordCount: all.length}),
  });
  const plugin = createPlugin(host);
  const settings = {server: 'https://a.example.org'};
  await plugin.login({settings, values: {username: 'zhang', password: 'secret'}});

  const page1 = await plugin.latest({page: 1, settings});
  validateResult('latest', page1, manifest, {page: 1}, {unrestricted: true});
  assert.deepEqual(idsOf(page1), range(1, 24));
  assert.equal(page1.nextPage, 2);
  assert.equal(page1.total, 60);
  assert.equal('warning' in page1, false);

  const page2 = await plugin.latest({page: 2, settings});
  assert.deepEqual(idsOf(page2), range(25, 48));
  const page3 = await plugin.latest({page: 3, settings});
  assert.deepEqual(idsOf(page3), range(49, 60));
  assert.equal(page3.nextPage, null);
  // Pages 2-3 came from the cache: only one list request in total.
  assert.equal(
    host.calls.filter((call) => call.url.includes('/Items?')).length, 1);
});

test('partially effective paging (Limit capped) skips and repeats nothing', async () => {
  const all = manyItems(60);
  const host = mockHost({
    // StartIndex honored, Limit capped at 10.
    listHandler: (url) => {
      const start = Number(url.searchParams.get('StartIndex'));
      const limit = Math.min(Number(url.searchParams.get('Limit')), 10);
      return {
        Items: all.slice(start, start + limit),
        TotalRecordCount: all.length,
      };
    },
  });
  const plugin = createPlugin(host);
  const settings = {server: 'https://a.example.org'};
  await plugin.login({settings, values: {username: 'zhang', password: 'secret'}});

  const page1 = await plugin.latest({page: 1, settings});
  assert.deepEqual(idsOf(page1), range(1, 24));
  assert.equal(page1.nextPage, 2);
  assert.equal(page1.total, 60);
  const page2 = await plugin.latest({page: 2, settings});
  assert.deepEqual(idsOf(page2), range(25, 48));
  const page3 = await plugin.latest({page: 3, settings});
  assert.deepEqual(idsOf(page3), range(49, 60));
  assert.equal(page3.nextPage, null);
  const seen = [...idsOf(page1), ...idsOf(page2), ...idsOf(page3)];
  assert.deepEqual(seen, range(1, 60)); // no skip, no repeat
});

test('truncated full set warns visibly and tries to extend the cache', async () => {
  const all = manyItems(60);
  const settings = {server: 'https://a.example.org'};

  // Server always returns the first 30 of 60, ignoring paging entirely.
  const stuckHost = mockHost({
    listHandler: () => ({Items: all.slice(0, 30), TotalRecordCount: 60}),
  });
  const stuck = createPlugin(stuckHost);
  await stuck.login({settings, values: {username: 'zhang', password: 'secret'}});
  const stuckPage1 = await stuck.latest({page: 1, settings});
  assert.deepEqual(idsOf(stuckPage1), range(1, 24));
  assert.equal(stuckPage1.total, 60);
  assert.match(stuckPage1.warning, /共 60 条，一次只返回 30 条/);
  const stuckPage2 = await stuck.latest({page: 2, settings});
  assert.deepEqual(idsOf(stuckPage2), range(25, 30));
  assert.equal(stuckPage2.nextPage, null);
  assert.match(stuckPage2.warning, /共 60 条，但只取到 30 条/);
  assert.match(stuckPage2.message, /未能取全/);

  // Same truncation on page 1, but continuation requests do return the
  // rest: later pages are completed instead of warning about a gap.
  const host = mockHost({
    listHandler: (url) => {
      const start = Number(url.searchParams.get('StartIndex'));
      return start === 0
        ? {Items: all.slice(0, 30), TotalRecordCount: 60}
        : {Items: all.slice(start), TotalRecordCount: 60};
    },
  });
  const plugin = createPlugin(host);
  await plugin.login({settings, values: {username: 'zhang', password: 'secret'}});
  const page1 = await plugin.latest({page: 1, settings});
  assert.deepEqual(idsOf(page1), range(1, 24));
  assert.match(page1.warning, /一次只返回 30 条/);
  const page2 = await plugin.latest({page: 2, settings});
  assert.deepEqual(idsOf(page2), range(25, 48));
  assert.equal('warning' in page2, false);
  const page3 = await plugin.latest({page: 3, settings});
  assert.deepEqual(idsOf(page3), range(49, 60));
  assert.equal(page3.nextPage, null);
});

test('network errors distinguish unreachable, blocked, and certificate', async () => {
  const settings = {
    server: 'https://a.example.org', apiKey: 'mock-api-key', userId: 'user-1',
  };
  const cases = [
    ['connect ECONNREFUSED 1.2.3.4:443', /连不上/],
    ['getaddrinfo ENOTFOUND a.example.org', /连不上/],
    ['ERR_BLOCKED_BY_CLIENT', /连接被拦/],
    ['Mixed Content: blocked', /连接被拦/],
    ['unable to verify the first certificate', /证书问题/],
    ['ERR_CERT_AUTHORITY_INVALID', /证书问题/],
  ];
  const oversize = createPlugin(mockHost({
    networkDown: true, networkError: '来源响应超过大小限制',
  }));
  await assert.rejects(
    oversize.profile({settings}),
    (error) => error.code === 'HTTP_ERROR' && /数据过大/.test(error.message)
      && /不是连接问题/.test(error.message)
      && !/检查服务器地址与端口/.test(error.message));
  for (const [networkError, pattern] of cases) {
    const plugin = createPlugin(mockHost({networkDown: true, networkError}));
    await assert.rejects(
      plugin.profile({settings}),
      (error) => error.code === 'NETWORK_ERROR' && pattern.test(error.message)
        && /a\.example\.org/.test(error.message),
      networkError);
  }
});

test('sdk shape: truncation, tag dedupe/cap, authors array, no undefined', async () => {
  const items = [{
    Id: 777, Name: '长'.repeat(300), Type: 'Movie',
    Overview: '介'.repeat(900),
    Genres: ['剧情', '剧情', 'DRAMA', 'drama',
      ...Array.from({length: 20}, (_, i) => `类型${i}`)],
    ImageTags: {},
  }];
  const host = mockHost({items});
  const plugin = createPlugin(host);
  const settings = {server: 'https://a.example.org'};
  await plugin.login({settings, values: {username: 'zhang', password: 'secret'}});
  const latest = await plugin.latest({page: 1, settings});
  validateResult('latest', latest, manifest, {page: 1}, {unrestricted: true});
  const [item] = latest.items;
  assert.equal(item.id, '777'); // id is a string
  assert.ok(item.title.length <= 200);
  assert.ok(item.description.length <= 500);
  assert.deepEqual(item.authors, []);
  assert.equal(item.tags.length, 12);
  assert.equal(new Set(item.tags.map((tag) => tag.toLowerCase())).size, 12);
  assert.equal('cover' in item, false); // omitted, not explicit undefined
  assert.ok(Object.values(item).every((value) => value !== undefined));
  assert.ok(Object.values(latest).every((value) => value !== undefined));
});

test('logout is effective and profile carries the account identity', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  const settings = {server: 'https://a.example.org'};
  await plugin.login({settings, values: {username: 'zhang', password: 'secret'}});
  const before = await plugin.profile({settings});
  assert.equal(before.loggedIn, true);
  assert.equal(before.username, 'Zhang');
  assert.equal(before.server, 'https://a.example.org');

  const logout = await plugin.logout({settings});
  assert.equal(logout.ok, true);
  assert.equal(logout.loggedIn, false);
  assert.equal(logout.server, 'https://a.example.org');

  const callsAfterLogout = host.calls.length;
  const after = await plugin.profile({settings});
  assert.equal(after.loggedIn, false);
  assert.equal(after.server, 'https://a.example.org');
  assert.match(after.message, /未登录/);
  await assert.rejects(
    plugin.latest({page: 1, settings}),
    (error) => error.code === 'AUTH_REQUIRED');
  assert.equal(host.calls.length, callsAfterLogout); // token never reused
});

test('continuation requests are capped when the server ignores paging', async () => {
  const settings = {server: 'https://a.example.org'};
  const all = manyItems(60);
  const listCalls = (host) => host.calls
    .filter((call) => call.url.includes('/Items?')).length;

  // Limit capped at 1: filling a 24-item page would need 23 extra
  // requests; the budget clamps it and the short page warns.
  const cappedHost = mockHost({
    listHandler: (url) => {
      const start = Number(url.searchParams.get('StartIndex'));
      return {Items: all.slice(start, start + 1), TotalRecordCount: 60};
    },
  });
  const capped = createPlugin(cappedHost);
  await capped.login({settings, values: {username: 'zhang', password: 'secret'}});
  const cappedPage = await capped.latest({page: 1, settings});
  assert.equal(listCalls(cappedHost), 6); // 1 initial + 5 continuation max
  assert.equal(cappedPage.items.length, 6);
  assert.equal(cappedPage.total, 60);
  assert.match(cappedPage.warning, /共 60 条/);
  assert.equal(cappedPage.message, cappedPage.warning);

  // Overshoot + duplicates: server ignores StartIndex/Limit and always
  // returns the same first 30 of 60. Extending past the cache must stop
  // (duplicate rows) with a truncated warning, not loop.
  const dupHost = mockHost({
    listHandler: () => ({Items: all.slice(0, 30), TotalRecordCount: 60}),
  });
  const dup = createPlugin(dupHost);
  await dup.login({settings, values: {username: 'zhang', password: 'secret'}});
  await dup.latest({page: 1, settings});
  const dupPage2 = await dup.latest({page: 2, settings});
  assert.ok(listCalls(dupHost) <= 6, `list calls ${listCalls(dupHost)}`);
  assert.match(dupPage2.warning, /共 60 条，但只取到 30 条/);
});

test('favorite change clears the list cache and list fields are complete', async () => {
  const all = [movie, ...manyItems(59)
    .map((item) => ({...item, Id: String(Number(item.Id) + 1000)}))];
  const host = mockHost({
    // Overshoot page 1 populates the local-pagination cache.
    listHandler: () => ({Items: all, TotalRecordCount: all.length}),
  });
  const plugin = createPlugin(host);
  const settings = {server: 'https://a.example.org'};
  await plugin.login({settings, values: {username: 'zhang', password: 'secret'}});
  const listCalls = () => host.calls
    .filter((call) => call.url.includes('/Items?')
      && !call.url.includes('Ids=')).length;

  await plugin.latest({page: 1, settings});
  await plugin.latest({page: 2, settings});
  assert.equal(listCalls(), 1); // page 2 served from cache
  const fields = decodeURIComponent(
    host.calls.find((call) => call.url.includes('/Items?')).url);
  for (const field of ['ChildCount', 'BackdropImageTags', 'DateLastMediaAdded']) {
    assert.match(fields, new RegExp(field));
  }

  await plugin.addToLibrary({itemId: '101', settings});
  await plugin.latest({page: 1, settings});
  assert.equal(listCalls(), 2); // re-requested after favorite change
  await plugin.latest({page: 2, settings});
  assert.equal(listCalls(), 2); // cache repopulated

  await plugin.removeFromLibrary({itemId: '101', settings});
  const library = await plugin.library({page: 1, settings});
  assert.ok(library.items.length > 0);
  assert.equal(listCalls(), 3); // library also re-requests, no stale state
});

test('storage.get returning a parsed object still yields the session', async () => {
  const host = mockHost({storageAsObject: true});
  const settings = {server: 'https://a.example.org'};
  const first = createPlugin(host);
  await first.login({settings, values: {username: 'zhang', password: 'secret'}});
  // Fresh instance: no in-memory memo, session must come from storage,
  // where get returns an object rather than a JSON string.
  const second = createPlugin(host);
  const profile = await second.profile({settings});
  assert.equal(profile.loggedIn, true);
  assert.equal(profile.username, 'Zhang');
  const latest = await second.latest({page: 1, settings});
  assert.equal(latest.items.length, 2);
});

// --- 0.1.7 device regression: sandbox has no URL global ---
test('login/latest/resolve work with no URL global', async () => {
  const savedUrl = globalThis.URL;
  const savedParams = globalThis.URLSearchParams;
  delete globalThis.URL;
  delete globalThis.URLSearchParams;
  try {
    const host = mockHost();
    const plugin = createPlugin(host);
    const login = await plugin.login({
      settings: {server: ''}, values: {username: 'zhang', password: 'secret'},
    });
    assert.equal(login.server, 'https://c2.zdz.plus');
    const latest = await plugin.latest({page: 1, settings: {server: ''}});
    assert.equal(latest.items.length, 2);
    const resolved = await plugin.resolve(
      {itemId: '101', chapterId: '101', settings: {server: ''}});
    assert.ok(resolved.sources.length > 0);
    // Bare LAN host + port parsing without URL.
    const lan = createPlugin(mockHost());
    const lanLogin = await lan.login({
      settings: {server: '192.168.1.10:8096'},
      values: {username: 'zhang', password: 'secret'},
    }).catch((error) => error);
    assert.match(String(lanLogin.message || lanLogin.server || ''),
      /192\.168\.1\.10:8096|信任模式/);
  } finally {
    globalThis.URL = savedUrl;
    globalThis.URLSearchParams = savedParams;
  }
});
test('favorite read-back mismatch fails; read-back error does not', async () => {
  const settings = {server: 'https://a.example.org'};
  // Server accepts the favorite write but read-back still says
  // not-favorite: confirmed mismatch must fail the call.
  const mismatchHost = mockHost({
    idsResponse: () => ({
      Items: [{...movie, UserData: {IsFavorite: false}}],
      TotalRecordCount: 1,
    }),
  });
  const mismatch = createPlugin(mismatchHost);
  await mismatch.login({settings, values: {username: 'zhang', password: 'secret'}});
  await assert.rejects(
    mismatch.addToLibrary({itemId: '101', settings}),
    (error) => error.code === 'HTTP_ERROR' && /收藏状态未同步/.test(error.message));

  // Read-back fetch itself fails: the write already landed, so the
  // call succeeds with a sync-confirmation warning.
  const flakyHost = mockHost({
    idsResponse: () => { throw new Error('read-back boom'); },
  });
  const flaky = createPlugin(flakyHost);
  await flaky.login({settings, values: {username: 'zhang', password: 'secret'}});
  const result = await flaky.addToLibrary({itemId: '101', settings});
  assert.equal(result.ok, true);
  assert.match(result.message, /同步确认失败/);
});
