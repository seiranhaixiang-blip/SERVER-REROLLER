'use strict';

/*
 * コアロジックの自動テスト（Electron 不要・node で実行）
 *   npm test            … オフラインテストのみ
 *   npm test -- --live  … 実際の Roblox API への接続テストも実行
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parsePlaceId, validateSettings, SettingsManager } = require('../src/scripts/settings-manager');
const { JsonStore } = require('../src/scripts/json-store');
const { ServerApi } = require('../src/scripts/server-api');
const { RiskAnalyzer } = require('../src/scripts/risk-analyzer');
const { ExclusionManager } = require('../src/scripts/exclusion-manager');
const { HistoryManager } = require('../src/scripts/history-manager');
const { ConnectionManager } = require('../src/scripts/connection-manager');
const { RerollController } = require('../src/scripts/server-manager');

const LIVE = process.argv.includes('--live');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'reroller-test-'));
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PLACE = '107778070777162';

function jsonResponse(status, body, headers = {}) {
  return {
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

// ---------------- settings ----------------
test('Place ID をURLから抽出できる', () => {
  assert.strictEqual(parsePlaceId('https://www.roblox.com/games/107778070777162/Steal-An-Egg'), PLACE);
  assert.strictEqual(parsePlaceId('https://www.roblox.com/ja/games/107778070777162'), PLACE); // 言語付きURL
  assert.strictEqual(parsePlaceId('107778070777162'), PLACE);
  assert.strictEqual(parsePlaceId('https://evil.example.com/games/1'), null);
  assert.strictEqual(parsePlaceId('javascript:alert(1)'), null);
});

test('設定の検証: 範囲外・min>max をエラーにする', () => {
  const r = validateSettings({ minPlayers: 4, maxPlayers: 3, pageIntervalMs: 100 });
  assert.ok(r.errors.length >= 2, r.errors.join(','));
  const ok = validateSettings({ minPlayers: 1, maxPlayers: 3, pageIntervalMs: 3000 });
  assert.deepStrictEqual(ok.errors, []);
});

test('設定の初期値と保存・再読み込み', () => {
  const dir = tmp();
  const sm = new SettingsManager(dir);
  assert.strictEqual(sm.get().minPlayers, 1);
  assert.strictEqual(sm.get().maxPlayers, 3);
  assert.strictEqual(sm.get().placeId, PLACE);
  assert.ok(sm.get().pageIntervalMs >= 1500);
  assert.ok(sm.update({ maxPlayers: 2, autoJoin: false }).ok);
  const sm2 = new SettingsManager(dir);
  assert.strictEqual(sm2.get().maxPlayers, 2);
  assert.strictEqual(sm2.get().autoJoin, false);
  assert.strictEqual(sm2.update({ gameUrl: 'not a url' }).ok, false);
});

// ---------------- json store ----------------
test('JSON破損時にバックアップから復元する', () => {
  const dir = tmp();
  const file = path.join(dir, 'x.json');
  const store = new JsonStore(file, () => ({ v: 0 }));
  store.save({ v: 1 });
  store.save({ v: 2 }); // .bak = v1
  fs.writeFileSync(file, '{ broken json');
  const warnings = [];
  const s2 = new JsonStore(file, () => ({ v: 0 }), { onWarn: (m) => warnings.push(m) });
  assert.deepStrictEqual(s2.load(), { v: 1 });
  assert.ok(warnings.length > 0);
  assert.ok(fs.readdirSync(dir).some((n) => n.includes('.corrupt-')));
});

// ---------------- api ----------------
test('API: HTTP 429 の後に再試行して成功する', async () => {
  let calls = 0;
  const events = [];
  const api = new ServerApi({
    onEvent: (k) => events.push(k),
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse(429, { errors: [{ message: 'Too many requests' }] }, { 'retry-after': '1' });
      return jsonResponse(200, { nextPageCursor: null, data: [{ id: uuid(1), playing: 1, maxPlayers: 7 }, { id: 'bad', playing: 1 }] });
    },
  });
  const page = await api.fetchServerPage(PLACE, null);
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(events, ['rate-limited']);
  assert.strictEqual(page.servers.length, 1, '不正なIDは除外');
  assert.strictEqual(page.nextCursor, null);
});

test('API: x-ratelimit-remaining=0 なら次のリクエスト前にリセットまで待つ', async () => {
  const times = [];
  const events = [];
  const api = new ServerApi({
    onEvent: (k) => events.push(k),
    fetchImpl: async () => {
      times.push(Date.now());
      return jsonResponse(200, { nextPageCursor: null, data: [] }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1' });
    },
  });
  await api.fetchServerPage(PLACE, null);
  await api.fetchServerPage(PLACE, null);
  assert.ok(times[1] - times[0] >= 1300, `間隔 ${times[1] - times[0]}ms`);
  assert.deepStrictEqual(events, ['throttle']);
});

test('API: タイムアウトで ApiError(timeout)', async () => {
  const api = new ServerApi({
    timeoutMs: 150,
    maxRetries: 0,
    fetchImpl: (url, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))),
  });
  await assert.rejects(() => api.fetchServerPage(PLACE, null), (e) => e.name === 'ApiError' && e.kind === 'timeout');
});

test('API: 中断(STOP)で即座に AbortError', async () => {
  const api = new ServerApi({
    fetchImpl: async () => jsonResponse(429, {}, { 'retry-after': '30' }),
  });
  const ctrl = new AbortController();
  const t0 = Date.now();
  const p = api.fetchServerPage(PLACE, null, ctrl.signal);
  setTimeout(() => ctrl.abort(), 100);
  await assert.rejects(p, (e) => e.name === 'AbortError');
  assert.ok(Date.now() - t0 < 1000, '30秒待たずに中断される');
});

// ---------------- risk ----------------
test('閉鎖リスク: 履歴不足は「データ不足」、一覧から消えたら高リスク', () => {
  const ra = new RiskAnalyzer(tmp());
  const a = uuid(1);
  const b = uuid(2);
  ra.observeScan(PLACE, [{ id: a, playing: 1, maxPlayers: 7 }, { id: b, playing: 2, maxPlayers: 7 }], { complete: false, maxPlayingSeen: 2 });
  assert.strictEqual(ra.assess(a).label, 'データ不足');
  assert.strictEqual(ra.assess(a).level, 'unknown');
  // 2回目: a が消え、b は残る（人数昇順で 3人まで網羅）
  const gone = ra.observeScan(PLACE, [{ id: b, playing: 2, maxPlayers: 7 }, { id: uuid(3), playing: 3, maxPlayers: 7 }], { complete: false, maxPlayingSeen: 3 });
  assert.deepStrictEqual(gone, [a]);
  assert.strictEqual(ra.assess(a).level, 'high');
  ra.observeScan(PLACE, [{ id: b, playing: 2, maxPlayers: 7 }], { complete: true, maxPlayingSeen: 2 });
  const rb = ra.assess(b);
  assert.notStrictEqual(rb.level, 'unknown');
  ra.recordConnection(b, { result: 'fail' });
  ra.recordConnection(b, { result: 'fail' });
  assert.strictEqual(ra.assess(b).level, 'high');
});

// ---------------- exclusion ----------------
test('除外リスト: 登録・期限・再評価・履歴項目', () => {
  const dir = tmp();
  const ex = new ExclusionManager(dir, { getBaseMinutes: () => 30 });
  const id = uuid(9);
  const now = Date.now();
  const e = ex.exclude(id, { placeId: PLACE, reason: 'loading-timeout', error: 'stuck' }, now);
  assert.ok(ex.isExcluded(id, now + 1000));
  assert.strictEqual(e.until - now, 30 * 60000);
  assert.strictEqual(e.retryCount, 0);
  assert.ok(e.excludedAt && e.reason && e.error);
  // 2回目の失敗は倍の期間
  const e2 = ex.exclude(id, { placeId: PLACE, reason: 'rejected', error: 'x' }, now + 1000);
  assert.strictEqual(e2.until - (now + 1000), 60 * 60000);
  assert.strictEqual(e2.failCount, 2);
  // 閉鎖は最低6時間
  const c = ex.exclude(uuid(10), { reason: 'closed' }, now);
  assert.strictEqual(c.until - now, 6 * 3600000);
  // 期限切れ後の再評価
  const later = now + 2 * 3600000;
  assert.ok(!ex.isExcluded(id, later));
  const r = ex.reevaluate((sid) => sid === id, later);
  assert.deepStrictEqual(r.restored, [id]);
  // 永続化
  ex.flush();
  const ex2 = new ExclusionManager(dir);
  assert.ok(ex2.get(id));
  assert.strictEqual(ex2.list(later).find((x) => x.serverId === id).status, '再評価済み（候補に復帰）');
});

// ---------------- connection monitor ----------------
function makeLogWriter(dir) {
  const file = path.join(dir, `0.750_20261212T000000Z_Player_ABCDE_last.log`);
  fs.writeFileSync(file, 'boot line\n');
  return (line) => fs.appendFileSync(file, `2026-12-12T00:00:00.000Z,1.0,1,6 ${line}\n`);
}
const mkConn = (dir) => new ConnectionManager({ openExternal: async () => {}, logsDir: dir, stabilizeMs: 300, launchGraceMs: 60000, pollMs: 100 });

test('接続監視: ゲームデータ受信まで確認できたら成功', async () => {
  const dir = tmp();
  const write = makeLogWriter(dir);
  const cm = mkConn(dir);
  const job = uuid(5);
  const snap = cm.snapshotLogs();
  setTimeout(() => write(`[FLog::Output] ! Joining game '${job}' place ${PLACE} at 10.0.0.1`), 100);
  setTimeout(() => write('[DFLog::NetworkClient] Connection accepted from 1.2.3.4|5'), 200);
  setTimeout(() => write('[FLog::Output] Server Prefix: 0.750_RCC'), 300);
  const r = await cm.monitorJoin({ placeId: PLACE, jobId: job, snapshot: snap, timeoutMs: 5000 });
  assert.strictEqual(r.status, 'success', JSON.stringify(r));
});

test('接続監視: 読み込み画面から進まない → loading-timeout（成功扱いしない）', async () => {
  const dir = tmp();
  const write = makeLogWriter(dir);
  const cm = mkConn(dir);
  const job = uuid(6);
  const snap = cm.snapshotLogs();
  setTimeout(() => write(`[FLog::Output] ! Joining game '${job}' place ${PLACE} at 10.0.0.1`), 100);
  const r = await cm.monitorJoin({ placeId: PLACE, jobId: job, snapshot: snap, timeoutMs: 1200 });
  assert.strictEqual(r.status, 'failed');
  assert.strictEqual(r.reason, 'loading-timeout');
});

test('接続監視: 参加処理が始まらない → unknown-status', async () => {
  const dir = tmp();
  const write = makeLogWriter(dir);
  const cm = mkConn(dir);
  const snap = cm.snapshotLogs();
  setTimeout(() => write('[FLog::Something] loading...'), 100);
  const r = await cm.monitorJoin({ placeId: PLACE, jobId: uuid(7), snapshot: snap, timeoutMs: 1000 });
  assert.strictEqual(r.status, 'failed');
  assert.strictEqual(r.reason, 'unknown-status');
});

test('接続監視: 入室前の切断 → rejected / 別サーバー → wrong-server', async () => {
  const dir = tmp();
  const write = makeLogWriter(dir);
  const cm = mkConn(dir);
  const job = uuid(8);
  let snap = cm.snapshotLogs();
  setTimeout(() => write(`[FLog::Output] ! Joining game '${job}' place ${PLACE} at 10.0.0.1`), 100);
  setTimeout(() => write('[DFLog::NetworkClient] Client:Disconnect'), 200);
  let r = await cm.monitorJoin({ placeId: PLACE, jobId: job, snapshot: snap, timeoutMs: 5000 });
  assert.strictEqual(r.reason, 'rejected');

  snap = cm.snapshotLogs();
  setTimeout(() => write(`[FLog::Output] ! Joining game '${uuid(99)}' place ${PLACE} at 10.0.0.1`), 100);
  setTimeout(() => write('[DFLog::NetworkClient] Connection accepted from 1.2.3.4|5'), 200);
  r = await cm.monitorJoin({ placeId: PLACE, jobId: job, snapshot: snap, timeoutMs: 5000 });
  assert.strictEqual(r.reason, 'wrong-server');
});

test('接続監視: 読み込み画面のまま参加が始まらない（あなたの順番 / Unknown Status）→ 数秒で queue', async () => {
  const dir = tmp();
  const write = makeLogWriter(dir);
  const cm = mkConn(dir);
  const snap = cm.snapshotLogs();
  // 実際に停止したときのRobloxログと同じ並び（leave → launch → initialized dm → scripts loaded → Joining game が来ない）
  setTimeout(() => {
    write('[FLog::Output] App NoReload receiving deeplink');
    write('[FLog::SingleSurfaceApp] launchUGCGame: (stage:UGCGame).');
    write('[FLog::SingleSurfaceApp] leaveUGCGameInternal');
    write('[FLog::SingleSurfaceApp] launchUGCGameInternal');
    write('[FLog::UgcExperienceController] UgcExperienceController: join: initialized dm 0x21bb64f40d0');
    write('[FLog::UgcExperienceController] UgcExperienceController: submitStartGameTask: scrips are loaded 0x21bb64f40d0');
  }, 100);
  const t0 = Date.now();
  const r = await cm.monitorJoin({ placeId: PLACE, jobId: uuid(11), snapshot: snap, timeoutMs: 60000, queueDetectMs: 800 });
  assert.strictEqual(r.status, 'failed');
  assert.strictEqual(r.reason, 'queue');
  assert.ok(Date.now() - t0 < 3000, `判定まで ${Date.now() - t0}ms（60秒のタイムアウトを待たない）`);
});

test('接続監視: 読み込み画面からホームに戻った → queue', async () => {
  const dir = tmp();
  const write = makeLogWriter(dir);
  const cm = mkConn(dir);
  const snap = cm.snapshotLogs();
  setTimeout(() => write('[FLog::SingleSurfaceApp] launchUGCGameInternal'), 100);
  setTimeout(() => write('[FLog::SingleSurfaceApp] returnToLuaApp: (stage:UGCGame).'), 200);
  const r = await cm.monitorJoin({ placeId: PLACE, jobId: uuid(12), snapshot: snap, timeoutMs: 60000, queueDetectMs: 30000 });
  assert.strictEqual(r.reason, 'queue');
});

test('接続監視: 読み込み画面→すぐ参加開始なら queue 判定しない', async () => {
  const dir = tmp();
  const write = makeLogWriter(dir);
  const cm = mkConn(dir);
  const job = uuid(13);
  const snap = cm.snapshotLogs();
  setTimeout(() => write('[FLog::SingleSurfaceApp] launchUGCGameInternal'), 100);
  setTimeout(() => write(`[FLog::Output] ! Joining game '${job}' place ${PLACE} at 10.0.0.1`), 300);
  setTimeout(() => write('[DFLog::NetworkClient] Connection accepted from 1.2.3.4|5'), 400);
  setTimeout(() => write('[FLog::Output] Server Prefix: 0.750_RCC'), 500);
  const r = await cm.monitorJoin({ placeId: PLACE, jobId: job, snapshot: snap, timeoutMs: 5000, queueDetectMs: 800 });
  assert.strictEqual(r.status, 'success', JSON.stringify(r));
});

test('接続監視: ログフォルダがなければ unknown（成功扱いしない）', async () => {
  const cm = new ConnectionManager({ openExternal: async () => {}, logsDir: path.join(tmp(), 'nope') });
  const r = await cm.monitorJoin({ placeId: PLACE, jobId: uuid(1), snapshot: new Map(), timeoutMs: 1000 });
  assert.strictEqual(r.status, 'unknown');
});

test('ディープリンク生成と入力検証', () => {
  assert.strictEqual(ConnectionManager.buildDeepLink(PLACE, uuid(1)), `roblox://experiences/start?placeId=${PLACE}&gameInstanceId=${uuid(1)}`);
  assert.throws(() => ConnectionManager.buildDeepLink(PLACE, 'x&evil=1'));
  assert.throws(() => ConnectionManager.buildDeepLink('1;rm', uuid(1)));
});

// ---------------- controller (統合) ----------------
function makeController({ pages, monitorResults, settings = {} }) {
  const dir = tmp();
  const sm = new SettingsManager(dir);
  sm.update({ pageIntervalMs: 1500, retryWaitSec: 10, ...settings });
  // テスト用に間隔を短縮（検証を通さず直接書き換え）
  sm.settings.pageIntervalMs = 20;
  sm.settings.retryWaitSec = 0.05;
  sm.settings.afterJoinCheckSec = 0.02;
  let pageCalls = 0;
  const api = {
    fetchServerPage: async () => {
      const p = typeof pages === 'function' ? pages(pageCalls) : pages;
      pageCalls += 1;
      return { servers: p, nextCursor: null };
    },
  };
  const launched = [];
  const results = monitorResults.slice();
  const connection = {
    isRobloxInstalled: async () => true,
    snapshotLogs: () => new Map(),
    launch: async (placeId, id) => launched.push(id),
    monitorJoin: async ({ signal }) => {
      await wait(10);
      if (signal.aborted) throw Object.assign(new Error('a'), { name: 'AbortError' });
      return results.shift() || { status: 'failed', reason: 'rejected', detail: 'x', evidence: [] };
    },
  };
  const events = [];
  const controller = new RerollController({
    settings: sm,
    api,
    risk: new RiskAnalyzer(dir),
    history: new HistoryManager(dir),
    exclusions: new ExclusionManager(dir),
    connection,
    emit: (type, payload) => events.push({ type, payload }),
    confirmWaitMs: 20,
  });
  return { controller, launched, events, connection, getPageCalls: () => pageCalls };
}

test('REROLL: 1人サーバー優先・失敗したサーバーは除外し次の候補で成功', async () => {
  const servers = [
    { id: uuid(4), playing: 4, maxPlayers: 7 },
    { id: uuid(2), playing: 2, maxPlayers: 7 },
    { id: uuid(1), playing: 1, maxPlayers: 7 },
    { id: uuid(3), playing: 3, maxPlayers: 7 },
  ];
  const { controller, launched } = makeController({ settings: { rerollIfCrowded: false },
    pages: servers,
    monitorResults: [
      { status: 'failed', reason: 'loading-timeout', detail: 'Unknown Status で停止', evidence: [] },
      { status: 'success', reason: 'loaded', detail: 'ok', evidence: [] },
    ],
  });
  assert.ok(controller.startReroll().ok);
  assert.strictEqual(controller.startReroll().ok, false, '重複実行は拒否');
  await controller.task;
  assert.deepStrictEqual(launched, [uuid(1), uuid(2)], '1人→(除外)→2人 の順');
  assert.ok(!launched.includes(uuid(4)), '4人以上は候補外');
  assert.strictEqual(controller.state.status, 'success');
  assert.ok(controller.exclusions.isExcluded(uuid(1)));
  const ex = controller.exclusions.get(uuid(1));
  assert.strictEqual(ex.reason, 'loading-timeout');
  const sum = controller.history.getSummary();
  assert.strictEqual(sum.stats.joinSuccess, 1);
  assert.strictEqual(sum.stats.joinFail, 1);
});

test('REROLL: 順番待ちで失敗したら検索し直さず即座に次のサーバーへ', async () => {
  const servers = [1, 2, 3, 4].map((n) => ({ id: uuid(n), playing: 1, maxPlayers: 7 }));
  const { controller, launched, getPageCalls } = makeController({
    pages: servers,
    monitorResults: [
      { status: 'failed', reason: 'queue', detail: 'あなたの順番', evidence: [] },
      { status: 'failed', reason: 'queue', detail: 'Unknown Status', evidence: [] },
      { status: 'success', reason: 'loaded', detail: 'ok', evidence: [] },
    ],
  });
  controller.startReroll();
  await controller.task;
  assert.strictEqual(launched.length, 3);
  assert.strictEqual(new Set(launched).size, 3, '同じサーバーに再接続しない');
  // 最初の検索1回 + 生存確認の取り直し1回 + 入室後の人数確認1回のみ（失敗のたびに再検索しない）
  assert.strictEqual(getPageCalls(), 3, `API呼び出し ${getPageCalls()}回`);
  assert.strictEqual(controller.exclusions.get(launched[0]).reason, 'queue');
  assert.strictEqual(controller.state.status, 'success');
});

test('REROLL: 一覧に1回しか出ていない新規サーバーより、取り直しても残っていたサーバーを優先', async () => {
  const keep = { id: uuid(1), playing: 1, maxPlayers: 7, fps: 60, ping: 100 };
  const gone = { id: uuid(2), playing: 1, maxPlayers: 7, fps: 60, ping: 50 };
  const fresh = { id: uuid(3), playing: 1, maxPlayers: 7, fps: 60, ping: 10 };
  const { controller, launched, getPageCalls } = makeController({
    // 1回目: keep と gone / 2回目以降: gone は消え、新規の fresh が出現
    pages: (n) => (n === 0 ? [gone, keep] : [fresh, keep]),
    monitorResults: [{ status: 'success', reason: 'loaded', detail: 'ok', evidence: [] }],
  });
  controller.startReroll();
  await controller.task;
  assert.deepStrictEqual(launched, [uuid(1)], '残っていたサーバーに入室（消えたサーバー・新規サーバーは後回し）');
  assert.ok(getPageCalls() >= 2, '確認のため取り直している');
  const c = controller.getCandidates();
  assert.ok(!c.some((x) => x.id === uuid(2)), '消えたサーバーは候補に入らない');
});

test('REROLL: 入室後の人数が設定以上なら自動でもう一度リセマラ', async () => {
  const A = uuid(1);
  const B = uuid(2);
  const ok = { status: 'success', reason: 'loaded', detail: 'ok', evidence: [] };
  const { controller, launched } = makeController({
    pages: (n) => {
      if (n <= 1) return [{ id: A, playing: 1, maxPlayers: 7 }, { id: B, playing: 1, maxPlayers: 7 }];
      if (n === 2) return [{ id: B, playing: 1, maxPlayers: 7 }, { id: A, playing: 4, maxPlayers: 7 }]; // A: 4人
      return [{ id: B, playing: 2, maxPlayers: 7 }, { id: A, playing: 4, maxPlayers: 7 }]; // B: 自分を含め2人
    },
    monitorResults: [ok, ok],
  });
  controller.startReroll();
  await controller.task;
  assert.deepStrictEqual(launched, [A, B]);
  assert.strictEqual(controller.exclusions.get(A).reason, 'crowded');
  assert.strictEqual(controller.state.status, 'success');
  assert.strictEqual(controller.state.lastJoined.serverId, B);
});

test('REROLL: 再リセマラOFFなら人数が多くても留まる', async () => {
  const ok = { status: 'success', reason: 'loaded', detail: 'ok', evidence: [] };
  const { controller, launched } = makeController({
    pages: (n) => [{ id: uuid(1), playing: n >= 2 ? 5 : 1, maxPlayers: 7 }, { id: uuid(2), playing: 1, maxPlayers: 7 }],
    monitorResults: [ok],
    settings: { rerollIfCrowded: false },
  });
  controller.startReroll();
  await controller.task;
  assert.strictEqual(launched.length, 1);
  assert.strictEqual(controller.state.status, 'success');
});

test('入室後の人数: Robloxログ（PlacedEggRenderer の owner）から自分を含めて数える', () => {
  const { countPlayersInLog } = require('../src/scripts/connection-manager');
  const job = '332218d6-e770-4e63-a0d4-55ad4dcccd9a';
  const log = [
    "2026-12-13T04:20:11.743Z,1,0,6 [FLog::Output] ! Joining game '" + job + "' place 107778070777162 at 1.2.3.4",
    '2026-12-13T04:20:11.743Z,1,0,6 [FLog::GameJoinLoadTime] Report game_join_loadtime: placeid:1, userid:9911341165, x',
    '2026-12-13T04:20:18.445Z,1,0,6,Info [FLog::CreatorOutput] PlacedEggRenderer: [Debug] Rendered placed egg a for owner 7468983138 ',
    '2026-12-13T04:20:19.122Z,1,0,6,Info [FLog::CreatorOutput] PlacedEggRenderer: [Debug] Rendered placed egg b for owner 11667757478 ',
    '2026-12-13T04:20:20.849Z,1,0,6,Info [FLog::CreatorOutput] PlacedEggRenderer: [Debug] Rendered placed egg c for owner 11995441992 ',
    '2026-12-13T04:20:21.008Z,1,0,6,Info [FLog::CreatorOutput] PlacedEggRenderer: [Debug] Rendered placed egg d for owner 11995441992 ',
    '2026-12-13T04:20:40.000Z,1,0,6,Info [FLog::CreatorOutput] PlacedEggRenderer: [Debug] Rendered placed egg e for owner 1234567890 ',
  ].join('\n');
  const r = countPlayersInLog(log, job, 5000);
  assert.strictEqual(r.supported, true);
  assert.strictEqual(r.count, 4, '他3人＋自分（5秒以降に見えた人は数えない）');
  assert.strictEqual(r.complete, true);
  const none = countPlayersInLog("x\n2026-12-13T04:20:11.743Z ! Joining game '" + job + "' place 1 at 1", job, 5000);
  assert.strictEqual(none.supported, false);
});

test('REROLL: ログで4人と検出したら自動でもう一度リセマラ（3人以上で再リセマラ）', async () => {
  const A = uuid(1);
  const B = uuid(2);
  const ok = { status: 'success', reason: 'loaded', detail: 'ok', evidence: [] };
  const { controller, launched, connection } = makeController({
    pages: [{ id: A, playing: 1, maxPlayers: 7 }, { id: B, playing: 1, maxPlayers: 7 }],
    monitorResults: [ok, ok],
  });
  const counts = { [A]: 4, [B]: 2 };
  connection.countPlayers = async ({ jobId }) => ({ joined: true, supported: true, count: counts[jobId], complete: true });
  controller.startReroll();
  await controller.task;
  assert.deepStrictEqual(launched, [A, B]);
  assert.strictEqual(controller.exclusions.get(A).reason, 'crowded');
  assert.strictEqual(controller.state.lastJoined.serverId, B);
});

test('REROLL: 閉鎖・接続不能サーバーには再接続しない（最大試行で停止）', async () => {
  const servers = [{ id: uuid(1), playing: 1, maxPlayers: 7 }, { id: uuid(2), playing: 1, maxPlayers: 7 }];
  const { controller, launched } = makeController({ pages: servers, monitorResults: [], settings: { maxJoinAttempts: 5, maxScanRounds: 2 } });
  controller.startReroll();
  await controller.task;
  assert.deepStrictEqual(launched.sort(), [uuid(1), uuid(2)], '各サーバー1回のみ');
  assert.strictEqual(controller.state.status, 'no-candidates');
});

test('REROLL: ログで確認できない場合はユーザー確認待ち（自動で成功扱いしない）', async () => {
  const { controller } = makeController({ settings: { rerollIfCrowded: false },
    pages: [{ id: uuid(1), playing: 1, maxPlayers: 7 }, { id: uuid(2), playing: 2, maxPlayers: 7 }],
    monitorResults: [{ status: 'unknown', reason: 'no-logs', detail: 'no logs', evidence: [] }, { status: 'success', reason: 'loaded', detail: 'ok', evidence: [] }],
  });
  controller.startReroll();
  for (let i = 0; i < 50 && !controller.pendingConfirm; i += 1) await wait(10);
  assert.strictEqual(controller.state.status, 'awaiting-confirm');
  assert.ok(controller.confirmJoin('fail').ok);
  await controller.task;
  assert.ok(controller.exclusions.isExcluded(uuid(1)));
  assert.strictEqual(controller.state.status, 'success');
  assert.strictEqual(controller.state.lastJoined.serverId, uuid(2));
});

test('STOP: 待機中でも即座に停止する', async () => {
  const { controller } = makeController({ pages: [], monitorResults: [], settings: { maxScanRounds: 10 } });
  controller.settings.settings.retryWaitSec = 30; // 30秒待機中に STOP
  controller.startReroll();
  await wait(100);
  assert.strictEqual(controller.state.status, 'waiting');
  const t0 = Date.now();
  assert.ok(controller.stop().ok);
  await controller.task;
  assert.ok(Date.now() - t0 < 300, `停止まで ${Date.now() - t0}ms`);
  assert.strictEqual(controller.state.status, 'stopped');
  assert.strictEqual(controller.busy, false);
});

test('自動移動OFF: 候補を提示して終了', async () => {
  const { controller, launched } = makeController({ pages: [{ id: uuid(1), playing: 3, maxPlayers: 7 }], monitorResults: [], settings: { autoJoin: false } });
  controller.startReroll();
  await controller.task;
  assert.strictEqual(launched.length, 0);
  assert.strictEqual(controller.state.status, 'ready');
  assert.strictEqual(controller.state.candidate.serverId, uuid(1));
});

if (LIVE) {
  test('LIVE: Roblox公式APIから公開サーバー一覧を取得', async () => {
    const api = new ServerApi();
    const page = await api.fetchServerPage(PLACE, null);
    assert.ok(Array.isArray(page.servers));
    const counts = {};
    for (const s of page.servers) counts[s.playing] = (counts[s.playing] || 0) + 1;
    console.log(`      取得 ${page.servers.length}件 / 人数分布 ${JSON.stringify(counts)} / 次ページ ${page.nextCursor ? 'あり' : 'なし'}`);
    const sorted = page.servers.every((s, i, a) => i === 0 || a[i - 1].playing <= s.playing);
    console.log(`      人数昇順: ${sorted}`);
    const uni = await api.getUniverseId(PLACE);
    assert.strictEqual(uni, '10563114921');
    const info = await api.getGameInfo(uni);
    console.log(`      ゲーム名: ${info && info.name}`);
    const icon = await api.getGameIcon(uni);
    console.log(`      アイコン: ${icon ? 'OK' : '取得不可'}`);
  });
}

(async () => {
  let pass = 0;
  let fail = 0;
  for (const t of tests) {
    try {
      await t.fn();
      pass += 1;
      console.log(`  ✔ ${t.name}`);
    } catch (err) {
      fail += 1;
      console.log(`  ✘ ${t.name}\n    ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n    ') : err}`);
    }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
