'use strict';

const { L } = require('./i18n');

const { sleep, abortError, isUuid } = require('./utils');

const USER_AGENT = 'SERVER-REROLLER/1.0 (+desktop)';

class ApiError extends Error {
  constructor(message, { status = 0, kind = 'http' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.kind = kind; // http | rate-limit | timeout | network | server | parse
  }
}

function parseRetryAfter(value) {
  if (!value) return null;
  const sec = Number(value);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(120000, sec * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.min(120000, Math.max(0, date - Date.now()));
  return null;
}

/**
 * Roblox 公式 Web API クライアント（認証不要の公開エンドポイントのみ使用）。
 * タイムアウト、HTTP 429（Retry-After 準拠＋指数バックオフ）、5xx・ネットワーク障害のリトライに対応。
 */
class ServerApi {
  constructor({ timeoutMs = 10000, maxRetries = 3, maxRateLimitRetries = 5, onEvent, fetchImpl } = {}) {
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.maxRateLimitRetries = maxRateLimitRetries;
    this.onEvent = onEvent || (() => {});
    this.fetch = fetchImpl || globalThis.fetch;
    // エンドポイント種別ごとのレート制限状態（x-ratelimit-* ヘッダーから更新）
    this.rate = new Map();
  }

  static bucketOf(url) {
    try {
      const u = new URL(url);
      return u.hostname + (u.pathname.includes('/servers/') ? ':servers' : '');
    } catch {
      return 'default';
    }
  }

  /** Roblox が返す x-ratelimit-remaining / x-ratelimit-reset(秒) を記録する */
  _updateRate(bucket, headers) {
    if (!headers) return;
    const remaining = Number.parseInt(headers.get('x-ratelimit-remaining'), 10);
    const reset = Number.parseFloat(headers.get('x-ratelimit-reset'));
    if (!Number.isFinite(remaining) || !Number.isFinite(reset)) return;
    this.rate.set(bucket, { remaining, resetAt: Date.now() + Math.min(120, Math.max(0, reset)) * 1000 });
  }

  /** 残りリクエスト数が 0 ならリセットまで待つ（429 を未然に防ぐ） */
  async _throttle(bucket, signal) {
    const st = this.rate.get(bucket);
    if (!st || st.remaining > 0) return;
    const waitMs = st.resetAt - Date.now() + 500;
    if (waitMs <= 0) return;
    this.onEvent('throttle', { message: L(`APIのリクエスト上限に達したため ${Math.ceil(waitMs / 1000)}秒待機します（Robloxの制限に準拠）`, `API request limit reached; waiting ${Math.ceil(waitMs / 1000)}s (following Roblox rate limits)`), waitMs });
    await sleep(waitMs, signal);
    this.rate.delete(bucket);
  }

  async getJson(url, signal) {
    const bucket = ServerApi.bucketOf(url);
    let attempt = 0;
    let rateAttempt = 0;
    for (;;) {
      if (signal && signal.aborted) throw abortError();
      await this._throttle(bucket, signal);
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, this.timeoutMs);

      let status = 0;
      let text = '';
      let headers = null;
      try {
        const res = await this.fetch(url, {
          signal: ctrl.signal,
          headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        });
        status = res.status;
        headers = res.headers;
        this._updateRate(bucket, headers);
        text = await res.text();
      } catch (err) {
        if (signal && signal.aborted) throw abortError();
        const kind = timedOut ? 'timeout' : 'network';
        const msg = timedOut
          ? L(`APIタイムアウト (${Math.round(this.timeoutMs / 1000)}秒)`, `API timeout (${Math.round(this.timeoutMs / 1000)}s)`)
          : L(`ネットワークエラー: ${(err.cause && err.cause.code) || err.message}`, `Network error: ${(err.cause && err.cause.code) || err.message}`);
        if (attempt >= this.maxRetries) throw new ApiError(msg, { kind });
        attempt += 1;
        const waitMs = 2000 * 2 ** (attempt - 1);
        this.onEvent('retry', { message: L(`${msg} → ${waitMs / 1000}秒後に再試行 (${attempt}/${this.maxRetries})`, `${msg} → retrying in ${waitMs / 1000}s (${attempt}/${this.maxRetries})`), waitMs });
        await sleep(waitMs, signal);
        continue;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }

      if (status >= 200 && status < 300) {
        try {
          return JSON.parse(text);
        } catch {
          throw new ApiError(L('APIレスポンスのJSONが不正です', 'Invalid JSON in API response'), { status, kind: 'parse' });
        }
      }

      if (status === 429) {
        if (rateAttempt >= this.maxRateLimitRetries) {
          throw new ApiError(L('APIのアクセス制限 (HTTP 429) が続いています。しばらく待ってから再検索してください。', 'The API keeps returning HTTP 429 (rate limited). Wait a while and search again.'), { status, kind: 'rate-limit' });
        }
        rateAttempt += 1;
        const retryAfter = parseRetryAfter(headers && headers.get('retry-after'));
        const reset = Number.parseFloat(headers && headers.get('x-ratelimit-reset'));
        let waitMs;
        if (retryAfter != null) waitMs = Math.max(1000, retryAfter);
        else if (Number.isFinite(reset) && reset > 0) waitMs = Math.min(65000, reset * 1000 + 1000);
        else waitMs = Math.min(65000, 10000 * 2 ** (rateAttempt - 1));
        this.rate.delete(bucket);
        this.onEvent('rate-limited', { message: L(`HTTP 429 (アクセス制限) → ${Math.round(waitMs / 1000)}秒待機して再試行 (${rateAttempt}/${this.maxRateLimitRetries})`, `HTTP 429 (rate limited) → waiting ${Math.round(waitMs / 1000)}s and retrying (${rateAttempt}/${this.maxRateLimitRetries})`), waitMs });
        await sleep(waitMs, signal);
        continue;
      }

      if (status >= 500) {
        if (attempt >= this.maxRetries) throw new ApiError(L(`Roblox APIサーバーエラー (HTTP ${status})`, `Roblox API server error (HTTP ${status})`), { status, kind: 'server' });
        attempt += 1;
        const waitMs = 3000 * 2 ** (attempt - 1);
        this.onEvent('retry', { message: L(`HTTP ${status} → ${waitMs / 1000}秒後に再試行 (${attempt}/${this.maxRetries})`, `HTTP ${status} → retrying in ${waitMs / 1000}s (${attempt}/${this.maxRetries})`), waitMs });
        await sleep(waitMs, signal);
        continue;
      }

      let detail = '';
      try {
        const j = JSON.parse(text);
        detail = (j && j.errors && j.errors[0] && j.errors[0].message) || '';
      } catch { /* ignore */ }
      throw new ApiError(`HTTP ${status}${detail ? `: ${detail}` : ''}`, { status, kind: 'http' });
    }
  }

  /** 公開サーバー一覧を1ページ取得（人数の少ない順） */
  async fetchServerPage(placeId, cursor, signal) {
    if (!/^\d{1,20}$/.test(String(placeId))) throw new ApiError(L('Place ID が不正です', 'Invalid Place ID'), { kind: 'http' });
    let url = `https://games.roblox.com/v1/games/${placeId}/servers/Public?sortOrder=Asc&excludeFullGames=true&limit=100`;
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    const json = await this.getJson(url, signal);
    if (!json || !Array.isArray(json.data)) throw new ApiError(L('サーバー一覧の形式が想定と異なります', 'Unexpected server list format'), { kind: 'parse' });
    const servers = [];
    for (const s of json.data) {
      if (!s || !isUuid(s.id)) continue;
      const playing = Number(s.playing);
      const maxPlayers = Number(s.maxPlayers);
      servers.push({
        id: s.id,
        playing: Number.isFinite(playing) ? playing : 0,
        maxPlayers: Number.isFinite(maxPlayers) ? maxPlayers : 0,
        fps: Number.isFinite(Number(s.fps)) ? Number(s.fps) : null,
        ping: Number.isFinite(Number(s.ping)) ? Number(s.ping) : null,
      });
    }
    return { servers, nextCursor: typeof json.nextPageCursor === 'string' && json.nextPageCursor ? json.nextPageCursor : null };
  }

  async getUniverseId(placeId, signal) {
    const json = await this.getJson(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`, signal);
    return json && json.universeId ? String(json.universeId) : null;
  }

  async getGameInfo(universeId, signal) {
    const json = await this.getJson(`https://games.roblox.com/v1/games?universeIds=${universeId}`, signal);
    const g = json && Array.isArray(json.data) ? json.data[0] : null;
    return g ? { name: g.name, playing: g.playing, rootPlaceId: g.rootPlaceId, maxPlayers: g.maxPlayers } : null;
  }

  async getGameIcon(universeId, signal) {
    const json = await this.getJson(
      `https://thumbnails.roblox.com/v1/games/icons?universeIds=${universeId}&returnPolicy=PlaceHolder&size=150x150&format=Png&isCircular=false`,
      signal,
    );
    const item = json && Array.isArray(json.data) ? json.data[0] : null;
    const url = item && item.state === 'Completed' ? item.imageUrl : null;
    // 表示は Roblox CDN の https 画像のみ許可
    return typeof url === 'string' && /^https:\/\/[a-z0-9.-]+\.rbxcdn\.com\//i.test(url) ? url : null;
  }
}

module.exports = { ServerApi, ApiError, parseRetryAfter };
