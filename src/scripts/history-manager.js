'use strict';

const fs = require('fs');
const path = require('path');
const { JsonStore } = require('./json-store');

const MAX_ATTEMPTS = 500;
const MAX_ERRORS = 300;
const MAX_SEEN_IDS = 20000;

function emptyHistory() {
  return {
    schema: 1,
    stats: {
      scans: 0,
      apiRequests: 0,
      rateLimited: 0,
      serversScanned: 0, // ユニークなサーバー数
      found: { 1: 0, 2: 0, 3: 0 }, // 入室前人数ごとのユニーク発見数
      joinSuccess: 0,
      joinFail: 0,
      joinUnknown: 0,
      excluded: 0,
      firstUsedAt: Date.now(),
    },
    seenIds: {}, // id -> 発見済み人数のビットフラグ
    attempts: [],
    errors: [],
  };
}

/** 検索・接続の履歴と統計を JSON で永続化する */
class HistoryManager {
  constructor(dataDir, { onWarn, getSaveLogs } = {}) {
    this.logsDir = path.join(dataDir, 'logs');
    this.getSaveLogs = getSaveLogs || (() => true);
    this.onWarn = onWarn || (() => {});
    this.store = new JsonStore(path.join(dataDir, 'history.json'), emptyHistory, { onWarn });
    const loaded = this.store.load() || {};
    const base = emptyHistory();
    this.data = {
      schema: 1,
      stats: { ...base.stats, ...loaded.stats, found: { ...base.stats.found, ...(loaded.stats && loaded.stats.found) } },
      seenIds: loaded.seenIds && typeof loaded.seenIds === 'object' ? loaded.seenIds : {},
      attempts: Array.isArray(loaded.attempts) ? loaded.attempts : [],
      errors: Array.isArray(loaded.errors) ? loaded.errors : [],
    };
  }

  _save() {
    this.store.saveSoon(() => this.data, 1000);
  }

  recordScan(servers, { requests = 0 } = {}) {
    const st = this.data.stats;
    st.scans += 1;
    st.apiRequests += requests;
    let newCount = 0;
    for (const s of servers) {
      let flags = this.data.seenIds[s.id];
      if (flags === undefined) {
        flags = 0;
        st.serversScanned += 1;
        newCount += 1;
      }
      if (s.playing >= 1 && s.playing <= 3) {
        const bit = 1 << s.playing;
        if (!(flags & bit)) {
          st.found[s.playing] = (st.found[s.playing] || 0) + 1;
          flags |= bit;
        }
      }
      this.data.seenIds[s.id] = flags;
    }
    const ids = Object.keys(this.data.seenIds);
    if (ids.length > MAX_SEEN_IDS) {
      for (const id of ids.slice(0, ids.length - MAX_SEEN_IDS)) delete this.data.seenIds[id];
    }
    this._save();
    return newCount;
  }

  recordRateLimit() {
    this.data.stats.rateLimited += 1;
    this._save();
  }

  recordExclusion() {
    this.data.stats.excluded += 1;
    this._save();
  }

  recordAttempt(attempt) {
    const entry = {
      time: Date.now(),
      serverId: attempt.serverId,
      placeId: attempt.placeId,
      playingBefore: attempt.playingBefore,
      playingAfter: attempt.playingAfter ?? null,
      result: attempt.result, // success | fail | unknown
      method: attempt.method || null, // log | user | timeout
      detail: attempt.detail ? String(attempt.detail).slice(0, 400) : null,
    };
    const st = this.data.stats;
    if (entry.result === 'success') st.joinSuccess += 1;
    else if (entry.result === 'unknown') st.joinUnknown += 1;
    else st.joinFail += 1;
    this.data.attempts.push(entry);
    if (this.data.attempts.length > MAX_ATTEMPTS) this.data.attempts.splice(0, this.data.attempts.length - MAX_ATTEMPTS);
    this._save();
    return entry;
  }

  /** 直近の試行の結果を訂正する（ユーザー確認・失敗報告） */
  amendLastAttempt(serverId, result, detail) {
    for (let i = this.data.attempts.length - 1; i >= 0; i -= 1) {
      const a = this.data.attempts[i];
      if (a.serverId !== serverId) continue;
      if (a.result === result) return a;
      const st = this.data.stats;
      const key = { success: 'joinSuccess', fail: 'joinFail', unknown: 'joinUnknown' };
      st[key[a.result]] = Math.max(0, st[key[a.result]] - 1);
      st[key[result]] += 1;
      const prev = a.result;
      a.result = result;
      a.method = 'user';
      if (detail) a.detail = String(detail).slice(0, 400);
      this._save();
      return { ...a, previous: prev };
    }
    return null;
  }

  recordError(category, message, serverId = null) {
    this.data.errors.push({ time: Date.now(), category, message: String(message).slice(0, 500), serverId });
    if (this.data.errors.length > MAX_ERRORS) this.data.errors.splice(0, this.data.errors.length - MAX_ERRORS);
    this._save();
  }

  getSummary() {
    return {
      stats: JSON.parse(JSON.stringify(this.data.stats)),
      attempts: this.data.attempts.slice(-200).reverse(),
      errors: this.data.errors.slice(-200).reverse(),
    };
  }

  clear() {
    this.data = emptyHistory();
    this.store.save(this.data);
  }

  flush() {
    try {
      this.store.flush();
    } catch (err) {
      this.onWarn(require('./i18n').L(`履歴の保存に失敗しました: ${err.message}`, `Failed to save history: ${err.message}`));
    }
  }

  /** ログをファイルに保存（設定で ON の場合） */
  appendLog(entry) {
    if (!this.getSaveLogs()) return;
    try {
      fs.mkdirSync(this.logsDir, { recursive: true });
      const d = new Date(entry.time);
      const pad = (n) => String(n).padStart(2, '0');
      const file = path.join(this.logsDir, `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`);
      fs.appendFileSync(file, `${d.toISOString()} [${entry.level}] [${entry.category}] ${entry.message}\n`, 'utf8');
    } catch {
      /* ログ保存の失敗でアプリを止めない */
    }
  }
}

module.exports = { HistoryManager };
