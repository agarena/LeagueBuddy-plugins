(function () {
  'use strict';

  var MODE = document.body && document.body.getAttribute('data-mode') === 'item' ? 'item' : 'augment';
  var searchEl = document.getElementById('searchInput');
  var listEl = document.getElementById('championList');
  var detailEl = document.getElementById('detail');
  var RARITY_ICONS = { 1: 'silver', 4: 'gold', 8: 'prismatic' };
  var TIER_LABELS = ['S', 'A', 'B', 'C', 'D'];

  var state = {
    sdk: null,
    base: '',
    token: '',
    champions: [],
    listLoading: true,
    listError: '',
    filter: '',
    selectedId: null,
    detailCache: {},
    detailLoading: false,
    detailError: '',
    detail: null,
    requestSeq: 0,
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function withTimeout(promise, ms, code) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        var err = new Error('请求超时');
        err.code = code || 'TIMEOUT';
        reject(err);
      }, ms);
      Promise.resolve(promise).then(
        function (value) { clearTimeout(timer); resolve(value); },
        function (err) { clearTimeout(timer); reject(err); }
      );
    });
  }

  function fmtPct(rate) {
    var n = Number(rate);
    if (!Number.isFinite(n)) return '—';
    return (n * 100).toFixed(1) + '%';
  }

  function fmtScore(value) {
    var n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return String(Math.round(n * 100) / 100);
  }

  function fmtGames(value) {
    var n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '—';
    return String(Math.round(n));
  }

  function fmtGold(value) {
    var n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '';
    return Math.round(n) + ' 金币';
  }

  function tierLabel(tier) {
    var n = Number(tier);
    return Number.isInteger(n) && n >= 0 && n < TIER_LABELS.length ? TIER_LABELS[n] : '';
  }

  // 图标统一使用宿主本地资源协议（public/lol-assets），不再经插件后端联网代理下载
  function localAssetUrl(kind, id) {
    var value = String(id === undefined || id === null ? '' : id).trim();
    if (!value) return '';
    return 'plugin://lol-assets/' + kind + '/' + encodeURIComponent(value) + '.png';
  }

  function buildImageUrl(url, fallbackText, className) {
    var wrap = el('div', className);
    if (url) {
      var img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.draggable = false;
      img.src = url;
      img.addEventListener('error', function () {
        if (img.parentNode) img.parentNode.removeChild(img);
        wrap.textContent = fallbackText || '?';
      });
      wrap.appendChild(img);
    } else {
      wrap.textContent = fallbackText || '?';
    }
    return wrap;
  }

  function buildChampionImage(champ, fallbackText, className) {
    return buildImageUrl(localAssetUrl('champions', champ && champ.id), fallbackText, className);
  }

  function buildItemImage(item, fallbackText, className) {
    return buildImageUrl(localAssetUrl('items', item && item.itemId), fallbackText, className);
  }

  function buildAugmentImage(augment, fallbackText, className) {
    return buildImageUrl(localAssetUrl('augments', augment && augment.id), fallbackText, className);
  }

  function buildRarityTag(rarityId, label) {
    var tag = el('span', 'rarity-tag');
    tag.dataset.rarity = String(Number(rarityId) || 1);
    var iconKey = RARITY_ICONS[Number(rarityId)];
    if (iconKey) {
      var icon = document.createElement('img');
      icon.className = 'rarity-icon';
      icon.alt = '';
      icon.draggable = false;
      icon.src = '../assets/rarity/' + iconKey + '.png';
      icon.addEventListener('error', function () {
        if (icon.parentNode) icon.parentNode.removeChild(icon);
      });
      tag.appendChild(icon);
    }
    tag.appendChild(document.createTextNode(label || '强化'));
    return tag;
  }

  async function init() {
    var sdk = window.lbPlugin;
    if (!sdk || !sdk.backend) throw new Error('宿主 SDK 不可用');
    if (sdk.ready && typeof sdk.ready.then === 'function') {
      await withTimeout(sdk.ready, 8000, 'SDK_READY_TIMEOUT');
    }
    state.sdk = sdk;
    var info = await withTimeout(sdk.backend.call('server.info', {}), 10000, 'SERVER_INFO_TIMEOUT');
    if (!info || !info.port || !info.token) throw new Error('插件后端未就绪');
    state.base = 'http://127.0.0.1:' + info.port;
    state.token = info.token;
  }

  async function api(path) {
    if (!state.base) await init();
    var url = state.base + path;
    url += (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(state.token);
    var resp;
    try {
      resp = await fetch(url, { method: 'GET', headers: { 'X-LB-Token': state.token }, cache: 'no-store' });
    } catch (_) {
      var netErr = new Error('无法连接插件本地服务');
      netErr.code = 'NETWORK_ERROR';
      throw netErr;
    }
    var data = null;
    try { data = await resp.json(); } catch (_) { /* ignore */ }
    if (!resp.ok) {
      var msg = (data && (data.message || data.error)) || '请求失败（HTTP ' + resp.status + '）';
      var err = new Error(msg);
      err.code = (data && data.code) || 'HTTP_' + resp.status;
      throw err;
    }
    return data;
  }

  // OP.GG 英雄元数据字段含义按模式区分：
  // - augment：name 为英雄名（如「安妮」），title 为称号（如「黑暗之女」）；
  // - item：name 为称号（如「黑暗之女」），title 为英雄名（如「安妮」）。
  function displayTitle(champ) {
    if (MODE === 'item') return (champ && (champ.name || champ.title)) || '未知英雄';
    return (champ && (champ.title || champ.name)) || '未知英雄';
  }

  function displayName(champ) {
    if (!champ) return '';
    if (MODE === 'item') {
      if (champ.title && champ.name && champ.title !== champ.name) return champ.title;
      if (champ.key) return champ.key;
      return '';
    }
    if (champ.name && champ.title && champ.name !== champ.title) return champ.name;
    if (champ.alias) return champ.alias;
    return '';
  }

  function filteredChampions() {
    var q = state.filter.trim().toLowerCase();
    if (!q) return state.champions;
    return state.champions.filter(function (c) {
      var hay = (
        MODE === 'item'
          ? [c.name, c.title, c.key]
          : [c.title, c.name, c.alias]
      ).join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }

  function renderList() {
    listEl.textContent = '';
    if (state.listLoading) {
      listEl.appendChild(el('div', 'list-empty', '正在加载英雄列表…'));
      return;
    }
    if (state.listError) {
      var box = el('div', 'list-empty');
      box.appendChild(el('div', '', state.listError));
      var retry = el('button', 'btn', '重试');
      retry.type = 'button';
      retry.style.marginTop = '8px';
      retry.addEventListener('click', function () { loadChampions(); });
      box.appendChild(retry);
      listEl.appendChild(box);
      return;
    }
    var list = filteredChampions();
    if (!list.length) {
      listEl.appendChild(el('div', 'list-empty', '没有匹配的英雄'));
      return;
    }
    var frag = document.createDocumentFragment();
    list.forEach(function (c) {
      var item = el('button', 'champ-item' + (state.selectedId === c.id ? ' active' : ''));
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', state.selectedId === c.id ? 'true' : 'false');
      item.dataset.championId = String(c.id);
      item.appendChild(buildChampionImage(c, displayTitle(c).slice(0, 1), 'champ-portrait'));
      var text = el('div', 'champ-text');
      text.appendChild(el('div', 'champ-title', displayTitle(c)));
      var sub = displayName(c);
      if (sub) text.appendChild(el('div', 'champ-name', sub));
      item.appendChild(text);
      item.addEventListener('click', function () { selectChampion(c.id); });
      frag.appendChild(item);
    });
    listEl.appendChild(frag);
  }

  function renderDetailEmpty() {
    detailEl.textContent = '';
    detailEl.appendChild(
      el(
        'div',
        'empty',
        MODE === 'item'
          ? '搜索并选择左侧英雄，查看该英雄的大乱斗胜率与装备胜率排行。'
          : '搜索并选择左侧英雄，查看该英雄的大乱斗胜率与海克斯强化强度排行。'
      )
    );
  }

  function renderDetailLoading() {
    detailEl.textContent = '';
    var box = el('div', 'state');
    box.appendChild(el('div', 'spinner'));
    box.appendChild(el('div', '', '加载英雄数据中…'));
    detailEl.appendChild(box);
  }

  function renderDetailError(message) {
    detailEl.textContent = '';
    var box = el('div', 'state');
    box.appendChild(el('div', '', message || '加载英雄数据失败'));
    var retry = el('button', 'btn', '重试');
    retry.type = 'button';
    retry.addEventListener('click', function () {
      if (state.selectedId != null) selectChampion(state.selectedId, true);
    });
    box.appendChild(retry);
    detailEl.appendChild(box);
  }

  function renderDetailHead(detail) {
    var champ = detail.champion || {};
    var head = el('div', 'detail-head');
    head.appendChild(buildChampionImage(champ, displayTitle(champ).slice(0, 1), 'detail-portrait'));
    var headText = el('div');
    headText.appendChild(el('div', 'detail-title', displayTitle(champ)));
    var sub = displayName(champ);
    if (sub) headText.appendChild(el('div', 'detail-name', sub));
    head.appendChild(headText);
    var stale = MODE === 'item'
      ? Boolean(detail.meta && detail.meta.stale)
      : Boolean(detail.source && detail.source.stale);
    head.appendChild(el('div', 'detail-source', stale ? '数据源：OP.GG（缓存兜底）' : '数据源：OP.GG'));
    detailEl.appendChild(head);
  }

  function renderOriginalCard(detail) {
    var orig = detail.original;
    var origCard = el('div', 'original-card');
    if (orig && Number.isFinite(Number(orig.winRate))) {
      var rate = Number(orig.winRate);
      var main = el('div', 'original-main');
      main.appendChild(el('div', 'original-label', '大乱斗胜率'));
      var val = el('div', 'original-value ' + (rate >= 0.5 ? 'ok' : 'bad'), fmtPct(rate));
      main.appendChild(val);
      origCard.appendChild(main);
      var subBox = el('div', 'original-sub');
      subBox.appendChild(el('span', '', '登场率 ' + fmtPct(orig.pickRate)));
      subBox.appendChild(el('span', '', '场次 ' + fmtGames(orig.games)));
      var tl = tierLabel(orig.tier);
      if (tl) subBox.appendChild(el('span', '', '等级 ' + tl));
      if (Number.isFinite(Number(orig.rank)) && Number(orig.rank) > 0) {
        subBox.appendChild(el('span', '', '排名 #' + Math.round(Number(orig.rank))));
      }
      origCard.appendChild(subBox);
    } else {
      origCard.appendChild(
        el(
          'div',
          'original-missing',
          MODE === 'item' ? '暂无该英雄的大乱斗胜率数据' : (detail.originalError || '暂无该英雄的大乱斗胜率数据')
        )
      );
    }
    detailEl.appendChild(origCard);
  }

  function renderAugmentSection(detail) {
    // 强化强度排行
    var augs = Array.isArray(detail.augments) ? detail.augments : [];
    var secHead = el('div', 'section-head');
    secHead.appendChild(el('div', 'section-title', '海克斯强化强度排行'));
    secHead.appendChild(el('div', 'section-count', '共 ' + augs.length + ' 条'));
    detailEl.appendChild(secHead);
    detailEl.appendChild(
      el(
        'div',
        'section-note',
        'OP.GG 未公开强化原始胜率，以下按强度分 performance 从高到低排行；已排除无评级与名称异常的数据。'
      )
    );
    if (!augs.length) {
      detailEl.appendChild(el('div', 'section-note', '暂无可用强化数据。'));
    } else {
      var list = el('div', 'rank-list');
      augs.forEach(function (a, index) {
        var row = el('div', 'rank-row');
        row.appendChild(el('span', 'rank-no', String(index + 1)));
        row.appendChild(buildAugmentImage(a, (a.name || '?').slice(0, 1), 'rank-icon'));
        var mainBox = el('div', 'rank-main');
        mainBox.appendChild(el('div', 'rank-name', a.name || '未知强化'));
        var subLine = el('div', 'rank-sub');
        subLine.appendChild(buildRarityTag(a.rarity, a.rarityLabel || '强化'));
        subLine.appendChild(el('span', '', '登场 ' + (Number(a.popular) > 0 ? fmtScore(a.popular) + '%' : '—')));
        mainBox.appendChild(subLine);
        row.appendChild(mainBox);
        var valueBox = el('div', 'rank-value');
        valueBox.appendChild(el('strong', '', fmtScore(a.performance)));
        valueBox.appendChild(el('span', '', a.tierLabel ? '强度 ' + a.tierLabel : '强度 —'));
        row.appendChild(valueBox);
        list.appendChild(row);
      });
      detailEl.appendChild(list);
    }
    if (detail.note) detailEl.appendChild(el('div', 'foot-note', detail.note));
  }

  function renderItemSection(detail) {
    // 装备胜率排行
    var items = Array.isArray(detail.items) ? detail.items : [];
    var meta = detail.meta || {};
    var secHead = el('div', 'section-head');
    secHead.appendChild(el('div', 'section-title', '装备胜率排行'));
    secHead.appendChild(el('div', 'section-count', '共 ' + items.length + ' 件'));
    detailEl.appendChild(secHead);
    var noteText = detail.note || '';
    if (meta.depth != null && Number(meta.depth) >= 0) {
      var depthText = Number(meta.depth) === 0 ? '最终装备' : '第 ' + Number(meta.depth) + ' 件装备';
      noteText +=
        ' 当前统计阶段：' +
        depthText +
        (meta.minPlays ? '，样本量 ≥ ' + Number(meta.minPlays) + ' 场' : '') +
        '。';
    }
    if (noteText) detailEl.appendChild(el('div', 'section-note', noteText));
    if (!items.length) {
      detailEl.appendChild(el('div', 'section-note', '暂无可用装备数据。'));
    } else {
      var list = el('div', 'rank-list');
      items.forEach(function (it, index) {
        var row = el('div', 'rank-row');
        row.appendChild(el('span', 'rank-no', String(index + 1)));
        row.appendChild(buildItemImage(it, (it.name || '?').slice(0, 1), 'rank-icon'));
        var mainBox = el('div', 'rank-main');
        mainBox.appendChild(el('div', 'rank-name', it.name || '装备 #' + it.itemId));
        var subParts = [];
        if (Number.isFinite(Number(it.pickRate))) subParts.push('出场 ' + fmtPct(it.pickRate));
        subParts.push('场次 ' + fmtGames(it.play));
        var goldText = fmtGold(it.gold);
        if (goldText) subParts.push(goldText);
        mainBox.appendChild(el('div', 'rank-sub', subParts.join(' · ')));
        row.appendChild(mainBox);
        var rateValue = Number(it.winRate);
        var valueBox = el('div', 'rank-value');
        valueBox.appendChild(
          el(
            'strong',
            Number.isFinite(rateValue) ? (rateValue >= 0.5 ? 'ok' : 'bad') : '',
            fmtPct(rateValue)
          )
        );
        valueBox.appendChild(el('span', '', '胜率'));
        row.appendChild(valueBox);
        list.appendChild(row);
      });
      detailEl.appendChild(list);
    }
  }

  function renderDetail(detail) {
    detailEl.textContent = '';
    renderDetailHead(detail);
    renderOriginalCard(detail);
    if (MODE === 'item') renderItemSection(detail);
    else renderAugmentSection(detail);
  }

  async function loadChampions() {
    state.listLoading = true;
    state.listError = '';
    renderList();
    try {
      var data = await api('/api/champions?mode=' + MODE);
      state.champions = data && Array.isArray(data.champions) ? data.champions : [];
      state.listLoading = false;
    } catch (err) {
      state.listLoading = false;
      state.listError = (err && err.message) || '加载英雄列表失败';
    }
    renderList();
  }

  async function selectChampion(championId, force) {
    state.selectedId = Number(championId);
    renderList();
    if (!force && state.detailCache[state.selectedId]) {
      state.detail = state.detailCache[state.selectedId];
      state.detailLoading = false;
      state.detailError = '';
      renderDetail(state.detail);
      return;
    }
    var seq = ++state.requestSeq;
    state.detailLoading = true;
    state.detailError = '';
    state.detail = null;
    renderDetailLoading();
    try {
      var detail = await api(
        '/api/champion/detail?mode=' + MODE + '&id=' + encodeURIComponent(String(state.selectedId))
      );
      if (seq !== state.requestSeq) return;
      state.detailCache[state.selectedId] = detail;
      state.detail = detail;
      state.detailLoading = false;
    } catch (err) {
      if (seq !== state.requestSeq) return;
      state.detailLoading = false;
      state.detailError = (err && err.message) || '加载英雄数据失败';
    }
    if (state.detailError) renderDetailError(state.detailError);
    else renderDetail(state.detail);
  }

  searchEl.addEventListener('input', function () {
    state.filter = searchEl.value || '';
    renderList();
  });

  async function start() {
    renderDetailEmpty();
    renderList();
    try {
      await init();
    } catch (err) {
      state.listLoading = false;
      state.listError = '无法连接插件后端：' + ((err && err.message) || '未知错误');
      renderList();
      renderDetailError(state.listError);
      return;
    }
    await loadChampions();
  }

  start();
})();
