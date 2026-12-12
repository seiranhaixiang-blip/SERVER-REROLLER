'use strict';

const { L } = require('./i18n');

const fs = require('fs');
const path = require('path');

/**
 * 破損対策付き JSON ストア。
 * - 一時ファイルに書き込んでから rename（書き込み途中のクラッシュでファイルが壊れない）
 * - 直前の正常ファイルを .bak として保持
 * - 読み込み時に壊れていれば .corrupt-<時刻> に退避し .bak から復元
 */
class JsonStore {
  constructor(filePath, defaultsFn, { onWarn } = {}) {
    this.file = filePath;
    this.defaultsFn = defaultsFn;
    this.onWarn = onWarn || (() => {});
    this._timer = null;
    this._getData = null;
  }

  _read(file) {
    if (!fs.existsSync(file)) return undefined;
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) throw new Error(L('空のファイル', 'empty file'));
    return JSON.parse(text);
  }

  load() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const name = path.basename(this.file);
    try {
      const data = this._read(this.file);
      if (data !== undefined) return data;
    } catch (err) {
      this.onWarn(L(`${name} が破損しています (${err.message})。バックアップから復元を試みます。`, `${name} is corrupted (${err.message}). Trying to restore from backup.`));
      try {
        fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}`);
      } catch { /* ignore */ }
    }
    try {
      const backup = this._read(`${this.file}.bak`);
      if (backup !== undefined) return backup;
    } catch (err) {
      this.onWarn(L(`${name}.bak も読み込めません (${err.message})。初期値を使用します。`, `${name}.bak could not be read either (${err.message}). Using defaults.`));
    }
    return this.defaultsFn();
  }

  save(data) {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const json = JSON.stringify(data, null, 2);
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, json, 'utf8');
    if (fs.existsSync(this.file)) {
      try { fs.copyFileSync(this.file, `${this.file}.bak`); } catch { /* ignore */ }
    }
    try {
      fs.renameSync(tmp, this.file);
    } catch (err) {
      // ウイルス対策ソフト等によるロック時のフォールバック
      fs.writeFileSync(this.file, json, 'utf8');
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  /** 頻繁な更新をまとめて保存する */
  saveSoon(getData, delayMs = 1000) {
    this._getData = getData;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      try {
        this.save(this._getData());
      } catch (err) {
        this.onWarn(L(`${path.basename(this.file)} の保存に失敗しました: ${err.message}`, `Failed to save ${path.basename(this.file)}: ${err.message}`));
      }
    }, delayMs);
  }

  flush() {
    if (this._timer && this._getData) {
      clearTimeout(this._timer);
      this._timer = null;
      this.save(this._getData());
    }
  }
}

module.exports = { JsonStore };
