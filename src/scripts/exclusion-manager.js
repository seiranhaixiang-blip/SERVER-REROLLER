'use strict';

const path = require('path');
const { JsonStore } = require('./json-store');

const MAX_ENTRIES = 2000;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const KEEP_EXPIRED_MS = 3 * 24 * 60 * 60 * 1000;

/** 閉鎖・消失系の理由は長めに除外する */
const CLOSED_REASONS = new Set(['closed', 'disappeared', 'invalid']);

const { L, labelMap } = require('./i18n');

const REASON_LABEL = labelMap({
  closed: ['サーバー閉鎖', 'Server closed'],
  disappeared: ['一覧から消失', 'Gone from server list'],
  invalid: ['サーバーIDが無効', 'Invalid server ID'],
  rejected: ['接続拒否', 'Connection rejected'],
  queue: ['順番待ち / Unknown Status / サーバー利用不可（読み込み画面で停止）', 'Queue / Unknown Status / server unavailable (stuck on loading screen)'],
  'loading-timeout': ['読み込み画面から進まない', 'Stuck on loading screen'],
  'unknown-status': ['異常な接続状態 (Unknown Status 等)', 'Abnormal connection state (Unknown Status etc.)'],
  'wrong-server': ['別サーバーに接続された', 'Joined a different server'],
  disconnected: ['接続直後に切断', 'Disconnected right after joining'],
  'user-reported': ['ユーザーが失敗を報告', 'Reported as failed by user'],
  'launch-failed': ['Robloxの起動に失敗', 'Roblox failed to launch'],
  crowded: ['入室後の人数が多い', 'Too many players after joining'],
});

/**
 * 一時的な除外リスト（閉鎖・接続不能サーバー）。
 * - 除外中のサーバーは候補から外し、再接続しない
 * - 期限切れの後は「再評価」対象となり、公開一覧に残っていてリスクが高くない場合のみ候補に戻る
 * - 除外履歴（ID・日時・理由・エラー・再試行回数）を JSON に保存
 */
class ExclusionManager {
  constructor(dataDir, { onWarn, getBaseMinutes } = {}) {
    this.getBaseMinutes = getBaseMinutes || (() => 30);
    this.store = new JsonStore(path.join(dataDir, 'exclusions.json'), () => ({ schema: 1, entries: {} }), { onWarn });
    const loaded = this.store.load();
    this.entries = loaded && loaded.entries && typeof loaded.entries === 'object' ? loaded.entries : {};
    this.prune();
  }

  /** 除外期間：基本値 × 2^(失敗回数-1)。閉鎖系は最低 6 時間。上限 24 時間。 */
  _durationMs(reason, failCount) {
    const base = this.getBaseMinutes() * 60 * 1000;
    let ms = base * 2 ** Math.max(0, failCount - 1);
    if (CLOSED_REASONS.has(reason)) ms = Math.max(ms, 6 * 60 * 60 * 1000);
    return Math.min(MAX_DURATION_MS, ms);
  }

  exclude(serverId, { placeId = null, reason, error = null }, now = Date.now()) {
    let e = this.entries[serverId];
    if (!e) {
      e = { serverId, placeId, firstExcludedAt: now, excludedAt: now, until: now, reason, error: null, retryCount: 0, failCount: 0, events: [] };
      this.entries[serverId] = e;
    } else if (e.until > now || e.reevaluated) {
      // 期限切れ後の再評価で候補に戻ったサーバーに再び接続した = 再試行
      e.retryCount += 1;
    }
    e.failCount += 1;
    e.placeId = placeId || e.placeId;
    e.excludedAt = now;
    e.reason = reason;
    e.error = error ? String(error).slice(0, 400) : null;
    e.until = now + this._durationMs(reason, e.failCount);
    e.reevaluated = false;
    e.events.push({ t: now, reason, error: e.error });
    if (e.events.length > 10) e.events.splice(0, e.events.length - 10);
    this.save();
    return { ...e };
  }

  /** 現在除外中か（期限内） */
  isExcluded(serverId, now = Date.now()) {
    const e = this.entries[serverId];
    return !!e && e.until > now;
  }

  get(serverId) {
    return this.entries[serverId] ? { ...this.entries[serverId] } : null;
  }

  /**
   * 期限切れの除外を再評価する。
   * isStillValid(serverId) が true（公開一覧に残っている・高リスクでない）なら候補に戻す。
   * 戻り値: { restored: [], kept: [] }
   */
  reevaluate(isStillValid, now = Date.now()) {
    const restored = [];
    const kept = [];
    for (const e of Object.values(this.entries)) {
      if (e.until > now || e.reevaluated) continue;
      if (isStillValid(e.serverId)) {
        e.reevaluated = true;
        restored.push(e.serverId);
      } else {
        // まだ一覧に存在しない等 → 除外を延長
        e.until = now + this._durationMs(e.reason, e.failCount);
        kept.push(e.serverId);
      }
    }
    if (restored.length || kept.length) this.save();
    return { restored, kept };
  }

  remove(serverId) {
    if (!this.entries[serverId]) return false;
    delete this.entries[serverId];
    this.save();
    return true;
  }

  clear() {
    this.entries = {};
    this.store.save({ schema: 1, entries: this.entries });
  }

  list(now = Date.now()) {
    return Object.values(this.entries)
      .map((e) => ({
        ...e,
        events: undefined,
        reasonLabel: REASON_LABEL[e.reason] || e.reason,
        active: e.until > now,
        status: e.until > now ? L('除外中', 'Excluded') : e.reevaluated ? L('再評価済み（候補に復帰）', 'Re-evaluated (back in candidates)') : L('期限切れ（再評価待ち）', 'Expired (awaiting re-evaluation)'),
      }))
      .sort((a, b) => b.excludedAt - a.excludedAt);
  }

  activeCount(now = Date.now()) {
    return Object.values(this.entries).filter((e) => e.until > now).length;
  }

  prune(now = Date.now()) {
    for (const e of Object.values(this.entries)) {
      if (e.until < now - KEEP_EXPIRED_MS) delete this.entries[e.serverId];
    }
    const all = Object.values(this.entries);
    if (all.length > MAX_ENTRIES) {
      all.sort((a, b) => a.excludedAt - b.excludedAt);
      for (const e of all.slice(0, all.length - MAX_ENTRIES)) delete this.entries[e.serverId];
    }
  }

  save() {
    this.store.saveSoon(() => ({ schema: 1, entries: this.entries }), 800);
  }

  flush() {
    this.prune();
    this.store.save({ schema: 1, entries: this.entries });
  }
}

module.exports = { ExclusionManager, REASON_LABEL };
