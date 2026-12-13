'use strict';

const { sleep, isAbort, abortError, shortId, isUuid } = require('./utils');
const { REASON_LABEL } = require('./exclusion-manager');
const { L, labelMap } = require('./i18n');

const RISK_RANK = { low: 0, unknown: 1, medium: 2, high: 4 };
const RISK_PENALTY = { low: 0, unknown: 0.5, medium: 1.5, high: 3 };
// 一覧に1回しか出ていないサーバーは、作成直後・閉鎖直前などで「あなたの順番」待ちや
// 入室不可になりやすい（実測: 1回のみ 約15% 成功 / 2回以上 約75% 成功）。
// 2回以上の検索で残っていることを確認できたサーバーを優先する。
const UNCONFIRMED_PENALTY = 1.5;
const NO_HEALTH_PENALTY = 1; // fps/ping が報告されていない（サーバーの状態が不明）
const CONFIRM_WAIT_MS = 10000; // 確認用の再取得までの待ち時間

const STATUS_LABEL = labelMap({
  idle: ['待機中', 'Idle'],
  scanning: ['検索中', 'Searching'],
  waiting: ['再検索待機', 'Waiting'],
  connecting: ['接続開始', 'Connecting'],
  verifying: ['接続確認中', 'Verifying join'],
  'awaiting-confirm': ['接続確認中（ユーザー確認待ち）', 'Verifying (waiting for you)'],
  success: ['入室成功', 'Joined'],
  ready: ['候補あり（自動移動OFF）', 'Candidate found (auto-join OFF)'],
  'no-candidates': ['候補なし', 'No candidates'],
  stopped: ['停止', 'Stopped'],
  error: ['エラー', 'Error'],
});

// ログの種別（呼び出し側は日本語名で指定し、内部キーと表示名に変換する）
const LOG_CAT = {
  'サーバー取得': 'scan',
  '人数判定': 'players',
  'サーバー選択': 'select',
  '接続開始': 'connect',
  '接続確認': 'verify',
  '接続成功': 'success',
  '接続失敗': 'fail',
  '再検索': 'rescan',
  'システム': 'system',
  'エラー': 'error',
};
const LOG_CAT_LABEL = labelMap({
  scan: ['サーバー取得', 'Fetch'],
  players: ['人数判定', 'Players'],
  select: ['サーバー選択', 'Select'],
  connect: ['接続開始', 'Connect'],
  verify: ['接続確認', 'Verify'],
  success: ['接続成功', 'Joined'],
  fail: ['接続失敗', 'Failed'],
  rescan: ['再検索', 'Re-search'],
  system: ['システム', 'System'],
  error: ['エラー', 'Error'],
});

/**
 * 検索 → 判定 → 選択 → 接続 → 確認 → 失敗時は除外して次の候補、を制御する。
 * すべての待機・API通信は AbortSignal で即時中断できる（STOP）。
 * 実行中フラグで重複実行を防止し、試行回数・再検索回数に上限を設けて無限ループを防ぐ。
 */
class RerollController {
  constructor({ settings, api, risk, history, exclusions, connection, emit, confirmWaitMs = CONFIRM_WAIT_MS }) {
    this.settings = settings;
    this.confirmWaitMs = confirmWaitMs;
    this.api = api;
    this.risk = risk;
    this.history = history;
    this.exclusions = exclusions;
    this.connection = connection;
    this.emit = emit || (() => {});

    this.servers = new Map();
    this.connStates = new Map();
    this.sessionSeen = new Set();
    this.triedThisRun = new Set();
    this.ctrl = null;
    this.busy = false;
    this.task = null;
    this.pendingConfirm = null;
    this.state = {
      status: 'idle',
      message: L('START REROLL を押すと検索を開始します', 'Press START REROLL to start searching'),
      current: null,
      lastJoined: null,
      candidate: null,
      lastScanAt: null,
      session: { scanned: 0, candidates: 0, success: 0, fail: 0, excluded: 0 },
    };
  }

  // ---------- 状態・ログ ----------

  getState() {
    return {
      ...this.state,
      statusLabel: STATUS_LABEL[this.state.status] || this.state.status,
      busy: this.busy,
      awaitingConfirm: !!this.pendingConfirm,
      excludedActive: this.exclusions.activeCount(),
      candidateCount: this.getCandidates().length,
    };
  }

  setStatus(status, message, extra = {}) {
    this.state.status = status;
    this.state.message = message;
    Object.assign(this.state, extra);
    this.emit('state', this.getState());
  }

  log(category, message, level = 'info') {
    const cat = LOG_CAT[category] || category;
    const entry = { time: Date.now(), cat, category: LOG_CAT_LABEL[cat] || category, message, level };
    this.history.appendLog(entry);
    this.emit('log', entry);
  }

  emitServers() {
    this.emit('servers', this.getServerList());
  }

  emitHistory() {
    this.emit('history', this.getHistoryPayload());
  }

  getHistoryPayload() {
    return { ...this.history.getSummary(), exclusions: this.exclusions.list() };
  }

  getServerList() {
    const s = this.settings.get();
    const candidates = new Set(this.getCandidates().map((c) => c.id));
    return [...this.servers.values()]
      .sort((a, b) => a.playing - b.playing)
      .slice(0, 1000)
      .map((sv) => {
        const ex = this.exclusions.get(sv.id);
        const excluded = this.exclusions.isExcluded(sv.id);
        return {
          ...sv,
          risk: this.risk.assess(sv.id),
          excluded,
          excludeReason: excluded && ex ? REASON_LABEL[ex.reason] || ex.reason : null,
          connState: this.connStates.get(sv.id) || (excluded ? L('除外中', 'Excluded') : L('未接続', 'Not joined')),
          inRange: sv.playing >= s.minPlayers && sv.playing <= s.maxPlayers,
          isCandidate: candidates.has(sv.id),
        };
      });
  }

  getCandidates() {
    const s = this.settings.get();
    const list = [];
    for (const sv of this.servers.values()) {
      if (sv.playing < s.minPlayers || sv.playing > s.maxPlayers) continue;
      if (sv.maxPlayers && sv.playing >= sv.maxPlayers) continue;
      if (this.exclusions.isExcluded(sv.id) || this.triedThisRun.has(sv.id)) continue;
      const risk = this.risk.assess(sv.id);
      if (s.excludeHighRisk && risk.level === 'high') continue;
      const rec = this.risk.getRecord(sv.id);
      const confirmed = !!rec && rec.seenCount >= 2;
      const healthy = sv.fps != null && sv.ping != null;
      const trust = (confirmed ? 0 : UNCONFIRMED_PENALTY) + (healthy ? 0 : NO_HEALTH_PENALTY);
      list.push({ ...sv, risk, confirmed, healthy, trust });
    }
    const pref = s.riskPreference;
    list.sort((a, b) => {
      let d;
      if (pref === 'players') d = a.playing - b.playing || a.trust - b.trust || RISK_RANK[a.risk.level] - RISK_RANK[b.risk.level];
      else if (pref === 'risk') d = RISK_RANK[a.risk.level] + a.trust - (RISK_RANK[b.risk.level] + b.trust) || a.playing - b.playing;
      else d = a.playing + RISK_PENALTY[a.risk.level] + a.trust - (b.playing + RISK_PENALTY[b.risk.level] + b.trust);
      if (d) return d;
      return (a.ping ?? 9999) - (b.ping ?? 9999);
    });
    return list;
  }

  // ---------- 検索 ----------

  async _scan(signal, { maxPages, quiet = false } = {}) {
    const s = this.settings.get();
    const pageLimit = maxPages || s.maxPages;
    const found = new Map();
    let cursor = null;
    let pages = 0;
    let complete = false;
    let maxPlayingSeen = 0;
    while (pages < pageLimit) {
      if (pages > 0) await sleep(s.pageIntervalMs, signal); // API制限に配慮した間隔
      const { servers, nextCursor } = await this.api.fetchServerPage(s.placeId, cursor, signal);
      pages += 1;
      let pageMax = 0;
      for (const sv of servers) {
        pageMax = Math.max(pageMax, sv.playing);
        if (!found.has(sv.id)) found.set(sv.id, sv); // 重複除外
      }
      maxPlayingSeen = Math.max(maxPlayingSeen, pageMax);
      if (!quiet) this.log('サーバー取得', L(`ページ ${pages}: ${servers.length}件取得（累計 ${found.size}件）`, `Page ${pages}: ${servers.length} servers (total ${found.size})`));
      if (!nextCursor) {
        complete = true;
        break;
      }
      cursor = nextCursor;
      // 人数の少ない順に返るため、このページで上限人数を超えたら以降に候補はない
      if (servers.length && pageMax > s.maxPlayers) break;
      // 候補が十分に集まったら API の利用回数を節約するため打ち切る
      const enough = [...found.values()].filter((x) => x.playing >= s.minPlayers && x.playing <= s.maxPlayers).length;
      if (enough >= 50) break;
    }
    const now = Date.now();
    const list = [...found.values()];
    const disappeared = this.risk.observeScan(s.placeId, list, { complete, maxPlayingSeen }, now);
    this.history.recordScan(list, { requests: pages });

    this.servers = new Map(list.map((sv) => [sv.id, { ...sv, lastChecked: now }]));
    let newInSession = 0;
    for (const sv of list) {
      if (!this.sessionSeen.has(sv.id)) {
        this.sessionSeen.add(sv.id);
        newInSession += 1;
      }
    }
    this.state.session.scanned += newInSession;
    this.state.lastScanAt = now;
    if (disappeared.length && !quiet) {
      this.log('サーバー取得', L(`前回まで存在した ${disappeared.length}件のサーバーが一覧から消えました（閉鎖の可能性 → 高リスク判定）`, `${disappeared.length} previously seen servers are gone from the list (possibly closed → marked high risk)`), 'warn');
    }

    // 期限切れの除外を再評価（一覧に残っていて高リスクでないものだけ候補に戻す）
    const { restored } = this.exclusions.reevaluate((id) => found.has(id) && this.risk.assess(id, now).level !== 'high', now);
    if (restored.length) this.log('再検索', L(`除外期限が切れた ${restored.length}件を再評価し、候補に戻しました`, `Re-evaluated ${restored.length} expired exclusions and returned them to candidates`));

    const candidates = this.getCandidates();
    this.state.session.candidates = candidates.length;
    this.emitServers();
    this.emitHistory();
    return { list, complete, pages, candidates };
  }

  // ---------- 公開操作 ----------

  _begin(runner) {
    if (this.busy) return { ok: false, error: L('すでに処理を実行中です。STOP で停止してから操作してください。', 'Already running. Press STOP first.') };
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    this.busy = true;
    this.emit('state', this.getState());
    this.task = (async () => {
      try {
        await runner(ctrl.signal);
      } catch (err) {
        if (isAbort(err)) return; // STOP 済み
        const msg = err && err.message ? err.message : String(err);
        this.log('エラー', msg, 'error');
        this.history.recordError(err && err.name === 'ApiError' ? 'API' : L('システム', 'System'), msg);
        this.setStatus('error', msg);
      } finally {
        if (this.ctrl === ctrl) this.ctrl = null;
        this.busy = false;
        this.pendingConfirm = null;
        this.state.current = null;
        this.emit('state', this.getState());
        this.emitHistory();
      }
    })();
    return { ok: true };
  }

  startReroll() {
    return this._begin((signal) => this._runReroll(signal));
  }

  rescan() {
    return this._begin(async (signal) => {
      this.setStatus('scanning', L('公開サーバーを検索中…', 'Searching public servers…'), { candidate: null });
      this.log('再検索', L('手動で再検索を開始しました', 'Manual search started'));
      const { list, candidates } = await this._scan(signal);
      this.log('人数判定', this._countSummary(list, candidates));
      this.setStatus('idle', L(`検索完了: ${list.length}件中 候補 ${candidates.length}件`, `Search done: ${candidates.length} candidates out of ${list.length} servers`));
    });
  }

  joinServer(serverId) {
    if (!isUuid(serverId)) return { ok: false, error: L('サーバーIDが不正です', 'Invalid server ID') };
    const sv = this.servers.get(serverId);
    if (!sv) return { ok: false, error: L('このサーバーは最新の一覧にありません。再検索してください。', 'This server is not in the latest list. Search again.') };
    if (this.exclusions.isExcluded(serverId)) return { ok: false, error: L('このサーバーは接続不能として除外中です。履歴画面で除外を解除できます。', 'This server is excluded as unjoinable. You can remove it from the exclusion list in HISTORY.') };
    return this._begin(async (signal) => {
      this.triedThisRun = new Set();
      const installed = await this.connection.isRobloxInstalled();
      if (installed === false) throw new Error(L('Roblox Player がインストールされていません（roblox:// が未登録）。', 'Roblox Player is not installed (roblox:// is not registered).'));
      await this._attemptJoin(sv, signal);
    });
  }

  stop() {
    if (!this.busy || !this.ctrl) {
      return { ok: false, error: L('実行中の処理はありません', 'Nothing is running') };
    }
    this.ctrl.abort();
    this.pendingConfirm = null;
    this.log('システム', L('STOP: 処理を停止しました', 'STOP: stopped'), 'warn');
    this.setStatus('stopped', L('停止しました', 'Stopped'), { current: null });
    return { ok: true };
  }

  /** 接続確認中（ログで判定できない場合）のユーザー回答 */
  confirmJoin(answer) {
    if (!this.pendingConfirm) return { ok: false, error: L('確認待ちの接続はありません', 'No join is waiting for confirmation') };
    if (answer !== 'success' && answer !== 'fail') return { ok: false, error: L('不正な回答です', 'Invalid answer') };
    const p = this.pendingConfirm;
    this.pendingConfirm = null;
    p.resolve(answer);
    return { ok: true };
  }

  /** 入室成功後に「実際は入れなかった（Unknown Status 等）」と報告 → 除外して自動で次を探す */
  reportFailure(serverId) {
    if (this.busy) return { ok: false, error: L('処理中です', 'Busy') };
    const last = this.state.lastJoined;
    if (!last || last.serverId !== serverId) return { ok: false, error: L('報告対象のサーバーが見つかりません', 'Server to report was not found') };
    this.history.amendLastAttempt(serverId, 'fail', L('ユーザーが入室失敗を報告（Unknown Status 等）', 'User reported the join failed (Unknown Status etc.)'));
    this.risk.amendConnection(serverId, 'success', 'fail');
    this.state.session.success = Math.max(0, this.state.session.success - 1);
    this._exclude(serverId, last.playingBefore, 'user-reported', L('ユーザーが入室失敗を報告（Unknown Status 等）', 'User reported the join failed (Unknown Status etc.)'), { alreadyRecorded: true });
    this.state.lastJoined = null;
    this.log('再検索', L('失敗報告を受けて次の候補を検索します', 'Searching the next candidate after the failure report'));
    return this.startReroll();
  }

  // ---------- 内部処理 ----------

  _countSummary(list, candidates) {
    const s = this.settings.get();
    // 条件の人数ごとの件数（多すぎる場合は先頭8人分のみ表示）
    const counts = [];
    for (let p = s.minPlayers; p <= s.maxPlayers && counts.length < 8; p += 1) {
      counts.push(`${p}${L('人', 'p')}:${list.filter((sv) => sv.playing === p).length}`);
    }
    const ex = this.exclusions.activeCount();
    return L(
      `取得 ${list.length}件 / ${counts.join(' ')} / ${s.minPlayers}〜${s.maxPlayers}人の接続候補 ${candidates.length}件（除外中 ${ex}件）`,
      `Fetched ${list.length} / ${counts.join(' ')} / ${candidates.length} candidates with ${s.minPlayers}-${s.maxPlayers} players (${ex} excluded)`,
    );
  }

  async _runReroll(signal) {
    const s = this.settings.get();
    this.triedThisRun = new Set();
    this.state.candidate = null;
    this.log('システム', L(`START REROLL（${s.minPlayers}〜${s.maxPlayers}人 / 自動移動${s.autoJoin ? 'ON' : 'OFF'}）`, `START REROLL (${s.minPlayers}-${s.maxPlayers} players / auto-join ${s.autoJoin ? 'ON' : 'OFF'})`));

    if (s.autoJoin) {
      const installed = await this.connection.isRobloxInstalled();
      if (installed === false) throw new Error(L('Roblox Player がインストールされていません（roblox:// が未登録）。Roblox をインストールしてから再実行してください。', 'Roblox Player is not installed (roblox:// is not registered). Install Roblox and try again.'));
    }

    const maxRounds = (s.maxJoinAttempts + 1) * (s.maxScanRounds + 1);
    let rounds = 0;
    let attempts = 0;
    let emptyRounds = 0;
    let reuseNext = false; // 接続失敗直後は検索し直さず、直前の検索結果の次の候補へすぐ切り替える
    for (;;) {
      rounds += 1;
      if (rounds > maxRounds) {
        this.setStatus('stopped', L('安全のため検索回数の上限に達したので停止しました', 'Stopped: reached the safety limit for searches'));
        return;
      }
      let candidates = [];
      const fresh = this.state.lastScanAt && Date.now() - this.state.lastScanAt < 60000;
      if (reuseNext && fresh) {
        // 次の候補が「一覧で残っていることを確認済み」のときだけ再検索を省く
        const next = this.getCandidates();
        if (next.length && next[0].confirmed) candidates = next;
      }
      if (candidates.length) {
        this.log('再検索', L(`検索し直さずに次の候補へすぐ切り替えます（残り ${candidates.length}件）`, `Switching to the next candidate without re-searching (${candidates.length} left)`));
      } else {
        if (rounds > 1) this.log('再検索', L(`再検索します（${rounds}回目）`, `Searching again (round ${rounds})`));
        this.setStatus('scanning', rounds === 1 ? L('公開サーバーを検索中…', 'Searching public servers…') : L('次の候補を再検索中…', 'Searching for the next candidate…'));
        const scan = await this._scan(signal);
        candidates = scan.candidates;
        this.log('人数判定', this._countSummary(scan.list, candidates));
        if (candidates.length && !candidates[0].confirmed) {
          // 1回しか見えていない候補は順番待ち・閉鎖済みのことが多い → 少し待って取り直し、残っているものを選ぶ
          this.log('再検索', L(`候補がまだ一覧で1回しか確認できていないため、${this.confirmWaitMs / 1000}秒後に取り直して残っているサーバーを優先します（順番待ち・閉鎖済みサーバー対策）`, `Top candidates were seen only once; re-checking in ${this.confirmWaitMs / 1000}s and preferring servers that are still listed (avoids queues / closed servers)`));
          this.setStatus('scanning', L('候補が生きているか確認中…', 'Checking that candidates are still alive…'));
          await sleep(this.confirmWaitMs, signal);
          const again = await this._scan(signal, { maxPages: 1, quiet: true });
          candidates = again.candidates;
          const ok = candidates.filter((c) => c.confirmed).length;
          this.log('人数判定', L(`確認後の候補 ${candidates.length}件（うち一覧に残っていたもの ${ok}件）`, `${candidates.length} candidates after re-check (${ok} still listed)`));
        }
      }
      reuseNext = false;

      if (!candidates.length) {
        emptyRounds += 1;
        if (emptyRounds >= s.maxScanRounds) {
          this.setStatus('no-candidates', L(`条件に合うサーバーが見つかりませんでした（${emptyRounds}回検索）。時間をおいて再実行してください。`, `No matching servers found (${emptyRounds} searches). Try again later.`));
          this.log('人数判定', L('候補が見つからないため自動検索を終了しました', 'No candidates found; auto search finished'), 'warn');
          return;
        }
        this.setStatus('waiting', L(`候補なし。${s.retryWaitSec}秒後に再検索します（${emptyRounds}/${s.maxScanRounds}）`, `No candidates. Searching again in ${s.retryWaitSec}s (${emptyRounds}/${s.maxScanRounds})`));
        await sleep(s.retryWaitSec * 1000, signal);
        continue;
      }
      emptyRounds = 0;

      const pick = candidates[0];
      this.log('サーバー選択', L(`${shortId(pick.id)} を選択（${pick.playing}/${pick.maxPlayers}人・閉鎖リスク: ${pick.risk.label}・${pick.confirmed ? '一覧で継続確認済み' : '新規（未確認）'}）`, `Selected ${shortId(pick.id)} (${pick.playing}/${pick.maxPlayers} players, closure risk: ${pick.risk.label}, ${pick.confirmed ? 'confirmed still listed' : 'new (unconfirmed)'})`));

      if (!s.autoJoin) {
        this.setStatus('ready', L(`候補: ${shortId(pick.id)}（${pick.playing}人）。自動移動OFFのため、サーバー一覧から手動で入室してください。`, `Candidate: ${shortId(pick.id)} (${pick.playing} players). Auto-join is OFF, so join it from the SERVERS list.`), {
          candidate: { serverId: pick.id, playing: pick.playing, maxPlayers: pick.maxPlayers, risk: pick.risk.label },
        });
        return;
      }

      attempts += 1;
      const outcome = await this._attemptJoin(pick, signal, { autoReroll: true });
      if (outcome === 'success' || outcome === 'abort-run') return;
      if (outcome === 'crowded' && attempts >= s.maxJoinAttempts) {
        this.setStatus('stopped', L(`接続試行が上限（${s.maxJoinAttempts}回）に達したため、今のサーバーに留まります。`, `Reached the join attempt limit (${s.maxJoinAttempts}); staying in the current server.`), { current: null });
        this.log('システム', L('接続試行の上限に達しました（人数の多いサーバーに入室中）', 'Join attempt limit reached (currently in a busier server)'), 'warn');
        return;
      }
      if (attempts >= s.maxJoinAttempts) {
        this.setStatus('stopped', L(`接続試行が上限（${s.maxJoinAttempts}回）に達したため停止しました。`, `Stopped: reached the join attempt limit (${s.maxJoinAttempts}).`));
        this.log('システム', L('接続試行の上限に達しました', 'Join attempt limit reached'), 'warn');
        return;
      }
      if (outcome === 'crowded') this.setStatus('waiting', L(`人数が多いため、別のサーバーへもう一度リセマラします（試行 ${attempts}/${s.maxJoinAttempts}）`, `Too many players; re-rolling to another server (attempt ${attempts}/${s.maxJoinAttempts})`), { current: null });
      else this.setStatus('waiting', L(`接続失敗。次のサーバーへ切り替えます（試行 ${attempts}/${s.maxJoinAttempts}）`, `Join failed. Switching to the next server (attempt ${attempts}/${s.maxJoinAttempts})`));
      reuseNext = true;
    }
  }

  /** @returns {'success'|'crowded'|'failed'|'abort-run'} */
  async _attemptJoin(sv, signal, { autoReroll = false } = {}) {
    const s = this.settings.get();
    this.triedThisRun.add(sv.id);
    this.connStates.set(sv.id, L('接続中', 'Joining'));
    this.state.current = { serverId: sv.id, playing: sv.playing, maxPlayers: sv.maxPlayers, stage: 'launch', startedAt: Date.now() };
    this.setStatus('connecting', L(`サーバー ${shortId(sv.id)}（${sv.playing}人）へ接続を開始`, `Joining server ${shortId(sv.id)} (${sv.playing} players)`));
    this.log('接続開始', L(`Roblox公式クライアントで ${sv.id} を開きます（入室前 ${sv.playing}人）`, `Opening ${sv.id} in the official Roblox client (${sv.playing} players before joining)`));
    this.emitServers();

    const snapshot = this.connection.snapshotLogs();
    try {
      await this.connection.launch(s.placeId, sv.id);
    } catch (err) {
      const msg = L(`Robloxを起動できませんでした: ${err.message}`, `Could not launch Roblox: ${err.message}`);
      this.connStates.set(sv.id, L('起動失敗', 'Launch failed'));
      this.history.recordAttempt({ serverId: sv.id, placeId: s.placeId, playingBefore: sv.playing, result: 'fail', method: 'launch', detail: msg });
      this.history.recordError(L('接続失敗', 'Join failed'), msg, sv.id);
      this.state.session.fail += 1;
      this.log('接続失敗', msg, 'error');
      this.setStatus('error', msg);
      return 'abort-run';
    }

    this.setStatus('verifying', L('接続確認中…（Robloxの読み込みを監視しています。起動しただけでは成功と判断しません）', 'Verifying… (watching Roblox load; launching alone does not count as success)'));
    let res;
    try {
      res = await this.connection.monitorJoin({
        placeId: s.placeId,
        jobId: sv.id,
        snapshot,
        timeoutMs: s.joinTimeoutSec * 1000,
        queueDetectMs: s.queueDetectSec * 1000,
        signal,
        onProgress: (stage, msg) => {
          if (this.state.current) this.state.current.stage = stage;
          this.log('接続確認', msg);
          this.setStatus('verifying', L(`接続確認中: ${msg}`, `Verifying: ${msg}`));
        },
      });
    } catch (err) {
      if (isAbort(err)) this.connStates.set(sv.id, L('中断', 'Aborted'));
      throw err;
    }

    if (res.status === 'success') {
      const after = await this._verifyAfterJoin(sv, signal, snapshot);
      this.history.recordAttempt({ serverId: sv.id, placeId: s.placeId, playingBefore: sv.playing, playingAfter: after.playing, result: 'success', method: 'log', detail: res.detail });
      this.risk.recordConnection(sv.id, { result: 'success', playingBefore: sv.playing, playingAfter: after.playing });
      this.state.session.success += 1;
      this.connStates.set(sv.id, L('入室成功', 'Joined'));
      this.log('接続成功', L(`${shortId(sv.id)} に入室しました（${res.detail}）`, `Joined ${shortId(sv.id)} (${res.detail})`));
      if (after.note) this.log('人数判定', after.note, after.warn ? 'warn' : 'info');
      const crowded = s.rerollIfCrowded && (after.likelyCrowded || (after.total != null && after.total >= s.crowdedThreshold));
      if (crowded && autoReroll) {
        const why = after.total != null
          ? L(`自分を含めて${after.total}人（${s.crowdedThreshold}人以上）`, `${after.total} players including you (${s.crowdedThreshold}+)`)
          : L('一覧の少人数帯から消えた（満員・人数増加の可能性）', 'gone from the low-population part of the list (likely full or busier)');
        this.exclusions.exclude(sv.id, { placeId: s.placeId, reason: 'crowded', error: why });
        this.history.recordExclusion();
        this.connStates.set(sv.id, L('人数超過 → 再リセマラ', 'Too many players → re-roll'));
        this.log('人数判定', L(`${shortId(sv.id)} は${why}のため、自動でもう一度リセマラします`, `${shortId(sv.id)}: ${why}, so re-rolling automatically`), 'warn');
        this.emitServers();
        this.emitHistory();
        return 'crowded';
      }
      if (crowded) this.log('人数判定', L(`入室したサーバーの人数が設定（${s.crowdedThreshold}人以上）を超えています`, `This server has more players than your limit (${s.crowdedThreshold}+)`), 'warn');
      this.setStatus('success', L(`入室成功: ${shortId(sv.id)}（入室前 ${sv.playing}人${after.playing != null ? ` / 現在の一覧上 ${after.playing}人` : ''}）`, `Joined: ${shortId(sv.id)} (${sv.playing} players before joining${after.playing != null ? ` / ${after.playing} now in the list` : ''})`), {
        lastJoined: { serverId: sv.id, playingBefore: sv.playing, playingAfter: after.playing, time: Date.now() },
        current: null,
      });
      this.emitServers();
      return 'success';
    }

    if (res.status === 'launch-failed') {
      this.connStates.set(sv.id, L('起動失敗', 'Launch failed'));
      this.history.recordAttempt({ serverId: sv.id, placeId: s.placeId, playingBefore: sv.playing, result: 'fail', method: 'log', detail: res.detail });
      this.history.recordError(L('接続失敗', 'Join failed'), res.detail, sv.id);
      this.state.session.fail += 1;
      this.log('接続失敗', res.detail, 'error');
      this.setStatus('error', res.detail);
      return 'abort-run';
    }

    if (res.status === 'unknown') {
      // ログで確認できない → 成功扱いにせず、ユーザーに確認してもらう
      this.history.recordAttempt({ serverId: sv.id, placeId: s.placeId, playingBefore: sv.playing, result: 'unknown', method: 'timeout', detail: res.detail });
      this.risk.recordConnection(sv.id, { result: 'unknown', playingBefore: sv.playing });
      this.connStates.set(sv.id, L('接続確認中', 'Verifying'));
      this.log('接続確認', L(`接続状態を確認できません: ${res.detail}`, `Cannot verify the connection: ${res.detail}`), 'warn');
      this.setStatus('awaiting-confirm', L('接続確認中: Robloxの画面を確認し、ゲームに入れたかどうかを選択してください。', 'Verifying: check the Roblox window and choose whether you got into the game.'));
      const answer = await this._waitUserConfirm(sv.id, signal);
      if (answer === 'success') {
        this.history.amendLastAttempt(sv.id, 'success', L('ユーザーが入室を確認', 'User confirmed the join'));
        this.risk.amendConnection(sv.id, 'unknown', 'success');
        this.state.session.success += 1;
        this.connStates.set(sv.id, L('入室成功（ユーザー確認）', 'Joined (user confirmed)'));
        this.log('接続成功', L(`${shortId(sv.id)} への入室をユーザーが確認しました`, `User confirmed joining ${shortId(sv.id)}`));
        this.setStatus('success', L(`入室成功（ユーザー確認）: ${shortId(sv.id)}`, `Joined (user confirmed): ${shortId(sv.id)}`), {
          lastJoined: { serverId: sv.id, playingBefore: sv.playing, playingAfter: null, time: Date.now() },
          current: null,
        });
        this.emitServers();
        return 'success';
      }
      this.history.amendLastAttempt(sv.id, 'fail', L('ユーザーが入室失敗を報告', 'User reported the join failed'));
      this.risk.amendConnection(sv.id, 'unknown', 'fail');
      this._exclude(sv.id, sv.playing, 'user-reported', L('ユーザーが入室失敗を報告（Unknown Status 等）', 'User reported the join failed (Unknown Status etc.)'), { alreadyRecorded: true });
      return 'failed';
    }

    // failed
    this._exclude(sv.id, sv.playing, res.reason, res.detail, { evidence: res.evidence });
    return 'failed';
  }

  /** 接続失敗の記録と一時除外 */
  _exclude(serverId, playingBefore, reason, detail, { evidence = [], alreadyRecorded = false } = {}) {
    const s = this.settings.get();
    const label = REASON_LABEL[reason] || reason;
    if (!alreadyRecorded) {
      this.history.recordAttempt({ serverId, placeId: s.placeId, playingBefore, result: 'fail', method: 'log', detail: `${label}: ${detail}` });
      this.risk.recordConnection(serverId, { result: 'fail', error: `${label}: ${detail}`, playingBefore });
    }
    const entry = this.exclusions.exclude(serverId, { placeId: s.placeId, reason, error: detail });
    this.history.recordExclusion();
    this.history.recordError(L('接続失敗', 'Join failed'), `${label}: ${detail}`, serverId);
    this.state.session.fail += 1;
    this.state.session.excluded += 1;
    this.connStates.set(serverId, L(`失敗（${label}）`, `Failed (${label})`));
    this.log('接続失敗', `${shortId(serverId)}: ${label} — ${detail}`, 'error');
    for (const line of evidence.slice(-3)) this.log('接続失敗', `  log: ${line}`, 'debug');
    const mins = Math.round((entry.until - Date.now()) / 60000);
    this.log('接続失敗', L(`${shortId(serverId)} を除外リストに登録（${mins}分間・失敗${entry.failCount}回）。同じサーバーには再接続しません。`, `Added ${shortId(serverId)} to the exclusion list (${mins} min, ${entry.failCount} failures). It will not be rejoined.`), 'warn');
    this.emitServers();
    this.emitHistory();
  }

  _waitUserConfirm(serverId, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortError());
      const onAbort = () => {
        this.pendingConfirm = null;
        reject(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pendingConfirm = {
        serverId,
        resolve: (answer) => {
          signal.removeEventListener('abort', onAbort);
          resolve(answer);
        },
      };
      this.emit('state', this.getState());
    });
  }

  /** 入室後に一覧を再取得して人数を確認（APIの反映には遅延があるため参考値） */
  /**
   * 入室後の人数を公開サーバー一覧で確認する（一覧の値は数十秒遅れることがあるため推定値）。
   * 戻り値 others: 自分以外のプレイヤー数（推定） / likelyCrowded: 少人数帯から消えた
   */
  async _verifyAfterJoin(sv, signal, snapshot = null) {
    const s = this.settings.get();
    const need = s.crowdedThreshold; // 自分を含めた人数
    // 1) Robloxのログから実際にサーバー内にいるプレイヤーを数える（対応ゲームのみ・最も正確）
    if (typeof this.connection.countPlayers === 'function') {
      try {
        const r = await this.connection.countPlayers({ jobId: sv.id, snapshot, windowMs: s.afterJoinCheckSec * 1000, maxWaitMs: s.afterJoinCheckSec * 1000 + 25000, signal });
        if (r && r.supported) {
          return { playing: r.count, total: r.count, source: 'log', note: L(`入室後の人数（Robloxログで検出）: 自分を含めて${r.count}人`, `Players after joining (detected in Roblox log): ${r.count} including you`), warn: r.count >= need };
        }
      } catch (err) {
        if (isAbort(err)) throw err;
      }
    }
    // 2) ログで数えられないゲームは公開サーバー一覧で確認（数十秒遅れることがある推定値）
    try {
      await sleep(s.afterJoinCheckSec * 1000, signal);
      let cursor = null;
      let found = null;
      let covered = false;
      let pages = 0;
      const list = new Map();
      while (pages < Math.max(2, Math.min(4, s.maxPages))) {
        if (pages > 0) await sleep(s.pageIntervalMs, signal);
        const { servers, nextCursor } = await this.api.fetchServerPage(s.placeId, cursor, signal);
        pages += 1;
        for (const x of servers) if (!list.has(x.id)) list.set(x.id, x);
        found = servers.find((x) => x.id === sv.id) || null;
        if (found) break;
        if (!nextCursor) { covered = true; break; }
        // 人数の少ない順に返るので、need人を超えるサーバーが出たら、それ以下の人数帯はすべて確認済み
        if (servers.some((x) => x.playing > need)) { covered = true; break; }
        cursor = nextCursor;
      }
      const now = Date.now();
      this.servers = new Map([...list.values()].map((x) => [x.id, { ...x, lastChecked: now }]));
      this.state.lastScanAt = now;

      if (!found) {
        if (covered) {
          return { playing: null, total: null, likelyCrowded: true, warn: true, note: L(`入室後の人数: 一覧の${need}人以下の範囲に見つかりません（満員・人数増加の可能性）`, `Players after joining: not found among servers with ${need} or fewer players (likely full or busier)`) };
        }
        return { playing: null, total: null, note: L('入室後の人数: 一覧で確認できませんでした（反映遅延の可能性）', 'Players after joining: not found in the list (it may be delayed)') };
      }
      // 一覧に自分がまだ反映されていなければ1人足す
      const total = Math.max(found.playing, sv.playing + 1);
      let warn = false;
      let note = L(`入室後の人数（一覧上・推定）: 自分を含めて約${total}人`, `Players after joining (list value, estimate): about ${total} including you`);
      if (found.playing > sv.playing + 1) {
        warn = true;
        this.risk.recordMismatch(sv.id);
        note += L(' ※入室前の人数から想定以上に増えました', ' * more than expected since before joining');
      }
      return { playing: found.playing, total, note, warn };
    } catch (err) {
      if (isAbort(err)) throw err;
      return { playing: null, total: null, note: L(`入室後の人数確認に失敗: ${err.message}`, `Failed to check players after joining: ${err.message}`), warn: true };
    }
  }
}

module.exports = { RerollController, STATUS_LABEL };
