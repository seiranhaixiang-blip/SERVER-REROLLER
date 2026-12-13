'use strict';

const { L } = require('./i18n');

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { isUuid, sleep, isAbort } = require('./utils');

/*
 * Roblox クライアントのログ（%LOCALAPPDATA%\Roblox\logs）を読み、入室の進行を段階的に確認する。
 * ログ形式は Roblox 非公開仕様のため将来変わる可能性がある。確認できない場合は成功扱いにしない。
 *
 *   段階0 loading   : "launchUGCGameInternal" / "join: initialized dm" … Robloxの読み込み画面（ゲームアイコン表示）
 *       → ここから一定秒数内に段階1へ進まなければ「あなたの順番」待ち / Unknown Status と判定し即失敗
 *   段階1 join      : "! Joining game '<jobId>' place <placeId>"     … 参加処理開始
 *   段階2 connected : "Connection accepted from" / "Replicator created for player" … サーバーと通信確立
 *   段階3 loaded    : "Server Prefix:" / "Server RobloxGitHash:" / "Join snapshot timer" … サーバーからゲームデータ受信
 *   → 段階3到達後、安定確認時間内に切断がなければ「ゲーム画面へ移行」と判定
 */
const RE_JOIN = /! Joining game '([0-9a-f-]{36})' place (\d+)/i;
const RE_LOADING_SCREEN = /launchUGCGameInternal|UgcExperienceController: join: initialized dm/;
const RE_RETURN_TO_APP = /returnToLuaApp/;
const RE_CONNECTED = /Connection accepted from|Replicator created for player/;
const RE_LOADED = /Server Prefix:|Server RobloxGitHash:|Join snapshot timer/;
const RE_DISCONNECT = /Client:Disconnect|leaveUGCGameInternal|Sending disconnect with reason|Lost connection to (?:the )?(?:game )?server|Disconnected from (?:the )?server/i;
const RE_JOIN_FAILURE = [
  { re: /Unknown Status/i, reason: 'unknown-status' },
  { re: /\(Error Code: (\d{3})\)/, reason: 'rejected' },
  { re: /GameJoinUtil.{0,80}(?:fail|error|GameEnded|GameFull|Unauthorized)/i, reason: 'rejected' },
  { re: /(?:The )?game has ended|server (?:has )?shut ?down|GameEnded/i, reason: 'closed' },
  { re: /Requested game is full|GameFull/i, reason: 'rejected' },
  { re: /join(?:ing)? game failed|GameJoinFail|JoinFailure|Unable to join/i, reason: 'rejected' },
];

// 入室後のプレイヤー検出（ゲームが出力するログに頼るため、対応ゲームのみ）
//   Steal An Egg: "PlacedEggRenderer: ... for owner <userId>" がサーバー内の各プレイヤーについて出力される
const RE_PLAYER_OWNER = /for owner (\d{3,20})\b/;
const RE_SELF_USERID = /\buserid:(\d{3,20})/i;
const RE_LOG_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/;

const STABILIZE_MS = 8000;
const QUEUE_DETECT_MS = 5000;
const LAUNCH_GRACE_MS = 25000;

function defaultLogsDir() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'Roblox', 'logs');
}

function run(cmd, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout || '') });
    });
  });
}

class ConnectionManager {
  constructor({ openExternal, logsDir, platform = process.platform, stabilizeMs = STABILIZE_MS, launchGraceMs = LAUNCH_GRACE_MS, pollMs = 1000 } = {}) {
    this.stabilizeMs = stabilizeMs;
    this.launchGraceMs = launchGraceMs;
    this.pollMs = pollMs;
    if (typeof openExternal !== 'function') throw new Error('openExternal が必要です');
    this.openExternal = openExternal;
    this.logsDir = logsDir || defaultLogsDir();
    this.platform = platform;
  }

  /** Roblox 公式ディープリンク（gameInstanceId 指定で特定サーバーへ参加） */
  static buildDeepLink(placeId, jobId) {
    if (!/^\d{1,20}$/.test(String(placeId))) throw new Error(L('Place ID が不正です', 'Invalid Place ID'));
    if (!isUuid(jobId)) throw new Error(L('サーバーIDが不正です', 'Invalid server ID'));
    return `roblox://experiences/start?placeId=${placeId}&gameInstanceId=${jobId}`;
  }

  /** roblox:// プロトコルが登録されているか（= Roblox Player がインストール済みか） */
  async isRobloxInstalled() {
    if (this.platform !== 'win32') return null;
    for (const key of ['HKCR\\roblox', 'HKCR\\roblox-player', 'HKCU\\Software\\Classes\\roblox-player']) {
      const r = await run('reg', ['query', key, '/ve']);
      if (r.ok) return true;
    }
    return false;
  }

  async isRobloxRunning() {
    if (this.platform !== 'win32') return null;
    const r = await run('tasklist', ['/FI', 'IMAGENAME eq RobloxPlayerBeta.exe', '/NH', '/FO', 'CSV']);
    if (!r.ok) return null;
    return /RobloxPlayerBeta\.exe/i.test(r.stdout);
  }

  logsAvailable() {
    try {
      return fs.statSync(this.logsDir).isDirectory();
    } catch {
      return false;
    }
  }

  _listPlayerLogs() {
    try {
      return fs
        .readdirSync(this.logsDir)
        .filter((n) => /_Player_.*\.log$/i.test(n) && !/CrashHandler/i.test(n))
        .map((n) => {
          const full = path.join(this.logsDir, n);
          try {
            const st = fs.statSync(full);
            return { file: full, size: st.size, mtime: st.mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** 起動前に呼ぶ：既存ログのサイズを記録（以降に追記された分だけを読む） */
  snapshotLogs() {
    const snap = new Map();
    for (const f of this._listPlayerLogs()) snap.set(f.file, f.size);
    return snap;
  }

  /**
   * 入室したサーバーのプレイヤー数をRobloxのログから数える。
   * 検出開始から windowMs 経過したログが書かれるまで最大 maxWaitMs 待つ。
   */
  async countPlayers({ jobId, snapshot, windowMs = 5000, maxWaitMs = 30000, signal }) {
    const start = Date.now();
    let last = null;
    for (;;) {
      let text = '';
      for (const f of this._listPlayerLogs()) {
        const from = snapshot && snapshot.has(f.file) ? snapshot.get(f.file) : 0;
        if (!(snapshot && snapshot.has(f.file)) && f.mtime < start - 10 * 60 * 1000) continue;
        if (f.size <= from) continue;
        try {
          const fd = fs.openSync(f.file, 'r');
          try {
            const len = Math.min(f.size - from, 8 * 1024 * 1024);
            const buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, f.size - len);
            text += buf.toString('utf8') + '\n';
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          // 書き込み中のロック等
        }
      }
      last = countPlayersInLog(text, jobId, windowMs);
      if (last.supported && last.complete) return last;
      const waited = Date.now() - start;
      // ログ行がないゲームは、入室から windowMs + 余裕を見ても出なければ「数えられない」とする
      if (!last.supported && waited >= windowMs + 10000) return last;
      if (waited >= maxWaitMs) return last;
      await sleep(this.pollMs, signal);
    }
  }

  async launch(placeId, jobId) {
    const link = ConnectionManager.buildDeepLink(placeId, jobId);
    await this.openExternal(link);
    return link;
  }

  /**
   * 入室状態を監視する。
   * 戻り値 status:
   *   success       … ログでゲームデータ受信まで確認し、安定確認時間内に切断なし
   *   failed        … reason: rejected / closed / loading-timeout / unknown-status / wrong-server / disconnected
   *   launch-failed … Roblox が起動した形跡がない（サーバー側の問題ではない）
   *   unknown       … ログを読めず確認できない（成功扱いにしない）
   */
  async monitorJoin({ placeId, jobId, snapshot, timeoutMs, signal, onProgress, queueDetectMs = QUEUE_DETECT_MS }) {
    const progress = onProgress || (() => {});
    if (!this.logsAvailable()) {
      return { status: 'unknown', reason: 'no-logs', detail: L(`Robloxのログフォルダが見つかりません (${this.logsDir})。接続状態を確認できません。`, `Roblox log folder not found (${this.logsDir}). Cannot verify the connection.`), evidence: [] };
    }
    const start = Date.now();
    const offsets = new Map(snapshot || []);
    const buffers = new Map();
    const evidence = [];
    let stage = 'launch';
    let loadedAt = 0;
    let loadingAt = 0;
    let logActivity = false;
    let otherJobId = null;
    const pushEvidence = (line) => {
      evidence.push(line.length > 260 ? `${line.slice(0, 260)}…` : line);
      if (evidence.length > 12) evidence.shift();
    };

    const fail = (reason, detail) => ({ status: 'failed', reason, detail, evidence, stage });

    while (true) {
      if (signal && signal.aborted) {
        const e = new Error('中断');
        e.name = 'AbortError';
        throw e;
      }
      // 新しく追記されたログ行を読む
      for (const f of this._listPlayerLogs()) {
        const known = offsets.has(f.file);
        let offset = known ? offsets.get(f.file) : 0;
        if (!known && f.mtime < start - 5000) {
          offsets.set(f.file, f.size); // 起動前から存在し更新されていない古いログは無視
          continue;
        }
        if (f.size < offset) offset = 0; // ファイルが切り詰められた
        if (f.size === offset) {
          offsets.set(f.file, offset);
          continue;
        }
        let chunk = '';
        try {
          const fd = fs.openSync(f.file, 'r');
          try {
            const len = Math.min(f.size - offset, 4 * 1024 * 1024);
            const buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, offset);
            chunk = buf.toString('utf8');
            offset += len;
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          continue; // 書き込み中のロック等。次回再試行
        }
        offsets.set(f.file, offset);
        logActivity = true;
        const text = (buffers.get(f.file) || '') + chunk;
        const lines = text.split(/\r?\n/);
        buffers.set(f.file, lines.pop() || '');

        for (const line of lines) {
          const jm = line.match(RE_JOIN);
          if (jm) {
            if (jm[2] !== String(placeId)) continue;
            if (jm[1].toLowerCase() === jobId.toLowerCase()) {
              if (stage === 'launch' || stage === 'loading' || stage === 'join') {
                stage = 'join';
                pushEvidence(line);
                progress('join', L('参加処理を開始しました（ログ確認）', 'Joining the server (confirmed in log)'));
              }
            } else if (stage === 'launch' || stage === 'loading') {
              otherJobId = jm[1];
              pushEvidence(line);
            }
            continue;
          }
          if ((stage === 'launch' || stage === 'loading') && otherJobId) {
            // 指定サーバーではなく別のサーバーに入った
            return fail('wrong-server', L(`指定サーバーではなく別のサーバー (${otherJobId}) に接続されました。指定サーバーは満員・閉鎖の可能性があります。`, `Joined a different server (${otherJobId}) instead of the target. The target may be full or closed.`));
          }
          if (stage === 'launch' && RE_LOADING_SCREEN.test(line)) {
            stage = 'loading';
            loadingAt = Date.now();
            pushEvidence(line);
            progress('loading', L('Robloxの読み込み画面を表示しました。サーバーへの参加を待っています…', 'Roblox loading screen shown. Waiting to join the server…'));
            continue;
          }
          if (stage !== 'launch' && stage !== 'loaded' && RE_RETURN_TO_APP.test(line)) {
            pushEvidence(line);
            return fail('queue', L('Robloxが読み込み画面からホームに戻りました（順番待ち・Unknown Status・接続拒否の可能性）。', 'Roblox went back to the home screen from the loading screen (queue, Unknown Status or rejected).'));
          }
          if (stage === 'join' && RE_CONNECTED.test(line)) {
            stage = 'connected';
            pushEvidence(line);
            progress('connected', L('ゲームサーバーとの通信を確立しました。ゲームデータを待っています…', 'Connected to the game server. Waiting for game data…'));
            continue;
          }
          if ((stage === 'join' || stage === 'connected') && RE_LOADED.test(line)) {
            stage = 'loaded';
            loadedAt = Date.now();
            pushEvidence(line);
            progress('loaded', L('サーバーからゲームデータを受信しました。安定確認中…', 'Game data received from the server. Checking stability…'));
            continue;
          }
          if (stage !== 'launch') {
            for (const { re, reason } of RE_JOIN_FAILURE) {
              const m = line.match(re);
              if (m) {
                pushEvidence(line);
                return fail(reason, L(`Robloxが接続エラーを記録しました: ${m[0]}`, `Roblox logged a connection error: ${m[0]}`));
              }
            }
            if (RE_DISCONNECT.test(line)) {
              pushEvidence(line);
              if (stage === 'loaded') return fail('disconnected', L('ゲームに入った直後に切断されました（サーバー閉鎖・キックの可能性）。', 'Disconnected right after joining (server closed or kicked).'));
              return fail('rejected', L(`ゲームに入る前に切断されました（段階: ${stage}）。サーバーが閉鎖済み、または接続を拒否された可能性があります。`, `Disconnected before entering the game (stage: ${stage}). The server may be closed or rejected the connection.`));
            }
          }
        }
      }

      const elapsed = Date.now() - start;
      if (stage === 'loaded' && Date.now() - loadedAt >= this.stabilizeMs) {
        return { status: 'success', reason: 'loaded', detail: L('ゲームデータ受信後も切断なし。ゲーム画面へ移行したと判断しました（Robloxログによる確認）。', 'No disconnect after receiving game data. Judged as in-game (confirmed via Roblox log).'), evidence, stage };
      }
      if (stage === 'loading' && Date.now() - loadingAt >= queueDetectMs) {
        return fail('queue', L(`読み込み画面から${Math.round(queueDetectMs / 1000)}秒以上サーバーへの参加が始まりません（「あなたの順番」待ち / Unknown Status / サーバーが利用できません）。すぐに別のサーバーへ切り替えます。`, `Join did not start within ${Math.round(queueDetectMs / 1000)}s on the loading screen (queue / Unknown Status / server unavailable). Switching to another server now.`));
      }
      if ((stage === 'launch' || stage === 'loading') && otherJobId && elapsed > 3000) {
        return fail('wrong-server', L(`指定サーバーではなく別のサーバー (${otherJobId}) に接続されました。`, `Joined a different server (${otherJobId}) instead of the target.`));
      }
      if (stage === 'launch' && !logActivity && elapsed > this.launchGraceMs) {
        const running = await this.isRobloxRunning();
        if (running === false) {
          return { status: 'launch-failed', reason: 'launch-failed', detail: L('Robloxクライアントが起動しませんでした。Robloxがインストールされているか、ブラウザ/OSの確認ダイアログが出ていないか確認してください。', 'The Roblox client did not start. Check that Roblox is installed and that no browser/OS confirmation dialog is open.'), evidence, stage };
        }
      }
      if (elapsed >= timeoutMs) {
        if (stage === 'launch') {
          return fail('unknown-status', L(`${Math.round(timeoutMs / 1000)}秒経過しても参加処理が始まりません。読み込み画面で停止（Unknown Status 等）している可能性があります。`, `Join did not start after ${Math.round(timeoutMs / 1000)}s. Probably stuck on the loading screen (Unknown Status etc.).`));
        }
        return fail('loading-timeout', L(`${Math.round(timeoutMs / 1000)}秒経過してもゲームに入れません（段階: ${stage}）。読み込み画面から進まない状態と判断しました。`, `Could not enter the game after ${Math.round(timeoutMs / 1000)}s (stage: ${stage}). Judged as stuck on the loading screen.`));
      }
      try {
        await sleep(this.pollMs, signal);
      } catch (err) {
        if (isAbort(err)) throw err;
      }
    }
  }
}

/**
 * ログのテキストから、指定サーバーに入ってからのプレイヤー数を数える（純粋関数・テスト用に分離）。
 * 最初にプレイヤーが検出された時刻から windowMs の間に出たユーザーIDを数える。
 * 戻り値 null = 対応するログ行がない（このゲームでは数えられない）
 */
function countPlayersInLog(text, jobId, windowMs) {
  const lines = text.split(/\r?\n/);
  let i = lines.length - 1;
  const needle = `joining game '${String(jobId).toLowerCase()}'`;
  for (; i >= 0; i -= 1) if (lines[i].toLowerCase().includes(needle)) break;
  if (i < 0) return { joined: false };
  let self = null;
  let firstAt = null;
  let lastAt = null;
  const ids = new Set();
  for (let k = i; k < lines.length; k += 1) {
    const line = lines[k];
    if (k > i && RE_JOIN.test(line)) break; // 次のサーバーへ移動した
    const tm = line.match(RE_LOG_TIME);
    const t = tm ? Date.parse(tm[1]) : null;
    if (t != null) lastAt = t;
    if (!self) {
      const sm = line.match(RE_SELF_USERID);
      if (sm) self = sm[1];
    }
    const om = line.match(RE_PLAYER_OWNER);
    if (om && t != null) {
      if (firstAt == null) firstAt = t;
      if (t - firstAt <= windowMs) ids.add(om[1]);
    }
  }
  if (firstAt == null) return { joined: true, supported: false, lastAt };
  if (self) ids.add(self); // 自分（卵をまだ置いていなくても数に入れる）
  return { joined: true, supported: true, count: ids.size, ids: [...ids], self, firstAt, windowEnd: firstAt + windowMs, complete: lastAt != null && lastAt >= firstAt + windowMs };
}

module.exports = { countPlayersInLog, ConnectionManager, defaultLogsDir, RE_JOIN, RE_CONNECTED, RE_LOADED, RE_DISCONNECT };
