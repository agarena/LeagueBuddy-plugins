/* LeagueBuddy 音乐插件 — 轻量背景预设面板
 * 使用 bridge.js 读写/广播设置，engine.js 驱动预览画布；不依赖旧面板任何脚本。
 */
(function () {
  'use strict';

  var bridge = window.LBBridge;
  var engine = window.LightEngine;
  var DEFAULTS = (bridge && bridge.DEFAULTS) || {
    presetId: 'aurora-particles',
    intensity: 1,
    particleCount: 46,
    lyricsEnabled: true,
    lyricsOpacity: 0.42,
    lyricsScale: 1,
    lyricsOffsetY: 58,
    showTranslation: true,
  };

  var settings = Object.assign({}, DEFAULTS);
  var presets = [];
  var saveTimer = 0;

  var els = {
    preview: document.getElementById('preview'),
    presetList: document.getElementById('presetList'),
    intensity: document.getElementById('intensity'),
    particleCount: document.getElementById('particleCount'),
    lyricsEnabled: document.getElementById('lyricsEnabled'),
    lyricsOpacity: document.getElementById('lyricsOpacity'),
    lyricsScale: document.getElementById('lyricsScale'),
    lyricsOffsetY: document.getElementById('lyricsOffsetY'),
    showTranslation: document.getElementById('showTranslation'),
    resetBtn: document.getElementById('resetBtn'),
  };
  var valueEls = {};
  Array.prototype.forEach.call(document.querySelectorAll('[data-value]'), function (el) {
    valueEls[el.getAttribute('data-value')] = el;
  });

  function normalize(next) {
    if (bridge && typeof bridge.normalizeSettings === 'function') return bridge.normalizeSettings(next);
    return Object.assign({}, DEFAULTS, next || {});
  }

  function setValueText(key, text) {
    if (valueEls[key]) valueEls[key].textContent = text;
  }

  function syncControls() {
    if (els.intensity) els.intensity.value = String(settings.intensity);
    setValueText('intensity', Number(settings.intensity).toFixed(2));

    if (els.particleCount) els.particleCount.value = String(settings.particleCount);
    setValueText('particleCount', String(Math.round(Number(settings.particleCount))));

    if (els.lyricsOpacity) els.lyricsOpacity.value = String(settings.lyricsOpacity);
    setValueText('lyricsOpacity', Number(settings.lyricsOpacity).toFixed(2));

    if (els.lyricsScale) els.lyricsScale.value = String(settings.lyricsScale);
    setValueText('lyricsScale', Number(settings.lyricsScale).toFixed(2));

    if (els.lyricsOffsetY) els.lyricsOffsetY.value = String(settings.lyricsOffsetY);
    setValueText('lyricsOffsetY', String(Math.round(Number(settings.lyricsOffsetY))));

    if (els.lyricsEnabled) els.lyricsEnabled.checked = !!settings.lyricsEnabled;
    if (els.showTranslation) els.showTranslation.checked = !!settings.showTranslation;
  }

  function updatePresetActive() {
    if (!els.presetList) return;
    var cards = els.presetList.querySelectorAll('.preset-card');
    Array.prototype.forEach.call(cards, function (card) {
      var active = card.getAttribute('data-preset-id') === settings.presetId;
      card.classList.toggle('is-active', active);
      card.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  function renderPresetList() {
    if (!els.presetList) return;
    els.presetList.textContent = '';
    presets.forEach(function (p) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'preset-card' + (p.id === settings.presetId ? ' is-active' : '');
      btn.setAttribute('data-preset-id', p.id);
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', p.id === settings.presetId ? 'true' : 'false');
      var name = document.createElement('span');
      name.className = 'preset-name';
      name.textContent = p.name;
      var desc = document.createElement('span');
      desc.className = 'preset-desc';
      desc.textContent = p.description || '';
      btn.appendChild(name);
      btn.appendChild(desc);
      btn.addEventListener('click', function () {
        if (settings.presetId === p.id) return;
        settings.presetId = p.id;
        updatePresetActive();
        scheduleSave();
      });
      els.presetList.appendChild(btn);
    });
  }

  function saveNow() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = 0;
    }
    if (bridge) bridge.saveSettings(settings);
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      saveTimer = 0;
      if (bridge) bridge.saveSettings(settings);
    }, 120);
  }

  function bindRange(el, key, format, parse) {
    if (!el) return;
    el.addEventListener('input', function () {
      settings[key] = parse(el.value);
      setValueText(key, format(settings[key]));
      scheduleSave();
    });
    el.addEventListener('change', function () {
      settings[key] = parse(el.value);
      setValueText(key, format(settings[key]));
      saveNow();
    });
  }

  function bindCheck(el, key) {
    if (!el) return;
    el.addEventListener('change', function () {
      settings[key] = !!el.checked;
      saveNow();
    });
  }

  function bindControls() {
    bindRange(els.intensity, 'intensity', function (v) { return Number(v).toFixed(2); }, Number);
    bindRange(els.particleCount, 'particleCount', function (v) { return String(Math.round(Number(v))); }, function (v) {
      return Math.round(Number(v));
    });
    bindRange(els.lyricsOpacity, 'lyricsOpacity', function (v) { return Number(v).toFixed(2); }, Number);
    bindRange(els.lyricsScale, 'lyricsScale', function (v) { return Number(v).toFixed(2); }, Number);
    bindRange(els.lyricsOffsetY, 'lyricsOffsetY', function (v) { return String(Math.round(Number(v))); }, function (v) {
      return Math.round(Number(v));
    });
    bindCheck(els.lyricsEnabled, 'lyricsEnabled');
    bindCheck(els.showTranslation, 'showTranslation');

    if (els.resetBtn) {
      els.resetBtn.addEventListener('click', function () {
        settings = normalize(DEFAULTS);
        syncControls();
        updatePresetActive();
        saveNow();
      });
    }
  }

  var renderer = null;
  function boot() {
    bindControls();
    syncControls();

    if (engine && els.preview) {
      renderer = engine.createRenderer({
        canvas: els.preview,
        getPresetId: function () { return settings.presetId; },
        getSettings: function () { return settings; },
      });
      engine.loadPresets().then(function (list) {
        presets = list;
        if (presets.length && !presets.some(function (p) { return p.id === settings.presetId; })) {
          settings.presetId = presets[0].id;
          scheduleSave();
        }
        renderPresetList();
      });
    }

    if (bridge) {
      bridge.getSettings().then(function (loaded) {
        settings = normalize(loaded);
        syncControls();
        updatePresetActive();
      });
      bridge.subscribeSettings(function (next) {
        settings = normalize(next);
        syncControls();
        updatePresetActive();
      });
    }

    window.addEventListener('pagehide', function () {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = 0;
      }
      if (renderer) {
        try { renderer.destroy(); } catch (_) {}
        renderer = null;
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
