import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import createPlugin from '../plugins/qqmusic/index.js';
import {
  validateManifest, validateMethods, validateResult,
} from '../../orbis-connector-starter/sdk/validate.mjs';

const manifest = JSON.parse(await readFile(
  new URL('../plugins/qqmusic/manifest.json', import.meta.url), 'utf8'));

const song = {
  id: 1, mid: '001qmLlq1jXdUZ', name: 'Edge of the Knife', title: 'Edge of the Knife',
  singer: [{id: 199509, mid: '003fA5G40k6hKc', name: '周深'}],
  album: {id: 2, mid: '004cbkZ94Dt0hS', name: 'SHEN'},
  interval: 204, file: {media_mid: '001qmLlq1jXdUZ', size_128mp3: 3281181},
  pay: {pay_play: 0},
};
const vipSong = {...song, mid: '0039MnYb0qxYhV', name: '晴天', file: {media_mid: '0039MnYb0qxYhV'}, pay: {pay_play: 1}};

function mockHost({cookie = '', profileDown = false} = {}) {
  const calls = [];
  const store = new Map();
  return {
    calls, store,
    error: (code, message) => Object.assign(new Error(message), {code}),
    cookies: {
      get: async () => cookie,
      set: async () => {},
      clear: async () => {},
    },
    storage: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => { store.set(key, value); },
      remove: async (key) => { store.delete(key); },
    },
    request: async ({url, method = 'GET', headers = {}, body}) => {
      calls.push({url, method, headers, body});
      const json = (data) => ({status: 200, headers: {}, body: JSON.stringify(data)});
      if (url.includes('musicu.fcg')) {
        const payload = JSON.parse(body);
        const {module, method: m, param} = payload.req;
        const wrap = (data, code = 0) => json({code: 0, req: {code, data}});
        if (module === 'music.srfDissInfo.aiDissInfo') {
          // Logged-out shape verified live: code 80120, empty songlist.
          if (!headers.Cookie?.includes('qm_keyst=TESTKEY')) {
            return wrap({dirinfo: {id: 0, title: ''}, songlist: []}, 80120);
          }
          return wrap({dirinfo: {id: 1, title: '每日30首'}, songlist: [{
            songid: 1, songmid: song.mid, songname: song.name,
            albummid: song.album.mid, albumname: song.album.name,
            singer: song.singer, interval: song.interval,
          }]});
        }
        if (module === 'playlist.PlayListPlazaServer') {
          return wrap({total: 1, v_playlist: [{
            tid: 7707261125, title: '甜度爆表', song_cnt: 66, desc: '甜系说唱',
            cover_url_medium: 'http://qpic.y.qq.com/music_cover/abc/300?n=1',
            creator_info: {nick: '西柚'},
          }]});
        }
        if (module === 'musicToplist.ToplistInfoServer' && m === 'GetAll') {
          return wrap({group: [{groupName: '巅峰榜', toplist: [{
            topId: 62, title: '飙升榜', totalNum: 100, intro: '榜单定义',
            song: [{cover: 'https://y.gtimg.cn/music/photo_new/T002R300x300M000004cbkZ94Dt0hS_1.jpg'}],
          }]}]});
        }
        if (module === 'musicToplist.ToplistInfoServer' && m === 'GetDetail') {
          return wrap({data: {topId: 62, title: '飙升榜', totalNum: 1, intro: '榜单定义'}, songInfoList: [song]});
        }
        if (module === 'music.search.SearchCgiService') {
          if (param.query === '不存在xyz') {
            return wrap({body: {song: {list: []}, album: {list: []}, songlist: {list: []}}, meta: {nextpage: -1}});
          }
          return wrap({
            body: {
              song: {list: [song]},
              album: {list: [{albumMid: '004cbkZ94Dt0hS', albumName: 'SHEN', singerName: '周深'}]},
              songlist: {list: []},
            },
            meta: {nextpage: -1},
          });
        }
        if (module === 'music.pf_song_detail_svr') {
          const track = param.song_mid === vipSong.mid ? vipSong : song;
          return wrap({track_info: track, info: {intro: {content: [{value: '歌曲简介'}]}}});
        }
        if (module === 'music.srfDissInfo.DissInfo') {
          return wrap({
            dirinfo: {id: 7707261125, title: '甜度爆表', desc: '甜系说唱', songnum: 66, host_nick: '西柚',
              picurl: 'https://qpic.y.qq.com/music_cover/abc/600'},
            songlist: [song], total_song_num: 1,
          });
        }
        if (module === 'music.musichallAlbum.AlbumInfoServer') {
          return wrap({basicInfo: {albumMid: '004cbkZ94Dt0hS', albumName: 'SHEN', desc: '专辑简介'}});
        }
        if (module === 'music.musichallAlbum.AlbumSongList') {
          return wrap({albumMid: '004cbkZ94Dt0hS', totalNum: 1, songList: [{songInfo: song}]});
        }
        if (module === 'vkey.GetVkeyServer') {
          const isVip = param.songmid[0] === vipSong.mid;
          return wrap({
            sip: ['http://aqqmusic.tc.qq.com/', 'http://sjy6.stream.qqmusic.qq.com/'],
            midurlinfo: param.filename.map((filename) => {
              const prefix = filename.slice(0, 4);
              const ok = !isVip && (prefix === 'M500' || prefix === 'C400');
              return {filename, purl: ok ? filename + '?guid=' + param.guid + '&vkey=TESTKEY&uin=' + param.uin : '', result: ok ? 0 : 104003};
            }),
          });
        }
        return wrap({}, 500003);
      }
      if (url.includes('fcg_query_lyric_new')) {
        return json({code: 0, lyric: '[00:01.00]第一行\n[00:02.00]第二行', trans: ''});
      }
      if (url.includes('smartbox_new')) {
        return json({code: 0, data: {
          song: {itemlist: [{mid: song.mid, name: song.name, singer: '周深'}]},
          album: {itemlist: []}, singer: {itemlist: []},
        }});
      }
      if (url.includes('fcg_get_profile_homepage')) {
        if (profileDown) throw new Error('socket hang up');
        if (!headers.Cookie?.includes('qm_keyst=')
          || headers.Cookie.includes('qm_keyst=EXPIRED')) {
          return json({code: 1000, data: {}});
        }
        return json({code: 0, data: {
          creator: {nick: '测试用户', uin: 12345},
          mymusic: [{id: 7707261125, title: '我的歌单', songnum: 66, picurl: 'https://qpic.y.qq.com/x/300'}],
        }});
      }
      return {status: 404, headers: {}, body: '{}'};
    },
  };
}

test('qqmusic: browse/search/detail/chapters/resolve/lyrics', async () => {
  validateManifest(manifest);
  const host = mockHost();
  const plugin = createPlugin(host);
  validateMethods(plugin, manifest);

  // Discovery defaults to one 每日30首 playlist item (chapters queue
  // like 我喜欢; bare song items render a stop black square on the
  // lock-screen card). Logged out falls back to 飙升榜 tracks.
  const latest = await plugin.latest({page: 1});
  validateResult('latest', latest, manifest, {page: 1});
  assert.equal(latest.items.length, 1);
  assert.equal(latest.items[0].id, 'daily:30');
  assert.equal(latest.items[0].kind, 'playlist');
  assert.equal(latest.items[0].title, '每日30首');
  assert.match(latest.items[0].subtitle, /飙升榜/);
  assert.match(latest.items[0].cover.url, /T002R800x800M000/);
  const dailyChapters = await plugin.chapters({itemId: 'daily:30', page: 1});
  validateResult('chapters', dailyChapters, manifest, {itemId: 'daily:30', page: 1});
  assert.equal(dailyChapters.items[0].id, song.mid);
  assert.equal(dailyChapters.items[0].playable, true);
  assert.deepEqual(await plugin.latest({page: 2}), {items: [], nextPage: null});

  const plaza = await plugin.latest({page: 1, filter: {channel: ['playlist']}});
  assert.equal(plaza.items[0].id, 'playlist:7707261125');

  const tops = await plugin.latest({page: 1, filter: {channel: ['toplist']}});
  assert.equal(tops.items[0].id, 'toplist:62');

  const found = await plugin.search({query: '周深', page: 1});
  validateResult('search', found, manifest, {query: '周深', page: 1});
  assert.ok(found.items.some((i) => i.id === 'song:' + song.mid));
  assert.ok(found.items.some((i) => i.id === 'album:004cbkZ94Dt0hS'));

  // Empty main search falls back to smartbox.
  const fallback = await plugin.search({query: '不存在xyz', page: 1});
  assert.equal(fallback.items[0].id, 'song:' + song.mid);

  const detail = await plugin.detail({itemId: 'playlist:7707261125'});
  validateResult('detail', detail, manifest, {itemId: 'playlist:7707261125'});
  assert.equal(detail.trackCount, 66);

  const chapters = await plugin.chapters({itemId: 'playlist:7707261125', page: 1});
  validateResult('chapters', chapters, manifest, {itemId: 'playlist:7707261125', page: 1});
  assert.equal(chapters.items[0].id, song.mid);
  assert.equal(chapters.items[0].durationMs, 204000);

  const albumChapters = await plugin.chapters({itemId: 'album:004cbkZ94Dt0hS', page: 1});
  assert.equal(albumChapters.items[0].title, song.name);

  // Unauthenticated free song: 128k purl on https stream host.
  const resolved = await plugin.resolve({itemId: 'playlist:7707261125', chapterId: song.mid});
  validateResult('resolve', resolved, manifest, {itemId: 'playlist:7707261125', chapterId: song.mid});
  assert.equal(resolved.kind, 'audio');
  assert.match(resolved.sources[0].url, /^https:\/\/aqqmusic\.tc\.qq\.com\/M500/);
  assert.equal(resolved.sources[0].label, '128 kbps');

  // VIP song without login: explicit VIP_REQUIRED, no fake source.
  await assert.rejects(
    plugin.resolve({itemId: 'song:' + vipSong.mid, chapterId: vipSong.mid}),
    (err) => err.code === 'VIP_REQUIRED');

  // Song items from discovery/search/daily30 reach the player with
  // chapterId echoing the item id (or absent), unlike playlist
  // chapters whose chapterId is the bare mid. Both must resolve.
  for (const input of [
    {itemId: 'song:' + song.mid, chapterId: 'song:' + song.mid},
    {itemId: 'song:' + song.mid, trackId: 'song:' + song.mid},
    {itemId: 'song:' + song.mid},
  ]) {
    const r = await plugin.resolve(input);
    assert.equal(r.kind, 'audio');
    assert.match(r.sources[0].url, /^https:\/\/aqqmusic\.tc\.qq\.com\/M500/);
  }
  await assert.rejects(plugin.resolve({itemId: 'song:bad'}),
    (err) => err.code === 'BAD_INPUT');

  const lyrics = await plugin.lyrics({itemId: 'song:' + song.mid, chapterId: 'song:' + song.mid});
  validateResult('lyrics', lyrics, manifest, {itemId: 'song:' + song.mid, chapterId: song.mid});
  assert.match(lyrics.text, /第一行/);

  const ui = await plugin.loginUi();
  assert.equal(ui.captureWebCookies, true);
  // Host captures only declared names; uin must be declared or the
  // captured jar can never confirm login (device regression).
  for (const name of ['uin', 'qqmusic_uin', 'p_uin', 'p_luin', 'skey',
    'p_skey', 'qm_keyst', 'qqmusic_key', 'pt4_token']) {
    assert.ok(ui.requiredCookies.includes(name), name);
  }

  const profile = await plugin.profile({});
  assert.equal(profile.loggedIn, false);
  await assert.rejects(plugin.library({page: 1}), (err) => err.code === 'AUTH_REQUIRED');
});

test('qqmusic: logged-in profile and library via cookie', async () => {
  const cookie = 'uin=o12345; qm_keyst=TESTKEY; p_skey=abc';
  const host = mockHost({cookie});
  const plugin = createPlugin(host);

  const profile = await plugin.profile({});
  assert.equal(profile.loggedIn, true);
  assert.equal(profile.nickname, '测试用户');

  const account = await plugin.accountProfile({});
  assert.equal(account.signedIn, true);

  // Logged in: discovery is the account's own daily 30.
  const daily = await plugin.latest({page: 1});
  assert.equal(daily.items[0].id, 'daily:30');
  assert.equal(daily.items[0].kind, 'playlist');
  assert.doesNotMatch(daily.items[0].subtitle, /飙升榜/);
  const dailyChapters = await plugin.chapters({itemId: 'daily:30', page: 1});
  assert.equal(dailyChapters.items[0].id, song.mid);

  const library = await plugin.library({page: 1});
  validateResult('library', library, manifest, {page: 1});
  assert.equal(library.items[0].id, 'playlist:7707261125');

  const login = await plugin.login({cookie});
  assert.equal(login.loggedIn, true);
  assert.equal(login.nickname, '测试用户');
  assert.equal(login.session.cookie, cookie);

  const bad = await plugin.login({cookie: 'uin=o1'});
  assert.equal(bad.loggedIn, false);
});

test('qqmusic: expired cookie is not logged in; network error is distinct', async () => {
  const expired = createPlugin(mockHost(
    {cookie: 'uin=o12345; qm_keyst=EXPIRED; p_skey=abc'}));
  assert.deepEqual(await expired.profile({}), {loggedIn: false});
  assert.deepEqual(await expired.accountProfile({}), {signedIn: false});
  const badLogin = await expired.login(
    {cookie: 'uin=o12345; qm_keyst=EXPIRED'});
  assert.equal(badLogin.loggedIn, false);

  const down = createPlugin(mockHost(
    {cookie: 'uin=o12345; qm_keyst=TESTKEY', profileDown: true}));
  await assert.rejects(down.profile({}),
    (err) => err.code === 'NETWORK_ERROR');
});

test('qqmusic: logout suppresses the settings cookie until explicit login', async () => {
  const cookie = 'uin=o12345; qm_keyst=TESTKEY; p_skey=abc';
  const host = mockHost({cookie});
  const plugin = createPlugin(host);
  const settings = {cookie};
  assert.equal((await plugin.profile({settings})).loggedIn, true);

  const logout = await plugin.logout({settings});
  assert.equal(logout.ok, true);
  // Old settings cookie (and the jar copy) no longer read as a session,
  // also for a fresh plugin instance sharing the same storage.
  assert.deepEqual(await plugin.profile({settings}), {loggedIn: false});
  await assert.rejects(plugin.library({page: 1, settings}),
    (err) => err.code === 'AUTH_REQUIRED');
  const fresh = createPlugin(host);
  assert.deepEqual(await fresh.profile({settings}), {loggedIn: false});

  // Explicit login with the cookie lifts the tombstone.
  const relogin = await plugin.login({cookie});
  assert.equal(relogin.loggedIn, true);
  assert.equal((await plugin.profile({settings})).loggedIn, true);

  // CRLF cookie is rejected, not sent.
  const crlf = await plugin.login({cookie: 'uin=o1; qm_keyst=x\r\nInjected: 1'});
  assert.equal(crlf.loggedIn, false);
});

test('qqmusic: stale stored cookie falls back to fresh jar capture', async () => {
  const jar = 'uin=o12345; qm_keyst=TESTKEY; p_skey=abc';
  const host = mockHost({cookie: jar});
  host.store.set('qqmusic.cookie', 'uin=o12345; qm_keyst=EXPIRED');
  const plugin = createPlugin(host);
  const profile = await plugin.profile({});
  assert.equal(profile.loggedIn, true);
  // Winning jar session is persisted over the stale stored value.
  assert.equal(host.store.get('qqmusic.cookie'), jar);
});

test('qqmusic: p_uin-only cookie and creator uin format mismatch', async () => {
  const pUin = createPlugin(mockHost(
    {cookie: 'p_uin=o0012345; qm_keyst=TESTKEY; p_skey=abc'}));
  assert.equal((await pUin.profile({})).loggedIn, true);

  // creator.uin shape differs from cookie uin; code 0 + nickname is
  // positive evidence and must not be vetoed by the mismatch.
  const mismatch = createPlugin(mockHost(
    {cookie: 'uin=o99999; qm_keyst=TESTKEY; p_skey=abc'}));
  const profile = await mismatch.profile({});
  assert.equal(profile.loggedIn, true);
  assert.equal(profile.nickname, '测试用户');
});

test('qqmusic 0.1.13: resolve hands host every domestic CDN as fallback source', async () => {
  assert.equal(manifest.version, '0.1.13');
  const plugin = createPlugin(mockHost());
  const resolved = await plugin.resolve(
    {itemId: 'song:' + song.mid, chapterId: song.mid});
  assert.equal(resolved.sources.length, 2);
  assert.match(resolved.sources[0].url, /^https:\/\/aqqmusic\.tc\.qq\.com\//);
  assert.match(resolved.sources[1].url,
    /^https:\/\/sjy6\.stream\.qqmusic\.qq\.com\//);
  assert.notEqual(resolved.sources[0].id, resolved.sources[1].id);
  // Same signed purl on both lines.
  assert.equal(resolved.sources[0].url.split('/').at(-1),
    resolved.sources[1].url.split('/').at(-1));
});
