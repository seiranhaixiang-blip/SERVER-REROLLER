'use strict';

/**
 * メイン処理側の言語切替（日本語 / English）。
 * 文言は呼び出し箇所に L('日本語', 'English') の形で両方を並べて書く。
 * 表示言語は設定（auto / ja / en）と OS の言語から決まる。
 */

let lang = 'ja';

function resolveLang(pref, locale) {
  if (pref === 'ja' || pref === 'en') return pref;
  return /^ja\b/i.test(String(locale || '')) ? 'ja' : 'en';
}

function setLang(l) {
  lang = l === 'en' ? 'en' : 'ja';
}

function getLang() {
  return lang;
}

function L(ja, en) {
  return lang === 'en' ? en : ja;
}

/** { key: ['日本語', 'English'] } から、参照時の言語で値を返すオブジェクトを作る */
function labelMap(pairs) {
  const out = {};
  for (const [key, [ja, en]] of Object.entries(pairs)) {
    Object.defineProperty(out, key, { enumerable: true, get: () => L(ja, en) });
  }
  return Object.freeze(out);
}

module.exports = { resolveLang, setLang, getLang, L, labelMap };
