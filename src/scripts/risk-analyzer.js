'use strict';

const path = require('path');
const { JsonStore } = require('./json-store');

const MAX_RECORDS = 3000;
const RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_MS = 10 * 60 * 1000;
const TRACK_WINDOW_MS = 30 * 60 * 1000;

const { L, labelMap } = require('./i18n');

const LEVEL_LABEL = labelMap({
  low: ['低リスク', 'Low'],
  medium: ['中リスク', 'Medium'],
  high: ['高リスク', 'High'],
  unknown: ['判定不能', 'Unknown'],
});

/**
 * 閉鎖サーバー予測（推定）。
 * Roblox はサーバーの閉鎖予定を公開していないため、このアプリが観測した履歴
 * （一覧からの消失・接続失敗/成功・人数の推移・人数不一致・最終確認からの経過時間）
 * だけを根拠にスコアを計算する。根拠が不足する場合は「データ不足（判定不能）」を返す。
 */
class RiskAnalyzer {
  constructor(dataDir, { onWarn } = {}) {
    this.store = new JsonStore(path.join(dataDir, 'servers.json'), () => ({ schema: 1, records: {} }), { onWarn });
    const loaded = this.store.load();
    this.records = loaded && loaded.records && typeof loaded.records === 'object' ? loaded.records : {};
    this.prune();
  }

  _get(id) {
    let rec = this.records[id];
    if (!rec) {
      rec = {
        id,
        placeId: null,
        firstSeen: null,
        lastSeen: null,
        seenCount: 0,
        listed: true,
        missingCount: 0,
        lastMissingAt: null,
        reappearCount: 0,
        lastPlaying: null,
        maxPlayers: null,
        history: [],
        connectSuccess: 0,
        connectFail: 0,
        connectUnknown: 0,
        mismatchCount: 0,
        lastError: null,
        connections: [],
      };
      this.records[id] = rec;
    }
    return rec;
  }

  /**
   * 1回の検索結果を反映する。
   * coverage.complete: 最終ページまで取得したか
   * coverage.maxPlayingSeen: 今回取得できた範囲の最大人数（人数昇順で取得しているので、これ未満の人数帯は網羅済み）
   * 戻り値: 一覧から消えたと判断したサーバーIDの配列
   */
  observeScan(placeId, servers, coverage, now = Date.now()) {
    const seen = new Set();
    for (const s of servers) {
      seen.add(s.id);
      const rec = this._get(s.id);
      rec.placeId = String(placeId);
      if (!rec.firstSeen) rec.firstSeen = now;
      if (rec.listed === false) rec.reappearCount += 1;
      rec.listed = true;
      rec.lastSeen = now;
      rec.seenCount += 1;
      rec.lastPlaying = s.playing;
      rec.maxPlayers = s.maxPlayers;
      rec.history.push({ t: now, p: s.playing });
      if (rec.history.length > 12) rec.history.splice(0, rec.history.length - 12);
    }
    const disappeared = [];
    for (const rec of Object.values(this.records)) {
      if (seen.has(rec.id) || rec.placeId !== String(placeId) || rec.listed === false) continue;
      if (!rec.lastSeen || now - rec.lastSeen > TRACK_WINDOW_MS) continue;
      const covered = coverage.complete || (rec.lastPlaying != null && rec.lastPlaying < coverage.maxPlayingSeen);
      if (!covered) continue;
      rec.listed = false;
      rec.missingCount += 1;
      rec.lastMissingAt = now;
      disappeared.push(rec.id);
    }
    this.save();
    return disappeared;
  }

  recordConnection(id, { result, error, playingBefore, playingAfter }, now = Date.now()) {
    const rec = this._get(id);
    if (result === 'success') rec.connectSuccess += 1;
    else if (result === 'unknown') rec.connectUnknown += 1;
    else rec.connectFail += 1;
    if (error) rec.lastError = String(error).slice(0, 300);
    rec.connections.push({ t: now, result, error: error ? String(error).slice(0, 300) : null, playingBefore, playingAfter });
    if (rec.connections.length > 20) rec.connections.splice(0, rec.connections.length - 20);
    this.save();
  }

  /** ユーザー確認などで結果が訂正されたとき */
  amendConnection(id, from, to) {
    const rec = this.records[id];
    if (!rec) return;
    const dec = { success: 'connectSuccess', fail: 'connectFail', unknown: 'connectUnknown' };
    if (dec[from]) rec[dec[from]] = Math.max(0, rec[dec[from]] - 1);
    if (dec[to]) rec[dec[to]] += 1;
    this.save();
  }

  recordMismatch(id) {
    this._get(id).mismatchCount += 1;
    this.save();
  }

  getRecord(id) {
    return this.records[id] || null;
  }

  assess(id, now = Date.now()) {
    const rec = this.records[id];
    if (!rec) return this._result('unknown', 0, [L('観測履歴なし', 'No observation history')], true);
    if (rec.listed === false) {
      return this._result('high', 9, [L('公開サーバー一覧から消えています（閉鎖済みの可能性大）', 'Gone from the public server list (very likely closed)')], false);
    }

    const reasons = [];
    let score = 0;
    const attempts = rec.connectSuccess + rec.connectFail;
    if (rec.missingCount > 0) {
      score += 3 * rec.missingCount;
      reasons.push(L(`一覧から一時的に消失 ${rec.missingCount}回`, `Temporarily missing from list ${rec.missingCount}x`));
    }
    if (rec.connectFail > 0) {
      score += 3 * rec.connectFail;
      reasons.push(L(`接続失敗 ${rec.connectFail}回`, `Join failed ${rec.connectFail}x`));
    }
    if (rec.connectSuccess > 0) {
      score -= 2 * rec.connectSuccess;
      reasons.push(L(`接続成功 ${rec.connectSuccess}回`, `Joined successfully ${rec.connectSuccess}x`));
    }
    if (rec.mismatchCount > 0) {
      score += rec.mismatchCount;
      reasons.push(L(`人数情報の不一致 ${rec.mismatchCount}回`, `Player count mismatch ${rec.mismatchCount}x`));
    }
    if (rec.lastSeen && now - rec.lastSeen > STALE_MS) {
      score += 2;
      reasons.push(L(`最終確認から${Math.round((now - rec.lastSeen) / 60000)}分経過`, `Last seen ${Math.round((now - rec.lastSeen) / 60000)} min ago`));
    }
    const h = rec.history;
    if (h.length >= 3) {
      const first = h[0].p;
      const last = h[h.length - 1].p;
      if (last < first) {
        score += 1;
        reasons.push(L(`人数が減少傾向 (${first}→${last}人)`, `Players decreasing (${first}→${last})`));
      } else {
        reasons.push(L(`人数が安定/増加 (${first}→${last}人)`, `Players stable/increasing (${first}→${last})`));
      }
    }
    if (rec.lastPlaying === 1) {
      score += 1;
      reasons.push(L('1人サーバー（その1人が抜けると閉鎖されます）', '1-player server (closes when that player leaves)'));
    }

    const evidence = rec.seenCount + attempts * 2 + rec.missingCount * 2;
    if (evidence < 3) {
      reasons.unshift(L(`データ不足（観測${rec.seenCount}回）`, `Not enough data (seen ${rec.seenCount}x)`));
      return this._result('unknown', score, reasons, true);
    }
    const level = score <= 1 ? 'low' : score <= 3 ? 'medium' : 'high';
    return this._result(level, score, reasons, false);
  }

  _result(level, score, reasons, insufficient) {
    return { level, label: insufficient ? L('データ不足', 'Not enough data') : LEVEL_LABEL[level], score, reasons, insufficient };
  }

  prune(now = Date.now()) {
    for (const rec of Object.values(this.records)) {
      const last = Math.max(rec.lastSeen || 0, rec.lastMissingAt || 0);
      if (now - last > RECORD_TTL_MS) delete this.records[rec.id];
    }
    const remaining = Object.values(this.records);
    if (remaining.length > MAX_RECORDS) {
      remaining.sort((a, b) => (a.lastSeen || 0) - (b.lastSeen || 0));
      for (const rec of remaining.slice(0, remaining.length - MAX_RECORDS)) delete this.records[rec.id];
    }
  }

  save() {
    this.store.saveSoon(() => ({ schema: 1, records: this.records }), 1500);
  }

  flush() {
    this.prune();
    this.store.save({ schema: 1, records: this.records });
  }

  clear() {
    this.records = {};
    this.store.save({ schema: 1, records: this.records });
  }

  count() {
    return Object.keys(this.records).length;
  }
}

module.exports = { RiskAnalyzer, LEVEL_LABEL };
