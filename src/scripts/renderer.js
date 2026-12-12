'use strict';

/* global window, document */
(() => {
  const api = window.reroller;
  const $ = (id) => document.getElementById(id);

  const BUSY = new Set(['scanning', 'waiting', 'connecting', 'verifying', 'awaiting-confirm']);
  const RISK_ORDER = { low: 0, medium: 1, unknown: 2, high: 3 };
  // ---------- 言語 ----------
  let lang = /^ja\b/i.test(navigator.language || '') ? 'ja' : 'en';
  const T = (ja, en) => (lang === 'en' ? en : ja);
  const RISK_PREF_LABEL = {
    balanced: ['人数＋リスクのバランス', 'Balanced (players + risk)'],
    players: ['人数を最優先', 'Fewest players first'],
    risk: ['低リスク最優先', 'Lowest risk first'],
  };
  const LOG_CAT_LABEL = {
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
  };
  const pick = (pair) => (pair ? T(pair[0], pair[1]) : '');

  /** 静的な文言（data-en / data-en-title）を現在の言語に切り替える */
  function applyStaticText() {
    document.documentElement.lang = lang;
    document.querySelectorAll('[data-en]').forEach((node) => {
      if (node.dataset.ja === undefined) node.dataset.ja = node.textContent;
      node.textContent = lang === 'en' ? node.dataset.en : node.dataset.ja;
    });
    document.querySelectorAll('[data-en-title]').forEach((node) => {
      if (node.dataset.jaTitle === undefined) node.dataset.jaTitle = node.title;
      node.title = lang === 'en' ? node.dataset.enTitle : node.dataset.jaTitle;
    });
  }

  function setLang(next) {
    const l = next === 'en' ? 'en' : 'ja';
    const changed = l !== lang;
    lang = l;
    applyStaticText();
    if (changed) {
      renderConditions();
      renderState();
      renderServers();
      renderHistory();
      rerenderLogs();
    }
  }
  const STAGES = ['launch', 'loading', 'join', 'connected', 'loaded'];
  const MAX_LOG = 600;

  const app = {
    state: null,
    settings: null,
    servers: [],
    history: null,
    logs: [],
    logFilter: '',
  };

  if (!api) {
    document.body.textContent = 'Failed to load preload. Restart the app. / preload の読み込みに失敗しました。アプリを再起動してください。';
    return;
  }

  // ---------- helpers ----------
  function el(tag, opts = {}, children = []) {
    const e = document.createElement(tag);
    if (opts.className) e.className = opts.className;
    if (opts.text !== undefined && opts.text !== null) e.textContent = String(opts.text);
    if (opts.title) e.title = opts.title;
    for (const c of children) if (c) e.appendChild(c);
    return e;
  }
  const shortId = (id) => (id && id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id || '');
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (t) => {
    if (!t) return '-';
    const d = new Date(t);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  const fmtDateTime = (t) => {
    if (!t) return '-';
    const d = new Date(t);
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  const ago = (t) => {
    if (!t) return '-';
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return T(`${s}秒前`, `${s}s ago`);
    if (s < 3600) return T(`${Math.round(s / 60)}分前`, `${Math.round(s / 60)}m ago`);
    return T(`${Math.round(s / 3600)}時間前`, `${Math.round(s / 3600)}h ago`);
  };

  function toast(message, type = 'info', ms = 4500) {
    const t = el('div', { className: `toast ${type}`, text: message });
    $('toasts').appendChild(t);
    setTimeout(() => t.remove(), ms);
  }

  async function call(fn, okMessage) {
    try {
      const res = await fn();
      if (res && res.ok === false) {
        const msg = res.error || (res.errors && res.errors.join('\n')) || T('操作に失敗しました', 'Operation failed');
        toast(msg, 'error', 6000);
        return res;
      }
      if (okMessage) toast(okMessage, 'ok');
      return res;
    } catch (err) {
      toast(`${T('エラー', 'Error')}: ${err.message || err}`, 'error', 6000);
      return { ok: false, error: String(err) };
    }
  }

  // ---------- tabs ----------
  function showView(name) {
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
    document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    if (name === 'settings') fillSettingsForm();
    if (name === 'servers') renderServers();
    if (name === 'history') renderHistory();
  }
  document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

  // ---------- game ----------
  function renderGame(game) {
    if (!game) return;
    $('game-name').textContent = game.name || T('(不明)', '(unknown)');
    $('game-place').textContent = game.placeId || '-';
    $('game-playing').textContent = game.playing != null ? T(`現在のプレイヤー数（全体）: ${Number(game.playing).toLocaleString()}人`, `Playing now (whole game): ${Number(game.playing).toLocaleString()}`) : '';
    const img = $('game-icon');
    img.src = game.iconUrl || 'src/assets/icons/game-placeholder.svg';
    img.onerror = () => {
      img.onerror = null;
      img.src = 'src/assets/icons/game-placeholder.svg';
    };
  }

  // ---------- settings summary ----------
  function renderConditions() {
    const s = app.settings;
    if (!s) return;
    $('cond-min').textContent = T(`${s.minPlayers}人`, `${s.minPlayers}`);
    $('cond-max').textContent = T(`${s.maxPlayers}人`, `${s.maxPlayers}`);
    $('cond-risk').textContent = (s.excludeHighRisk ? T('高リスク除外・', 'Skip high · ') : '') + pick(RISK_PREF_LABEL[s.riskPreference]);
    $('cond-auto').textContent = s.autoJoin ? 'ON' : 'OFF';
    $('cond-interval').textContent = T(`${(s.pageIntervalMs / 1000).toFixed(1)}秒 / 最大${s.maxPages}ページ`, `${(s.pageIntervalMs / 1000).toFixed(1)}s / up to ${s.maxPages} pages`);
  }

  // ---------- state ----------
  function renderState() {
    const st = app.state;
    if (!st) return;
    const panel = document.querySelector('.status-panel');
    panel.classList.remove('s-idle', 's-busy', 's-success', 's-error', 's-warn');
    let cls = 's-idle';
    if (BUSY.has(st.status)) cls = 's-busy';
    else if (st.status === 'success') cls = 's-success';
    else if (st.status === 'error') cls = 's-error';
    else if (st.status === 'no-candidates' || st.status === 'stopped' || st.status === 'ready') cls = 's-warn';
    panel.classList.add(cls);
    $('status-label').textContent = st.statusLabel;
    $('status-message').textContent = st.message || '';

    const ss = st.session || {};
    $('st-scanned').textContent = ss.scanned ?? 0;
    $('st-candidates').textContent = st.candidateCount ?? ss.candidates ?? 0;
    $('st-success').textContent = ss.success ?? 0;
    $('st-fail').textContent = ss.fail ?? 0;
    $('st-excluded').textContent = st.excludedActive ?? 0;
    $('st-totals').textContent = st.lastScanAt
      ? T(`最終検索: ${fmtTime(st.lastScanAt)}（このセッションの数値。累計は HISTORY）`, `Last search: ${fmtTime(st.lastScanAt)} (this session; totals in HISTORY)`)
      : T('このセッションの数値（累計は HISTORY）', 'This session (totals in HISTORY)');

    $('btn-start').disabled = st.busy;
    $('btn-rescan').disabled = st.busy;
    $('btn-stop').disabled = !st.busy;

    // 接続段階の表示
    const track = $('stage-track');
    const cur = st.current;
    if (cur && (st.status === 'connecting' || st.status === 'verifying' || st.status === 'awaiting-confirm')) {
      track.hidden = false;
      const idx = STAGES.indexOf(cur.stage);
      track.querySelectorAll('.stage').forEach((s, i) => {
        s.classList.toggle('done', i < idx || (i === idx && cur.stage === 'loaded'));
        s.classList.toggle('active', i === idx + 1 || (idx === -1 && i === 0));
      });
    } else {
      track.hidden = true;
    }

    $('confirm-panel').hidden = !st.awaitingConfirm;
    const showSuccess = st.status === 'success' && st.lastJoined;
    $('success-panel').hidden = !showSuccess;
    if (showSuccess) {
      const lj = st.lastJoined;
      $('success-text').textContent = T(
        `サーバー ${lj.serverId}（入室前 ${lj.playingBefore}人${lj.playingAfter != null ? ` / 入室後の一覧上 ${lj.playingAfter}人` : ''}）`,
        `Server ${lj.serverId} (${lj.playingBefore} players before joining${lj.playingAfter != null ? ` / ${lj.playingAfter} in the list after` : ''})`,
      );
    }
  }

  // ---------- log ----------
  const catOf = (entry) => entry.cat || entry.category;
  function logItem(entry) {
    const label = LOG_CAT_LABEL[entry.cat] ? pick(LOG_CAT_LABEL[entry.cat]) : entry.category;
    const li = el('li', { className: `${entry.level || 'info'}${entry.cat === 'success' ? ' c-ok' : ''}` }, [
      el('span', { className: 'log-time', text: fmtTime(entry.time) }),
      el('span', { className: 'log-cat', text: label, title: label }),
      el('span', { className: 'log-msg', text: entry.message }),
    ]);
    li.dataset.cat = catOf(entry);
    return li;
  }
  function addLog(entry) {
    app.logs.push(entry);
    if (app.logs.length > MAX_LOG) app.logs.shift();
    if (app.logFilter && catOf(entry) !== app.logFilter) return;
    const list = $('log-list');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    list.appendChild(logItem(entry));
    while (list.children.length > MAX_LOG) list.removeChild(list.firstChild);
    if (nearBottom) list.scrollTop = list.scrollHeight;
  }
  function rerenderLogs() {
    const list = $('log-list');
    list.textContent = '';
    for (const e of app.logs) if (!app.logFilter || catOf(e) === app.logFilter) list.appendChild(logItem(e));
    list.scrollTop = list.scrollHeight;
  }
  $('log-filter').addEventListener('change', (e) => {
    app.logFilter = e.target.value;
    rerenderLogs();
  });
  $('btn-clear-log').addEventListener('click', () => {
    app.logs = [];
    rerenderLogs();
  });

  // ---------- servers ----------
  function riskBadge(risk) {
    const r = risk || { level: 'unknown', label: T('データ不足', 'Not enough data'), reasons: [] };
    return el('span', { className: `badge ${r.level}`, text: r.label, title: (r.reasons || []).join('\n') || T('根拠なし', 'No evidence') });
  }

  function renderServers() {
    const tbody = $('server-tbody');
    tbody.textContent = '';
    let list = app.servers.slice();
    if ($('only-range').checked) list = list.filter((s) => s.inRange);
    const sort = $('sort-select').value;
    list.sort((a, b) => {
      switch (sort) {
        case 'players-desc': return b.playing - a.playing;
        case 'risk-asc': return RISK_ORDER[a.risk.level] - RISK_ORDER[b.risk.level] || a.playing - b.playing;
        case 'risk-desc': return RISK_ORDER[b.risk.level] - RISK_ORDER[a.risk.level] || a.playing - b.playing;
        case 'checked-desc': return (b.lastChecked || 0) - (a.lastChecked || 0);
        default: return a.playing - b.playing;
      }
    });
    $('server-count').textContent = T(`${list.length}件 / 全${app.servers.length}件`, `${list.length} / ${app.servers.length} servers`);
    $('server-empty').hidden = app.servers.length > 0;
    const busy = app.state && app.state.busy;
    const frag = document.createDocumentFragment();
    for (const s of list) {
      const pcls = s.playing >= 1 && s.playing <= 3 ? `p${s.playing}` : 'pX';
      const idCell = el('td', { className: 'mono', text: shortId(s.id), title: s.id });
      const btn = el('button', { className: 'row-btn', text: T('入室', 'Join') });
      btn.disabled = busy || s.excluded || !s.inRange;
      btn.title = s.excluded ? `${T('除外中', 'Excluded')}: ${s.excludeReason}` : !s.inRange ? T('人数条件外', 'Outside player range') : T('このサーバーに入室', 'Join this server');
      btn.addEventListener('click', () => call(() => api.joinServer(s.id)));
      const tr = el('tr', { className: `${s.isCandidate ? 'candidate' : ''} ${s.excluded ? 'excluded' : ''}` }, [
        idCell,
        el('td', { className: `players ${pcls}`, text: s.playing }),
        el('td', { className: 'mono dim', text: s.maxPlayers }),
        el('td', {}, [riskBadge(s.risk)]),
        el('td', { text: s.connState, title: s.excludeReason || '' }),
        el('td', { className: 'dim', text: `${fmtTime(s.lastChecked)}（${ago(s.lastChecked)}）` }),
        el('td', { className: 'mono dim', text: s.ping != null ? `${s.ping}ms` : '-' }),
        el('td', {}, [btn]),
      ]);
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
  }
  $('sort-select').addEventListener('change', renderServers);
  $('only-range').addEventListener('change', renderServers);

  // ---------- history ----------
  function fillTable(tbodyId, emptyId, rows) {
    const tbody = $(tbodyId);
    tbody.textContent = '';
    $(emptyId).hidden = rows.length > 0;
    const frag = document.createDocumentFragment();
    for (const cells of rows) {
      const tr = el('tr');
      for (const c of cells) tr.appendChild(c instanceof Node ? (c.tagName === 'TD' ? c : el('td', {}, [c])) : el('td', { text: c }));
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
  }

  function renderHistory() {
    const h = app.history;
    if (!h) return;
    const st = h.stats;
    const stats = [
      [T('検索したサーバー数', 'Servers scanned'), st.serversScanned, ''],
      [T('1人サーバー発見', '1-player servers found'), st.found[1] || 0, 'ok'],
      [T('2人サーバー発見', '2-player servers found'), st.found[2] || 0, ''],
      [T('3人サーバー発見', '3-player servers found'), st.found[3] || 0, ''],
      [T('入室成功', 'Joined'), st.joinSuccess, 'ok'],
      [T('接続失敗', 'Failed'), st.joinFail, 'ng'],
      [T('確認不能', 'Unverified'), st.joinUnknown, 'warn'],
      [T('除外した回数', 'Exclusions'), st.excluded || 0, 'warn'],
      [T('検索回数', 'Searches'), st.scans, ''],
      [T('APIリクエスト', 'API requests'), st.apiRequests, ''],
      ['HTTP 429', st.rateLimited, 'warn'],
    ];
    const grid = $('hist-stats');
    grid.textContent = '';
    for (const [label, value, cls] of stats) {
      grid.appendChild(el('div', { className: `stat ${cls}` }, [el('div', { className: 'stat-value', text: value }), el('div', { className: 'stat-label', text: label })]));
    }

    const now = Date.now();
    fillTable('excl-tbody', 'excl-empty', (h.exclusions || []).map((e) => {
      const btn = el('button', { className: 'row-btn', text: T('解除', 'Remove') });
      btn.addEventListener('click', () => call(() => api.removeExclusion(e.serverId), T('除外を解除しました', 'Removed from exclusion list')));
      const mins = Math.max(1, Math.round((e.until - now) / 60000));
      const remain = e.until > now ? T(`あと${mins}分`, `${mins} min left`) : T('期限切れ', 'Expired');
      return [
        el('td', { className: 'mono', text: shortId(e.serverId), title: e.serverId }),
        fmtDateTime(e.excludedAt),
        e.reasonLabel,
        el('td', { className: 'detail', text: e.error || '-', title: e.error || '' }),
        String(e.retryCount),
        String(e.failCount),
        el('span', { className: `badge ${e.active ? 'fail' : 'unknown'}`, text: e.status }),
        remain,
        btn,
      ];
    }));

    const resultLabel = { success: T('成功', 'Success'), fail: T('失敗', 'Failed'), unknown: T('確認不能', 'Unverified') };
    const methodLabel = { log: T('Robloxログ', 'Roblox log'), user: T('ユーザー確認', 'User'), timeout: T('確認不能', 'Unverified'), launch: T('起動', 'Launch') };
    fillTable('attempt-tbody', 'attempt-empty', (h.attempts || []).map((a) => [
      fmtDateTime(a.time),
      el('td', { className: 'mono', text: shortId(a.serverId), title: a.serverId }),
      a.playingBefore != null ? T(`${a.playingBefore}人`, `${a.playingBefore}`) : '-',
      a.playingAfter != null ? T(`${a.playingAfter}人`, `${a.playingAfter}`) : '-',
      el('span', { className: `badge ${a.result === 'success' ? 'success' : a.result === 'fail' ? 'fail' : 'unknown'}`, text: resultLabel[a.result] || a.result }),
      methodLabel[a.method] || a.method || '-',
      el('td', { className: 'detail', text: a.detail || '-', title: a.detail || '' }),
    ]));

    fillTable('error-tbody', 'error-empty', (h.errors || []).map((e) => [
      fmtDateTime(e.time),
      e.category,
      el('td', { className: 'mono', text: e.serverId ? shortId(e.serverId) : '-', title: e.serverId || '' }),
      el('td', { className: 'detail', text: e.message, title: e.message }),
    ]));
  }

  $('btn-clear-history').addEventListener('click', async () => {
    if (!window.confirm(T('検索・接続履歴、サーバー別記録、除外リストをすべて削除します。元に戻せません。よろしいですか？', 'This deletes all search/join history, per-server records and the exclusion list. This cannot be undone. Continue?'))) return;
    await call(() => api.clearHistory(), T('履歴を削除しました', 'History cleared'));
  });
  $('btn-open-data').addEventListener('click', () => call(() => api.openDataFolder()));

  // ---------- settings form ----------
  const form = $('settings-form');
  function fillSettingsForm() {
    const s = app.settings;
    if (!s) return;
    for (const input of form.elements) {
      if (!input.name || !(input.name in s)) continue;
      if (input.type === 'checkbox') input.checked = !!s[input.name];
      else input.value = s[input.name];
    }
    $('form-errors').hidden = true;
  }
  function showFormErrors(errors) {
    const ul = $('form-errors');
    ul.textContent = '';
    for (const e of errors) ul.appendChild(el('li', { text: e }));
    ul.hidden = errors.length === 0;
  }
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = {};
    for (const input of form.elements) {
      if (!input.name) continue;
      if (input.type === 'checkbox') data[input.name] = input.checked;
      else if (input.type === 'number') data[input.name] = input.value === '' ? NaN : Number(input.value);
      else data[input.name] = input.value;
    }
    const res = await api.saveSettings(data).catch((err) => ({ ok: false, errors: [String(err)] }));
    if (!res.ok) {
      showFormErrors(res.errors || [res.error || T('保存に失敗しました', 'Save failed')]);
      toast(T('設定を保存できませんでした', 'Could not save settings'), 'error');
      return;
    }
    app.settings = res.settings;
    showFormErrors([]);
    setLang(res.settings.lang);
    renderConditions();
    toast(T('設定を保存しました', 'Settings saved'), 'ok');
  });
  $('btn-reset-settings').addEventListener('click', async () => {
    if (!window.confirm(T('設定を初期値に戻しますか？', 'Reset settings to defaults?'))) return;
    const res = await call(() => api.resetSettings());
    if (res && res.ok) {
      app.settings = res.settings;
      setLang(res.settings.lang);
      toast(T('設定を初期値に戻しました', 'Settings reset to defaults'), 'ok');
      fillSettingsForm();
      renderConditions();
    }
  });

  // ---------- controls ----------
  $('btn-start').addEventListener('click', () => call(() => api.start()));
  $('btn-stop').addEventListener('click', () => call(() => api.stop()));
  $('btn-rescan').addEventListener('click', () => call(() => api.rescan()));
  $('btn-confirm-ok').addEventListener('click', () => call(() => api.confirmJoin('success')));
  $('btn-confirm-ng').addEventListener('click', () => call(() => api.confirmJoin('fail')));
  $('btn-report-fail').addEventListener('click', () => {
    const lj = app.state && app.state.lastJoined;
    if (lj) call(() => api.reportFailure(lj.serverId));
  });
  $('btn-open-game').addEventListener('click', () => call(() => api.openGamePage()));
  $('btn-change-game').addEventListener('click', () => {
    showView('settings');
    const input = form.elements.gameUrl;
    if (input) {
      input.focus();
      input.select();
    }
  });

  // ---------- events from main ----------
  api.onEvent(({ type, payload }) => {
    switch (type) {
      case 'state':
        app.state = payload;
        renderState();
        if (document.getElementById('view-servers').classList.contains('active')) renderServers();
        break;
      case 'log':
        addLog(payload);
        if (payload.level === 'error' && (payload.cat === 'error' || payload.cat === 'system')) toast(payload.message, 'error', 7000);
        break;
      case 'servers':
        app.servers = payload;
        if (document.getElementById('view-servers').classList.contains('active')) renderServers();
        break;
      case 'history':
        app.history = payload;
        if (document.getElementById('view-history').classList.contains('active')) renderHistory();
        break;
      case 'game':
        renderGame(payload);
        break;
      case 'settings':
        app.settings = payload;
        if (payload && payload.lang) setLang(payload.lang);
        renderConditions();
        break;
      default:
        break;
    }
  });

  // 最終確認時刻の「〜秒前」を更新
  setInterval(() => {
    if (document.getElementById('view-servers').classList.contains('active') && !(app.state && app.state.busy)) renderServers();
  }, 15000);

  // ---------- init ----------
  (async () => {
    const init = await api.getInitial();
    if (!init || !init.ok) {
      applyStaticText();
      toast(`${T('初期化に失敗しました', 'Initialization failed')}: ${(init && init.error) || T('不明なエラー', 'unknown error')}`, 'error', 10000);
      return;
    }
    lang = init.lang === 'en' ? 'en' : 'ja';
    applyStaticText();
    $('app-version').textContent = `v${init.version}`;
    app.settings = init.settings;
    app.state = init.state;
    app.servers = init.servers;
    app.history = init.history;
    renderGame(init.game);
    renderConditions();
    renderState();
  })();
})();
