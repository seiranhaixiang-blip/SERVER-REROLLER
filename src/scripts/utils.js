'use strict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function abortError() {
  const err = new Error('Aborted / 処理が中断されました');
  err.name = 'AbortError';
  return err;
}

function isAbort(err) {
  return !!err && err.name === 'AbortError';
}

/** 中断可能な sleep。signal が abort されると即座に AbortError で reject する。 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, ms));
    function onAbort() {
      clearTimeout(timer);
      cleanup();
      reject(abortError());
    }
    function cleanup() {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function shortId(id) {
  if (typeof id !== 'string' || id.length < 14) return id || '';
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

module.exports = { isUuid, abortError, isAbort, sleep, shortId, clampInt };
