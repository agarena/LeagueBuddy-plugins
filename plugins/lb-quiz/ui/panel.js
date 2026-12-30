(function () {
  'use strict';

  // SLOT 固定为这张卡片绑定的宿主面板标识（来自 HTML 的 body data-mode），用于持久化题库偏好；
  // MODE 为当前实际渲染的题库 id，可在卡片内通过「切换题库」菜单从多个题库中选一个。
  var SLOT = document.body && document.body.getAttribute('data-mode') === 'item' ? 'item' : 'augment';
  var MODE = SLOT;
  var activeCleanup = null;
  var appEl = document.getElementById('app');
  var contentEl = document.getElementById('content');
  var toastEl = document.getElementById('toast');
  var heroDataBtn = document.getElementById('heroDataBtn');
  var SET_SIZE = 10;
  var AUTO_NEXT_MS = 1000;
  // 游戏原版稀有度枚举（kSilver=1 / kGold=4 / kPrismatic=8）对应的官方等级图标
  var RARITY_ICONS = { 1: 'silver', 4: 'gold', 8: 'prismatic' };

  // 题库注册表：以后新增题库只需在此加一项并实现对应的 init 函数
  var BANKS = [
    { id: 'augment', label: '海克斯问答', heroDataPanel: 'hero-data-augment', mount: initAugment },
    { id: 'item', label: '出装问答', heroDataPanel: 'hero-data-item', mount: initItem },
  ];

  var server = { base: '', token: '', pending: null };
  var toastTimer = 0;

  function bankById(id) {
    for (var i = 0; i < BANKS.length; i += 1) {
      if (BANKS[i].id === id) return BANKS[i];
    }
    return null;
  }

  function heroDataPanel() {
    var bank = bankById(MODE);
    return (bank && bank.heroDataPanel) || 'hero-data-augment';
  }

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

  function showToast(message) {
    toastEl.textContent = String(message || '');
    toastEl.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastTimer = 0;
      toastEl.classList.remove('show');
    }, 2200);
  }

  function openHeroData() {
    var sdk = window.lbPlugin;
    if (!sdk || !sdk.panel || typeof sdk.panel.open !== 'function') {
      showToast('无法打开英雄数据');
      return;
    }
    Promise.resolve(sdk.panel.open(heroDataPanel())).catch(function (err) {
      showToast((err && err.message) || '无法打开英雄数据');
    });
  }

  function ensureServer() {
    if (server.base && server.token) return Promise.resolve(server);
    if (server.pending) return server.pending;
    server.pending = (async function () {
      var sdk = window.lbPlugin;
      if (!sdk || !sdk.backend) throw new Error('宿主 SDK 不可用');
      if (sdk.ready && typeof sdk.ready.then === 'function') {
        await withTimeout(sdk.ready, 8000, 'SDK_READY_TIMEOUT');
      }
      var info = await withTimeout(sdk.backend.call('server.info', {}), 10000, 'SERVER_INFO_TIMEOUT');
      if (!info || !info.port || !info.token) throw new Error('插件后端未就绪');
      server.base = 'http://127.0.0.1:' + info.port;
      server.token = info.token;
      return server;
    })();
    server.pending.catch(function () {
      server.pending = null;
    });
    return server.pending;
  }

  // 图标统一使用宿主本地资源协议（public/lol-assets），不再经插件后端联网代理下载
  function localAssetUrl(kind, id) {
    var value = String(id === undefined || id === null ? '' : id).trim();
    if (!value) return '';
    return 'plugin://lol-assets/' + kind + '/' + encodeURIComponent(value) + '.png';
  }

  // 读取 / 保存这张卡片（按 SLOT）的题型偏好，全局持久化到插件后端
  function fetchSavedMode() {
    return ensureServer().then(function () {
      var url = server.base + '/api/card-mode?slot=' + encodeURIComponent(SLOT) +
        '&token=' + encodeURIComponent(server.token);
      return fetch(url, { headers: { 'X-LB-Token': server.token } })
        .then(function (resp) { return resp.json().catch(function () { return null; }); })
        .then(function (data) {
          return data && bankById(data.mode) ? data.mode : SLOT;
        })
        .catch(function () { return SLOT; });
    }).catch(function () { return SLOT; });
  }

  function saveMode(mode) {
    return ensureServer().then(function () {
      var url = server.base + '/api/card-mode?token=' + encodeURIComponent(server.token);
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-LB-Token': server.token },
        body: JSON.stringify({ slot: SLOT, mode: mode }),
      });
    }).catch(function () { /* 保存失败不影响本轮切换 */ });
  }

  // 右下角「切换题库」按钮：点击向上展开题库列表，从多个题库中选一个
  var bankMenuEl = null;

  function closeBankMenu() {
    if (bankMenuEl && bankMenuEl.parentNode) bankMenuEl.parentNode.removeChild(bankMenuEl);
    bankMenuEl = null;
  }

  function selectBank(id) {
    closeBankMenu();
    if (!bankById(id) || id === MODE) return;
    saveMode(id);
    mountMode(id);
  }

  function toggleBankMenu() {
    if (bankMenuEl) {
      closeBankMenu();
      return;
    }
    var menu = el('div', 'bank-menu');
    BANKS.forEach(function (bank) {
      var item = el('button', 'bank-menu-item' + (bank.id === MODE ? ' active' : ''), bank.label);
      item.type = 'button';
      if (bank.id === MODE) item.setAttribute('aria-current', 'true');
      item.addEventListener('click', function () { selectBank(bank.id); });
      menu.appendChild(item);
    });
    appEl.appendChild(menu);
    bankMenuEl = menu;
  }

  function buildModeSwitchBtn() {
    var btn = el('button', 'btn mode-switch', '切换题库');
    btn.type = 'button';
    btn.title = '切换题库';
    btn.addEventListener('click', function () { toggleBankMenu(); });
    return btn;
  }

  function mountMode(mode) {
    closeBankMenu();
    if (typeof activeCleanup === 'function') activeCleanup();
    activeCleanup = null;
    MODE = mode;
    if (document.body) document.body.setAttribute('data-mode', mode);
    contentEl.textContent = '';
    var bank = bankById(mode);
    activeCleanup = (bank ? bank.mount : initAugment)();
  }

  // ---------------------------------------------------------------------------
  // 海克斯知识问答（mode=augment）
  // ---------------------------------------------------------------------------
  function initAugment() {
    var state = {
      sdk: null,
      base: '',
      token: '',
      question: null,
      reveal: null,
      stats: null,
      loading: true,
      error: '',
      busy: false,
      selectedId: null,
      requestSeq: 0,
      setIndex: 0,
      setCorrect: 0,
      setStreak: 0,
      setBestStreak: 0,
      askedChampionIds: [],
      summary: false,
      nextTimer: 0,
    };

    function syncServer() {
      state.base = server.base;
      state.token = server.token;
    }

    function clearNextTimer() {
      if (state.nextTimer) {
        clearTimeout(state.nextTimer);
        state.nextTimer = 0;
      }
    }

    function scheduleAutoAdvance() {
      clearNextTimer();
      state.nextTimer = setTimeout(function () {
        state.nextTimer = 0;
        advance();
      }, AUTO_NEXT_MS);
    }

    function api(path, options) {
      options = options || {};
      return ensureServer().then(function () {
        syncServer();
        var url = state.base + path;
        url += (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(state.token);
        var fetchOpts = { method: options.method || 'GET', headers: { 'X-LB-Token': state.token } };
        if (options.body !== undefined) {
          fetchOpts.headers['Content-Type'] = 'application/json';
          fetchOpts.body = JSON.stringify(options.body);
        }
        return fetch(url, fetchOpts)
          .catch(function () {
            var netErr = new Error('无法连接插件本地服务');
            netErr.code = 'NETWORK_ERROR';
            throw netErr;
          })
          .then(function (resp) {
            return resp
              .json()
              .catch(function () { return null; })
              .then(function (data) {
                if (!resp.ok) {
                  var msg = (data && (data.message || data.error)) || '请求失败（HTTP ' + resp.status + '）';
                  var err = new Error(msg);
                  err.code = (data && data.code) || 'HTTP_' + resp.status;
                  err.status = resp.status;
                  throw err;
                }
                return data;
              });
          });
      });
    }

    function buildIcon(augmentId, fallbackText, className) {
      var wrap = el('div', className || 'opt-icon');
      var url = localAssetUrl('augments', augmentId);
      if (url) {
        var img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.draggable = false;
        img.src = url;
        img.addEventListener('error', function () {
          if (img.parentNode) img.parentNode.removeChild(img);
          wrap.appendChild(el('span', '', fallbackText || '?'));
        });
        wrap.appendChild(img);
      } else {
        wrap.appendChild(el('span', '', fallbackText || '?'));
      }
      return wrap;
    }

    async function loadStats() {
      try {
        var stats = await api('/api/quiz/stats?mode=augment');
        if (stats && typeof stats === 'object') {
          state.stats = stats;
          render();
        }
      } catch (_) { /* 统计失败不阻塞答题 */ }
    }

    async function loadQuestion() {
      clearNextTimer();
      var seq = ++state.requestSeq;
      state.loading = true;
      state.error = '';
      state.question = null;
      state.reveal = null;
      state.selectedId = null;
      state.busy = false;
      state.summary = false;
      render();
      try {
        var q = await api('/api/quiz/next?mode=augment', {
          method: 'POST',
          body: { excludeChampionIds: state.askedChampionIds.slice() },
        });
        if (seq !== state.requestSeq) return;
        if (!q || !q.questionId || !q.champion || !q.rarity || !Array.isArray(q.options) || q.options.length !== 4) {
          throw new Error('题目数据格式异常');
        }
        state.question = q;
        state.loading = false;
        var cid = Number(q.champion && q.champion.id);
        if (Number.isInteger(cid) && cid > 0 && state.askedChampionIds.indexOf(cid) < 0) {
          state.askedChampionIds.push(cid);
        }
      } catch (err) {
        if (seq !== state.requestSeq) return;
        state.loading = false;
        state.error = (err && err.message) || '加载题目失败';
      }
      render();
    }

    async function onSelect(optionId) {
      if (!state.question || state.reveal || state.busy || state.summary) return;
      state.busy = true;
      state.selectedId = optionId;
      render();
      try {
        var res = await api('/api/quiz/answer?mode=augment', {
          method: 'POST',
          body: { questionId: state.question.questionId, optionId: optionId },
        });
        state.reveal = res;
        if (res && res.stats) state.stats = res.stats;
        state.busy = false;
        var correct = Boolean(res && res.correct);
        state.setIndex += 1;
        if (correct) {
          state.setCorrect += 1;
          state.setStreak += 1;
          if (state.setStreak > state.setBestStreak) state.setBestStreak = state.setStreak;
        } else {
          state.setStreak = 0;
        }
        render();
        if (correct) {
          scheduleAutoAdvance();
        } else {
          clearNextTimer();
        }
      } catch (err) {
        state.busy = false;
        state.selectedId = null;
        if (err && err.code === 'QUESTION_EXPIRED') {
          showToast('题目已过期，正在重新出题');
          await loadQuestion();
          return;
        }
        showToast((err && err.message) || '判分失败，请重试');
        render();
      }
    }

    function advance() {
      clearNextTimer();
      if (state.loading || state.busy || !state.reveal || state.summary) return;
      if (state.setIndex >= SET_SIZE) {
        state.summary = true;
        state.question = null;
        state.reveal = null;
        state.selectedId = null;
        state.loading = false;
        state.error = '';
        render();
        return;
      }
      loadQuestion();
    }

    function startNewSet() {
      clearNextTimer();
      state.setIndex = 0;
      state.setCorrect = 0;
      state.setStreak = 0;
      state.setBestStreak = 0;
      state.askedChampionIds = [];
      state.summary = false;
      state.reveal = null;
      state.question = null;
      state.selectedId = null;
      state.busy = false;
      loadQuestion();
    }

    async function connectAndLoad() {
      clearNextTimer();
      var seq = ++state.requestSeq;
      state.loading = true;
      state.error = '';
      state.question = null;
      state.reveal = null;
      state.selectedId = null;
      state.busy = false;
      state.summary = false;
      render();
      try {
        await ensureServer();
        if (seq !== state.requestSeq) return;
        syncServer();
        await loadStats();
      } catch (err) {
        if (seq !== state.requestSeq) return;
        state.loading = false;
        state.error = '无法连接插件后端：' + ((err && err.message) || '未知错误');
        render();
        return;
      }
      await loadQuestion();
    }

    function renderPortrait(champion) {
      var wrap = el('div', 'portrait');
      var url = localAssetUrl('champions', champion && champion.id);
      if (url) {
        var img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.draggable = false;
        img.src = url;
        img.addEventListener('error', function () {
          if (img.parentNode) img.parentNode.removeChild(img);
          wrap.textContent = (champion.name || '?').slice(0, 1);
        });
        wrap.appendChild(img);
      } else {
        wrap.textContent = (champion && champion.name ? champion.name.slice(0, 1) : '?');
      }
      return wrap;
    }

    function renderLoading() {
      var box = el('div', 'state');
      box.appendChild(el('div', 'spinner'));
      box.appendChild(el('div', 'state-msg', '加载题目中…'));
      return box;
    }

    function renderError() {
      var box = el('div', 'state');
      box.appendChild(el('div', 'state-msg', state.error || '加载失败'));
      var retry = el('button', 'btn primary', '重试');
      retry.type = 'button';
      retry.addEventListener('click', function () { connectAndLoad(); });
      box.appendChild(retry);
      return box;
    }

    function renderSummary() {
      var stats = state.stats || {};
      var total = Number(stats.total) || 0;
      var correct = Number(stats.correct) || 0;
      var accuracy = Math.round((state.setCorrect / SET_SIZE) * 100);
      var box = el('div', 'summary');
      box.appendChild(el('div', 'summary-title', '本套完成'));
      box.appendChild(el('div', 'summary-main', '答对 ' + state.setCorrect + '/' + SET_SIZE));
      box.appendChild(
        el('div', 'summary-line', '正确率 ' + accuracy + '% · 最高连对 ' + state.setBestStreak)
      );
      if (total > 0) {
        box.appendChild(el('div', 'summary-sub', '累计答对 ' + correct + '/' + total));
      }
      var again = el('button', 'btn primary', '再来一套');
      again.type = 'button';
      again.addEventListener('click', startNewSet);
      box.appendChild(again);
      contentEl.appendChild(box);
    }

    function formatScore(value) {
      var n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return '';
      return String(Math.round(n * 100) / 100);
    }

    function formatAugmentStats(info) {
      if (!info) return '';
      var parts = [];
      var popular = Number(info.popular);
      if (Number.isFinite(popular) && popular > 0) {
        parts.push('选用 ' + popular.toFixed(1) + '%');
      }
      var score = formatScore(info.performance);
      if (score) parts.push('强度 ' + score);
      var tier = info.tierLabel === undefined || info.tierLabel === null ? '' : String(info.tierLabel).trim();
      if (tier) parts.push(/级$/.test(tier) ? tier : tier + '级');
      return parts.join(' · ');
    }

    function renderQuestion() {
      var q = state.question;
      var reveal = state.reveal;
      appEl.dataset.rarity = String(q.rarity.id || 1);

      var revealById = {};
      if (reveal && Array.isArray(reveal.options)) {
        reveal.options.forEach(function (opt) {
          revealById[String(opt.id)] = opt;
        });
      }

      // 顶部：英雄头像 + 称号/提示 + 稀有度
      var hero = el('div', 'hero');
      hero.appendChild(renderPortrait(q.champion));
      var main = el('div', 'hero-main');
      var top = el('div', 'hero-top');
      top.appendChild(el('div', 'champion-name', q.champion.title || q.champion.name || '未知英雄'));
      var rarityTag = el('span', 'rarity-tag');
      var rarityIconKey = RARITY_ICONS[Number(q.rarity.id || 1)];
      if (rarityIconKey) {
        var rarityIcon = document.createElement('img');
        rarityIcon.className = 'rarity-icon';
        rarityIcon.alt = '';
        rarityIcon.draggable = false;
        rarityIcon.src = '../assets/rarity/' + rarityIconKey + '.png';
        rarityIcon.addEventListener('error', function () {
          if (rarityIcon.parentNode) rarityIcon.parentNode.removeChild(rarityIcon);
        });
        rarityTag.appendChild(rarityIcon);
      }
      rarityTag.appendChild(document.createTextNode(q.rarity.label || '强化'));
      top.appendChild(rarityTag);
      main.appendChild(top);
      main.appendChild(el('div', 'hero-hint', '选该英雄胜率最高的海克斯'));
      hero.appendChild(main);
      contentEl.appendChild(hero);

      // 4 行 1 列竖排选项：只保留图标 + 名称
      var grid = el('div', 'options');
      q.options.forEach(function (option) {
        var info = revealById[String(option.id)] || null;
        var card = el('button', 'opt');
        card.type = 'button';
        card.dataset.optionId = String(option.id);

        if (reveal && info) {
          card.classList.add('revealed');
          if (info.isCorrect) card.classList.add('correct');
          else if (info.isChosen) card.classList.add('wrong');
          else card.classList.add('dim');
          card.disabled = true;
        } else if (state.busy) {
          if (state.selectedId === option.id) card.classList.add('selected');
          card.disabled = true;
        }

        card.appendChild(buildIcon(option.id, (option.name || '?').slice(0, 1), 'opt-icon'));
        var optMain = el('div', 'opt-main');
        var nameRow = el('div', 'opt-name-row');
        nameRow.appendChild(el('div', 'opt-name', option.name || '未知强化'));
        if (reveal && info) {
          var tagText = info.isCorrect ? '推荐' : (info.isChosen ? '已选' : '');
          if (tagText) {
            var tagEl = el('span', 'opt-tag ' + (info.isCorrect ? 'ok' : 'bad'), tagText);
            nameRow.appendChild(tagEl);
          }
        }
        optMain.appendChild(nameRow);
        if (reveal && info) {
          var statsText = formatAugmentStats(info);
          if (statsText) optMain.appendChild(el('div', 'opt-stats', statsText));
        }
        card.appendChild(optMain);
        card.addEventListener('click', function () { onSelect(option.id); });
        grid.appendChild(card);
      });
      contentEl.appendChild(grid);

      // 底部：进度 / 简短反馈
      var foot = el('div', 'foot');
      var textEl = el('div', 'foot-text');
      if (reveal) {
        var isOk = Boolean(reveal.correct);
        textEl.classList.add(isOk ? 'ok' : 'bad');
        textEl.textContent = isOk ? '回答正确' : '答错了';
      } else {
        textEl.textContent = state.busy ? '正在判分…' : '第 ' + (state.setIndex + 1) + '/' + SET_SIZE + ' 题';
      }
      foot.appendChild(textEl);
      foot.appendChild(buildModeSwitchBtn());
      if (reveal && !Boolean(reveal.correct)) {
        var nextBtn = el('button', 'btn', state.setIndex >= SET_SIZE ? '查看结果' : '下一题');
        nextBtn.type = 'button';
        nextBtn.addEventListener('click', function () { advance(); });
        foot.appendChild(nextBtn);
      }
      contentEl.appendChild(foot);
    }

    function render() {
      contentEl.textContent = '';
      if (state.loading) {
        contentEl.appendChild(renderLoading());
        return;
      }
      if (state.error) {
        contentEl.appendChild(renderError());
        return;
      }
      if (state.summary) {
        renderSummary();
        return;
      }
      if (!state.question) {
        contentEl.appendChild(renderLoading());
        return;
      }
      renderQuestion();
    }

    function onKeydown(ev) {
      if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
      var key = ev.key;
      if (state.question && !state.reveal && !state.loading && !state.busy && !state.error && !state.summary) {
        var idx = -1;
        if (/^[1-4]$/.test(key)) idx = Number(key) - 1;
        else if (/^[a-dA-D]$/.test(key)) idx = key.toLowerCase().charCodeAt(0) - 97;
        if (idx >= 0 && state.question.options[idx]) {
          ev.preventDefault();
          onSelect(state.question.options[idx].id);
          return;
        }
      }
      if ((key === 'Enter' || key === ' ') && state.reveal && !state.loading && !state.busy && !state.summary) {
        var target = ev.target;
        if (target && target.tagName === 'BUTTON' && !target.disabled) return;
        ev.preventDefault();
        advance();
      }
    }
    document.addEventListener('keydown', onKeydown);

    connectAndLoad();
    return function cleanup() {
      document.removeEventListener('keydown', onKeydown);
      clearNextTimer();
      state.requestSeq += 1;
    };
  }

  // ---------------------------------------------------------------------------
  // 出装知识问答（mode=item）
  // ---------------------------------------------------------------------------
  function initItem() {
    var state = {
      loading: true,
      error: '',
      question: null,
      answered: false,
      selectedIndex: -1,
      stats: { total: 0, correct: 0, streak: 0, bestStreak: 0 },
      requestSeq: 0,
      setIndex: 0,
      setCorrect: 0,
      setStreak: 0,
      setBestStreak: 0,
      askedChampionIds: [],
      summary: false,
      nextTimer: 0,
    };

    function clearNextTimer() {
      if (state.nextTimer) {
        clearTimeout(state.nextTimer);
        state.nextTimer = 0;
      }
    }

    function scheduleAutoAdvance() {
      clearNextTimer();
      state.nextTimer = setTimeout(function () {
        state.nextTimer = 0;
        advance();
      }, AUTO_NEXT_MS);
    }

    function buildIcon(itemId, fallbackText, className) {
      var wrap = el('div', className || 'opt-icon');
      var url = localAssetUrl('items', itemId);
      if (url) {
        var img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.draggable = false;
        img.src = url;
        img.addEventListener('error', function () {
          if (img.parentNode) img.parentNode.removeChild(img);
          wrap.appendChild(el('span', '', fallbackText || '?'));
        });
        wrap.appendChild(img);
      } else {
        wrap.appendChild(el('span', '', fallbackText || '?'));
      }
      return wrap;
    }

    async function fetchQuestion(excludeIds) {
      await ensureServer();
      var url =
        server.base +
        '/api/quiz/next?mode=item&token=' +
        encodeURIComponent(server.token);
      if (excludeIds && excludeIds.length) {
        url += '&exclude=' + encodeURIComponent(excludeIds.join(','));
      }
      var controller = new AbortController();
      var timer = setTimeout(function () { controller.abort(); }, 40000);
      var resp;
      try {
        resp = await fetch(url, { method: 'GET', cache: 'no-store', signal: controller.signal });
      } catch (err) {
        if (err && err.name === 'AbortError') {
          var timeoutErr = new Error('生成题目超时，请重试');
          timeoutErr.code = 'TIMEOUT';
          throw timeoutErr;
        }
        var netErr = new Error('无法连接插件本地服务');
        netErr.code = 'NETWORK_ERROR';
        throw netErr;
      } finally {
        clearTimeout(timer);
      }
      var data = null;
      try { data = await resp.json(); } catch (_) { /* ignore */ }
      if (!resp.ok) {
        var msg = (data && (data.error || data.message)) || '生成题目失败（HTTP ' + resp.status + '）';
        var err = new Error(msg);
        err.code = (data && data.code) || 'HTTP_' + resp.status;
        throw err;
      }
      if (!data || !data.question || !Array.isArray(data.question.options)) {
        throw new Error('题目数据格式异常');
      }
      return data.question;
    }

    async function loadQuestion() {
      clearNextTimer();
      var seq = ++state.requestSeq;
      state.loading = true;
      state.error = '';
      state.question = null;
      state.answered = false;
      state.selectedIndex = -1;
      state.summary = false;
      render();
      try {
        var q = await fetchQuestion(state.askedChampionIds.slice());
        if (seq !== state.requestSeq) return;
        state.question = q;
        state.loading = false;
        state.error = '';
        var cid = Number(q.champion && q.champion.id);
        if (Number.isInteger(cid) && cid > 0 && state.askedChampionIds.indexOf(cid) < 0) {
          state.askedChampionIds.push(cid);
        }
      } catch (err) {
        if (seq !== state.requestSeq) return;
        state.loading = false;
        state.question = null;
        state.error = (err && err.message) || '加载题目失败';
      }
      render();
    }

    function handleOption(index) {
      if (state.loading || state.answered || !state.question || state.summary) return;
      var options = state.question.options || [];
      if (!Number.isInteger(index) || index < 0 || index >= options.length) return;
      state.answered = true;
      state.selectedIndex = index;
      var correct = index === state.question.answerIndex;
      state.stats.total += 1;
      if (correct) {
        state.stats.correct += 1;
        state.stats.streak += 1;
        if (state.stats.streak > state.stats.bestStreak) state.stats.bestStreak = state.stats.streak;
      } else {
        state.stats.streak = 0;
      }
      state.setIndex += 1;
      if (correct) {
        state.setCorrect += 1;
        state.setStreak += 1;
        if (state.setStreak > state.setBestStreak) state.setBestStreak = state.setStreak;
      } else {
        state.setStreak = 0;
      }
      render();
      if (correct) {
        scheduleAutoAdvance();
      } else {
        clearNextTimer();
      }
    }

    function advance() {
      clearNextTimer();
      if (state.loading || !state.answered || state.summary) return;
      if (state.setIndex >= SET_SIZE) {
        state.summary = true;
        state.question = null;
        state.answered = false;
        state.selectedIndex = -1;
        state.loading = false;
        state.error = '';
        render();
        return;
      }
      loadQuestion();
    }

    function startNewSet() {
      clearNextTimer();
      state.setIndex = 0;
      state.setCorrect = 0;
      state.setStreak = 0;
      state.setBestStreak = 0;
      state.askedChampionIds = [];
      state.summary = false;
      state.answered = false;
      state.selectedIndex = -1;
      state.question = null;
      loadQuestion();
    }

    function renderPortrait(champion) {
      var wrap = el('div', 'portrait');
      var url = localAssetUrl('champions', champion && champion.id);
      var fallback = ((champion && (champion.name || champion.title)) || '?').slice(0, 1);
      if (url) {
        var img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.draggable = false;
        img.src = url;
        img.addEventListener('error', function () {
          if (img.parentNode) img.parentNode.removeChild(img);
          wrap.textContent = fallback;
        });
        wrap.appendChild(img);
      } else {
        wrap.textContent = fallback;
      }
      return wrap;
    }

    function renderLoading() {
      var box = el('div', 'state');
      box.appendChild(el('div', 'spinner'));
      box.appendChild(el('div', 'state-msg', '加载出装数据中…'));
      return box;
    }

    function renderError() {
      var box = el('div', 'state');
      box.appendChild(el('div', 'state-msg', state.error || '加载失败'));
      var retry = el('button', 'btn primary', '重试');
      retry.type = 'button';
      retry.addEventListener('click', function () { loadQuestion(); });
      box.appendChild(retry);
      return box;
    }

    function renderSummary() {
      var total = Number(state.stats.total) || 0;
      var correct = Number(state.stats.correct) || 0;
      var accuracy = Math.round((state.setCorrect / SET_SIZE) * 100);
      var box = el('div', 'summary');
      box.appendChild(el('div', 'summary-title', '本套完成'));
      box.appendChild(el('div', 'summary-main', '答对 ' + state.setCorrect + '/' + SET_SIZE));
      box.appendChild(
        el('div', 'summary-line', '正确率 ' + accuracy + '% · 最高连对 ' + state.setBestStreak)
      );
      if (total > 0) {
        box.appendChild(el('div', 'summary-sub', '累计答对 ' + correct + '/' + total));
      }
      var again = el('button', 'btn primary', '再来一套');
      again.type = 'button';
      again.addEventListener('click', startNewSet);
      box.appendChild(again);
      contentEl.appendChild(box);
    }

    function formatPercent(value) {
      if (value === null || value === undefined || value === '') return '';
      var n = Number(value);
      if (!Number.isFinite(n) || n < 0) return '';
      return (n * 100).toFixed(1) + '%';
    }

    function formatItemStats(opt) {
      if (!opt) return '';
      var parts = [];
      var winRate = formatPercent(opt.winRate);
      if (winRate) parts.push('胜率 ' + winRate);
      var pickRate = formatPercent(opt.pickRate);
      if (pickRate) parts.push('选用 ' + pickRate);
      return parts.join(' · ');
    }

    function renderQuestion() {
      var q = state.question;
      var champ = q.champion || {};
      // OP.GG zh_CN 英雄元数据：name 为称号（如「黑暗之女」），title 为英雄名（如「安妮」）
      var mainName = champ.name || champ.title || ('英雄 #' + champ.id);
      var answered = state.answered;

      // 顶部：英雄头像 + 称号/提示 + 标签
      var hero = el('div', 'hero');
      hero.appendChild(renderPortrait(champ));
      var main = el('div', 'hero-main');
      var top = el('div', 'hero-top');
      top.appendChild(el('div', 'champion-name', mainName));
      top.appendChild(el('span', 'tag', '出装'));
      main.appendChild(top);
      main.appendChild(el('div', 'hero-hint', '选该英雄胜率最高的装备'));
      hero.appendChild(main);
      contentEl.appendChild(hero);

      // 4 行 1 列竖排选项：只保留图标 + 名称
      var grid = el('div', 'options');
      q.options.forEach(function (opt, index) {
        var card = el('button', 'opt');
        card.type = 'button';
        var isAnswer = index === q.answerIndex;
        var isPicked = index === state.selectedIndex;
        if (answered) {
          card.classList.add('revealed');
          if (isAnswer) card.classList.add('correct');
          else if (isPicked) card.classList.add('wrong');
          else card.classList.add('dim');
          card.disabled = true;
        }
        card.appendChild(buildIcon(opt.itemId, (opt.name || '?').slice(0, 1), 'opt-icon'));
        var optMain = el('div', 'opt-main');
        var nameRow = el('div', 'opt-name-row');
        nameRow.appendChild(el('div', 'opt-name', opt.name || ('装备 #' + opt.itemId)));
        if (answered) {
          var tagText = isAnswer ? '推荐' : (isPicked ? '已选' : '');
          if (tagText) {
            var tagEl = el('span', 'opt-tag ' + (isAnswer ? 'ok' : 'bad'), tagText);
            nameRow.appendChild(tagEl);
          }
        }
        optMain.appendChild(nameRow);
        if (answered) {
          var statsText = formatItemStats(opt);
          if (statsText) optMain.appendChild(el('div', 'opt-stats', statsText));
        }
        card.appendChild(optMain);
        card.addEventListener('click', function () { handleOption(index); });
        grid.appendChild(card);
      });
      contentEl.appendChild(grid);

      // 底部：进度 / 简短反馈
      var foot = el('div', 'foot');
      var textEl = el('div', 'foot-text');
      if (answered) {
        var correct = state.selectedIndex === q.answerIndex;
        textEl.classList.add(correct ? 'ok' : 'bad');
        textEl.textContent = correct ? '回答正确' : '答错了';
      } else {
        textEl.textContent = '第 ' + (state.setIndex + 1) + '/' + SET_SIZE + ' 题';
      }
      foot.appendChild(textEl);
      foot.appendChild(buildModeSwitchBtn());
      if (answered && state.selectedIndex !== q.answerIndex) {
        var nextBtn = el('button', 'btn', state.setIndex >= SET_SIZE ? '查看结果' : '下一题');
        nextBtn.type = 'button';
        nextBtn.addEventListener('click', function () { advance(); });
        foot.appendChild(nextBtn);
      }
      contentEl.appendChild(foot);
    }

    function render() {
      contentEl.textContent = '';
      if (state.loading) {
        contentEl.appendChild(renderLoading());
        return;
      }
      if (state.error) {
        contentEl.appendChild(renderError());
        return;
      }
      if (state.summary) {
        renderSummary();
        return;
      }
      if (!state.question) {
        contentEl.appendChild(renderLoading());
        return;
      }
      renderQuestion();
    }

    function onKeydown(ev) {
      if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
      var key = ev.key;
      if (state.question && !state.answered && !state.loading && !state.summary && !state.error) {
        var idx = -1;
        if (/^[1-4]$/.test(key)) idx = Number(key) - 1;
        else if (/^[a-dA-D]$/.test(key)) idx = key.toLowerCase().charCodeAt(0) - 97;
        if (idx >= 0 && state.question.options[idx]) {
          ev.preventDefault();
          handleOption(idx);
          return;
        }
      }
      if (state.answered && !state.loading && !state.summary && (key === 'Enter' || key === ' ')) {
        var target = ev.target;
        if (target && target.tagName === 'BUTTON' && !target.disabled) return;
        ev.preventDefault();
        advance();
      }
    }
    document.addEventListener('keydown', onKeydown);

    loadQuestion();
    return function cleanup() {
      document.removeEventListener('keydown', onKeydown);
      clearNextTimer();
      state.requestSeq += 1;
    };
  }

  if (heroDataBtn) {
    heroDataBtn.addEventListener('click', openHeroData);
  }
  fetchSavedMode().then(mountMode);
})();
