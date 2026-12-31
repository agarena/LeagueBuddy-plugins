/* LeagueBuddy 音乐插件 — BGM 设置页
 *
 * 运行在宿主发送页「BGM」规则包页签加载的沙箱 iframe 中（allow-scripts allow-forms，
 * 不含 allow-same-origin）：没有 localStorage，只通过 window.lbPlugin SDK 调用
 * events.rules.list / update 与插件后端 eventMusic.* 方法。
 */
(function () {
  'use strict';

  var RULE_SPECS = [
    {
      id: 'lb-music:multikill-play',
      clip: 'multikill',
      title: '五杀播放',
      desc: '五杀时播放一次，播完自动停止并恢复原音乐',
      defaultVolume: 85,
    },
    {
      id: 'lb-music:death-play',
      clip: 'death',
      title: '阵亡播放',
      desc: '阵亡时循环播放，复活或对局结束后自动停止并恢复原音乐',
      defaultVolume: 80,
    },
  ];

  var state = {
    rules: {},
    bgmFiles: [],
    defaults: {},
    pauseInGame: true,
    loading: true,
    loadError: '',
    error: '',
    sliderActive: false,
    volumeDirty: false,
    savingCount: 0,
    pendingRules: null,
    renderDeferred: false,
    volumeTimers: {},
    boundChanged: false,
  };

  // ---------------------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------------------
  function clampVolume(value, fallback) {
    var n = Number(value);
    if (!isFinite(n)) return fallback;
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value === undefined || value === null || value === false) return;
        if (key === 'className') {
          node.className = value;
        } else if (key === 'text') {
          node.textContent = String(value);
        } else if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden' || key === 'value') {
          node[key] = value;
        } else if (key.indexOf('on') === 0 && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else {
          node.setAttribute(key, String(value));
        }
      });
    }
    (children || []).forEach(function (child) {
      if (child === undefined || child === null || child === false) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }

  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(Object.assign(new Error('请求超时'), { code: 'TIMEOUT' }));
      }, ms);
      Promise.resolve(promise).then(
        function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); }
      );
    });
  }

  // ---------------------------------------------------------------------------
  // SDK 调用与错误文案
  // ---------------------------------------------------------------------------
  function getSdk() {
    var sdk = window.lbPlugin;
    if (!sdk || typeof sdk.call !== 'function') return null;
    return sdk;
  }

  function waitSdkReady(sdk) {
    if (!sdk || !sdk.ready || typeof sdk.ready.then !== 'function') return Promise.resolve();
    return Promise.resolve(sdk.ready).catch(function () {});
  }

  function sdkCall(method, params) {
    var sdk = getSdk();
    if (!sdk) {
      return Promise.reject(Object.assign(
        new Error('宿主 SDK 不可用，请在宿主发送页的 BGM 页签中打开本页面'),
        { code: 'SDK_UNAVAILABLE' }
      ));
    }
    return waitSdkReady(sdk).then(function () {
      return sdk.call(method, params || {});
    });
  }

  function backendCall(method, params) {
    var sdk = getSdk();
    if (!sdk || !sdk.backend || typeof sdk.backend.call !== 'function') {
      return Promise.reject(Object.assign(
        new Error('插件后端接口不可用'),
        { code: 'BACKEND_UNAVAILABLE' }
      ));
    }
    return waitSdkReady(sdk).then(function () {
      return withTimeout(Promise.resolve().then(function () {
        return sdk.backend.call(method, params || {});
      }), 15000);
    });
  }

  function describeError(err) {
    var code = err && err.code;
    if (code === 'SDK_UNAVAILABLE') return '宿主 SDK 不可用，请在宿主发送页的 BGM 页签中打开本页面';
    if (code === 'BACKEND_UNAVAILABLE') return '插件后端接口不可用';
    if (code === 'EVENTS_UNAVAILABLE') return '宿主规则服务不可用（宿主版本可能过旧或尚未就绪）';
    if (code === 'PERMISSION_DENIED') return '插件缺少 events:in-game 权限，请在插件清单中声明后重新加载插件';
    if (code === 'PLUGIN_DISABLED') return '插件已停用或处于安全模式，请启用插件后重试';
    if (code === 'METHOD_NOT_FOUND') return '宿主不支持该操作';
    if (code === 'TIMEOUT') return '操作超时，请稍后重试';
    if (code === 'BACKEND_NOT_READY') return '插件后端未就绪，请稍后重试';
    if (code === 'INVALID_PARAMS') return '参数无效';
    if (code === 'RULE_NOT_FOUND') return '规则不存在，可能已被删除';
    if (code === 'RULE_NOT_OWNED') return '只能修改本插件的规则';
    if (code === 'PARAMS_TOO_LARGE') return '规则参数过大';
    if (err && typeof err.message === 'string' && err.message) return err.message;
    if (typeof err === 'string' && err) return err;
    return '操作失败，请稍后重试';
  }

  // ---------------------------------------------------------------------------
  // 错误横幅
  // ---------------------------------------------------------------------------
  function updateBanner() {
    var box = document.getElementById('rulesError');
    var text = document.getElementById('rulesErrorText');
    if (!box || !text) return;
    if (state.error) {
      text.textContent = state.error;
      box.hidden = false;
    } else {
      text.textContent = '';
      box.hidden = true;
    }
  }

  function showError(message) {
    state.error = String(message || '操作失败');
    updateBanner();
  }

  function clearError() {
    if (!state.error) return;
    state.error = '';
    updateBanner();
  }

  // ---------------------------------------------------------------------------
  // 规则数据
  // ---------------------------------------------------------------------------
  function normalizeRule(raw) {
    var rule = raw && typeof raw === 'object' ? raw : {};
    var params = rule.params && typeof rule.params === 'object' && !Array.isArray(rule.params)
      ? Object.assign({}, rule.params)
      : {};
    var enabled = rule.enabled === true;
    return {
      id: String(rule.id || ''),
      name: String(rule.name || rule.id || ''),
      event: String(rule.event || ''),
      enabled: enabled,
      savedEnabled: enabled,
      params: Object.assign({}, params),
      savedParams: Object.assign({}, params),
    };
  }

  function applyRulesList(list) {
    var map = {};
    (list || []).forEach(function (raw) {
      var rule = normalizeRule(raw);
      if (rule.id) map[rule.id] = rule;
    });
    state.rules = map;
  }

  function getRule(ruleId) {
    return state.rules[ruleId] || null;
  }

  function getVolume(rule, spec) {
    if (rule && rule.params && Object.prototype.hasOwnProperty.call(rule.params, 'volume')) {
      return clampVolume(rule.params.volume, spec.defaultVolume);
    }
    return spec.defaultVolume;
  }

  function hasBgmFile(name) {
    if (!name) return false;
    for (var i = 0; i < state.bgmFiles.length; i += 1) {
      if (state.bgmFiles[i] && state.bgmFiles[i].file === name) return true;
    }
    return false;
  }

  function getBgmValue(rule, spec) {
    var params = (rule && rule.params) || {};
    var chosen = typeof params.bgmFile === 'string' ? params.bgmFile : '';
    if (hasBgmFile(chosen)) return chosen;
    var fallback = state.defaults && typeof state.defaults[spec.clip] === 'string' ? state.defaults[spec.clip] : '';
    if (hasBgmFile(fallback)) return fallback;
    return '';
  }

  function hasPendingVolumeTimer() {
    return Object.keys(state.volumeTimers).length > 0;
  }

  function isInteracting() {
    return state.sliderActive || state.volumeDirty || hasPendingVolumeTimer() || state.savingCount > 0;
  }

  // ---------------------------------------------------------------------------
  // 保存操作
  // ---------------------------------------------------------------------------
  function saveParams(ruleId, nextParams, errPrefix) {
    var rule = getRule(ruleId);
    if (!rule) return Promise.resolve();
    var prevParams = Object.assign({}, rule.savedParams || {});
    rule.params = Object.assign({}, nextParams);
    state.savingCount += 1;
    return sdkCall('events.rules.update', { id: ruleId, params: Object.assign({}, nextParams) }).then(function () {
      state.savingCount -= 1;
      clearError();
      var cur = getRule(ruleId);
      if (cur) {
        cur.params = Object.assign({}, nextParams);
        cur.savedParams = Object.assign({}, nextParams);
      }
      flushDeferredRender();
    }).catch(function (err) {
      state.savingCount -= 1;
      showError(errPrefix + describeError(err));
      var cur = getRule(ruleId);
      if (cur) {
        cur.params = Object.assign({}, prevParams);
        cur.savedParams = Object.assign({}, prevParams);
      }
      if (state.sliderActive) {
        state.renderDeferred = true;
      } else {
        render();
      }
      flushDeferredRender();
    });
  }

  function saveVolume(spec) {
    if (state.volumeTimers[spec.id]) {
      clearTimeout(state.volumeTimers[spec.id]);
      delete state.volumeTimers[spec.id];
    }
    var rule = getRule(spec.id);
    if (!rule) return;
    state.volumeDirty = false;
    var nextParams = Object.assign({}, rule.params || {}, { volume: getVolume(rule, spec) });
    saveParams(spec.id, nextParams, '保存音量失败：');
  }

  function onBgmChange(spec, select) {
    var rule = getRule(spec.id);
    if (!rule) return;
    var nextParams = Object.assign({}, rule.params || {}, {
      volume: getVolume(rule, spec),
      bgmFile: select.value,
    });
    rule.params = nextParams;
    saveParams(spec.id, nextParams, '保存 BGM 失败：');
  }

  function setRuleEnabledUi(spec, card, btn, on) {
    if (card) card.classList.toggle('is-disabled', !on);
    if (!btn) return;
    if (on) btn.classList.add('is-on');
    else btn.classList.remove('is-on');
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    btn.setAttribute('aria-label', (on ? '停用' : '启用') + spec.title);
    btn.title = on ? '点击停用' : '点击启用';
  }

  function onToggleEnabled(spec, card, btn) {
    var rule = getRule(spec.id);
    if (!rule) return;
    var next = !rule.enabled;
    rule.enabled = next;
    setRuleEnabledUi(spec, card, btn, next);
    state.savingCount += 1;
    sdkCall('events.rules.update', { id: spec.id, enabled: next }).then(function () {
      state.savingCount -= 1;
      clearError();
      var cur = getRule(spec.id);
      if (cur) cur.savedEnabled = next;
      flushDeferredRender();
    }).catch(function (err) {
      state.savingCount -= 1;
      showError('保存开关失败：' + describeError(err));
      var cur = getRule(spec.id);
      var reverted = cur ? cur.savedEnabled : !next;
      if (cur) cur.enabled = reverted;
      setRuleEnabledUi(spec, card, btn, reverted);
      flushDeferredRender();
    });
  }

  function updateSwitch(btn, on) {
    if (!btn) return;
    if (on) btn.classList.add('is-on');
    else btn.classList.remove('is-on');
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    btn.title = on ? '点击关闭' : '点击开启';
  }

  function onTogglePolicy(btn) {
    var next = !state.pauseInGame;
    state.pauseInGame = next;
    updateSwitch(btn, next);
    state.savingCount += 1;
    backendCall('eventMusic.setSettings', { pauseInGame: next }).then(function (res) {
      state.savingCount -= 1;
      clearError();
      if (res && typeof res.pauseInGame === 'boolean') {
        state.pauseInGame = res.pauseInGame;
        updateSwitch(btn, res.pauseInGame);
      }
      flushDeferredRender();
    }).catch(function (err) {
      state.savingCount -= 1;
      state.pauseInGame = !next;
      updateSwitch(btn, state.pauseInGame);
      showError('保存设置失败：' + describeError(err));
    });
  }

  // ---------------------------------------------------------------------------
  // 外部规则变化（不打断滑块拖动 / 下拉选择）
  // ---------------------------------------------------------------------------
  function handleRulesChanged(list) {
    if (!Array.isArray(list)) return;
    if (isInteracting()) {
      state.pendingRules = list;
      state.renderDeferred = true;
      return;
    }
    applyRulesList(list);
    render();
  }

  function flushDeferredRender() {
    if (!state.renderDeferred) return;
    if (isInteracting()) return;
    state.renderDeferred = false;
    if (Array.isArray(state.pendingRules)) {
      applyRulesList(state.pendingRules);
      state.pendingRules = null;
    }
    render();
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------
  function bgmDisplayLabel(file) {
    var name = String(file || '');
    var dot = name.lastIndexOf('.');
    if (dot > 0) name = name.slice(0, dot);
    name = name.replace(/^(五杀|阵亡)-/, '');
    return name || String(file || '');
  }

  function renderBgmRow(spec, rule) {
    var current = getBgmValue(rule, spec);
    var select = el('select', { className: 'select', 'aria-label': 'BGM' });
    if (!state.bgmFiles.length) {
      var empty = el('option', { value: '', text: '暂无 BGM 文件' });
      empty.disabled = true;
      empty.selected = true;
      select.appendChild(empty);
      select.disabled = true;
    } else {
      if (!current) {
        var placeholder = el('option', { value: '', text: '未找到 BGM 文件' });
        placeholder.disabled = true;
        placeholder.selected = true;
        select.appendChild(placeholder);
      }
      state.bgmFiles.forEach(function (item) {
        if (!item || !item.file) return;
        var option = el('option', { value: item.file, text: bgmDisplayLabel(item.file) });
        if (item.file === current) option.selected = true;
        select.appendChild(option);
      });
      select.addEventListener('change', function () { onBgmChange(spec, select); });
    }
    return el('div', { className: 'param-row' }, [
      el('span', { className: 'param-label', text: 'BGM' }),
      el('div', { className: 'param-control' }, [select]),
    ]);
  }

  function renderVolumeRow(spec, rule) {
    var val = getVolume(rule, spec);
    var range = el('input', {
      type: 'range',
      className: 'range',
      min: '0',
      max: '100',
      step: '1',
      value: String(val),
      'aria-label': '音量',
    });
    var valEl = el('span', { className: 'range-val', text: String(val) });
    range.addEventListener('input', function () {
      var v = clampVolume(range.value, val);
      range.value = String(v);
      valEl.textContent = String(v);
      var ruleNow = getRule(spec.id);
      if (!ruleNow) return;
      ruleNow.params = Object.assign({}, ruleNow.params || {}, { volume: v });
      state.volumeDirty = true;
      if (state.volumeTimers[spec.id]) clearTimeout(state.volumeTimers[spec.id]);
      state.volumeTimers[spec.id] = setTimeout(function () {
        delete state.volumeTimers[spec.id];
        saveVolume(spec);
      }, 260);
    });
    range.addEventListener('change', function () {
      saveVolume(spec);
    });
    range.addEventListener('focus', function () {
      state.sliderActive = true;
    });
    range.addEventListener('pointerdown', function () {
      state.sliderActive = true;
    });
    range.addEventListener('blur', function () {
      state.sliderActive = false;
      flushDeferredRender();
    });
    return el('div', { className: 'param-row' }, [
      el('span', { className: 'param-label', text: '音量' }),
      el('div', { className: 'param-control param-control-range' }, [range, valEl]),
    ]);
  }

  function renderRuleCard(spec, rule) {
    var card = el('article', {
      className: 'rule-card' + (rule.enabled ? '' : ' is-disabled'),
      'data-rule-id': spec.id,
    });
    var btn = el('button', {
      className: 'switch' + (rule.enabled ? ' is-on' : ''),
      type: 'button',
      role: 'switch',
      'aria-checked': rule.enabled ? 'true' : 'false',
      'aria-label': (rule.enabled ? '停用' : '启用') + spec.title,
      title: rule.enabled ? '点击停用' : '点击启用',
      onClick: function () { onToggleEnabled(spec, card, btn); },
    });
    card.appendChild(el('div', { className: 'rule-head' }, [
      el('div', { className: 'rule-head-main' }, [
        el('div', { className: 'rule-name', text: spec.title }),
        el('div', { className: 'rule-sub', text: spec.desc }),
      ]),
      btn,
    ]));
    var body = el('div', { className: 'rule-body' }, [
      renderBgmRow(spec, rule),
      renderVolumeRow(spec, rule),
    ]);
    card.appendChild(body);
    return card;
  }

  function renderPolicyCard() {
    var btn = el('button', {
      className: 'switch' + (state.pauseInGame ? ' is-on' : ''),
      type: 'button',
      role: 'switch',
      'aria-checked': state.pauseInGame ? 'true' : 'false',
      'aria-label': '进入BP后暂停音乐',
      title: state.pauseInGame ? '点击关闭' : '点击开启',
      onClick: function () { onTogglePolicy(btn); },
    });
    return el('article', { className: 'rule-card policy-card' }, [
      el('div', { className: 'rule-head' }, [
        el('div', { className: 'rule-head-main' }, [
          el('div', { className: 'rule-name', text: '进入BP后暂停音乐' }),
          el('div', {
            className: 'rule-sub',
            text: '开启：进入 BP / 对局后自动暂停普通音乐，对局结束后恢复；关闭：进入对局后继续播放普通音乐',
          }),
        ]),
        btn,
      ]),
    ]);
  }

  function render() {
    updateBanner();
    var list = document.getElementById('rulesList');
    if (!list) return;
    list.textContent = '';
    if (state.loading) {
      list.appendChild(el('div', { className: 'rules-loading', text: '正在读取设置…' }));
      return;
    }
    if (state.loadError) {
      list.appendChild(el('div', { className: 'rules-empty', text: state.loadError }));
      return;
    }

    var cards = el('div', { className: 'rules-cards' });
    RULE_SPECS.forEach(function (spec) {
      var rule = getRule(spec.id);
      if (!rule) {
        cards.appendChild(el('div', { className: 'rules-empty rules-empty-inline', text: '未找到规则：' + spec.title }));
        return;
      }
      cards.appendChild(renderRuleCard(spec, rule));
    });
    list.appendChild(el('section', { className: 'rules-section' }, [
      el('h2', { className: 'rules-section-title', text: '事件音乐' }),
      cards,
    ]));
    list.appendChild(el('section', { className: 'rules-section' }, [
      el('h2', { className: 'rules-section-title', text: '对局内普通音乐' }),
      renderPolicyCard(),
    ]));
  }

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------
  function bindRulesChanged() {
    var sdk = getSdk();
    if (!sdk || typeof sdk.on !== 'function' || state.boundChanged) return;
    state.boundChanged = true;
    try {
      sdk.on('events.rules.changed', function (payload) {
        var list = payload && Array.isArray(payload.rules) ? payload.rules : null;
        if (!list) return;
        handleRulesChanged(list);
      });
    } catch (_) {}
  }

  function bindStaticHandlers() {
    var closeBtn = document.getElementById('rulesErrorClose');
    if (closeBtn) {
      closeBtn.addEventListener('click', function () { clearError(); });
    }
  }

  function loadData() {
    state.loading = true;
    state.loadError = '';
    render();
    var rulesTask = sdkCall('events.rules.list', {}).then(function (res) {
      applyRulesList(res && Array.isArray(res.rules) ? res.rules : []);
    });
    var bgmTask = backendCall('eventMusic.getBgm', {}).then(function (res) {
      state.bgmFiles = res && Array.isArray(res.files) ? res.files : [];
      state.defaults = res && res.defaults && typeof res.defaults === 'object' ? res.defaults : {};
    });
    var settingsTask = backendCall('eventMusic.getSettings', {}).then(function (res) {
      if (res && typeof res.pauseInGame === 'boolean') state.pauseInGame = res.pauseInGame;
    });
    return Promise.all([rulesTask, bgmTask, settingsTask]).then(function () {
      state.loading = false;
      render();
    }).catch(function (err) {
      state.loading = false;
      state.loadError = '读取设置失败：' + describeError(err);
      render();
    });
  }

  function init() {
    bindStaticHandlers();
    render();
    var sdk = getSdk();
    if (!sdk) {
      state.loading = false;
      state.loadError = '宿主 SDK 不可用，请在宿主发送页的 BGM 页签中打开本页面。';
      render();
      return;
    }
    waitSdkReady(sdk).then(function () {
      bindRulesChanged();
      return loadData();
    }).catch(function (err) {
      state.loading = false;
      state.loadError = '读取设置失败：' + describeError(err);
      render();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
