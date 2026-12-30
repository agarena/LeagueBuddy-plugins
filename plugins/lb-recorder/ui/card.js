(function () {
  'use strict'

  // 房间底部插件区小卡片（降噪暗色风格）：
  // 1) 自动录制总开关 + 当前状态；
  // 2) 独立规则按钮：配几个显示几个（最多 9 个，每个 ≤4 字），按钮区自动向下扩展 1~3 行，列表自适应让位滚动；
  // 3) 剪辑记录：滚动显示最近 10 条，标题行右侧显示总占用空间 / 10 GB 上限；点文件名在文件管理器中定位。

  var MAX_CARD_CLIPS = 10
  var MAX_RULES = 9
  var DEFAULT_LIMIT_BYTES = 10 * 1024 * 1024 * 1024

  var app = {
    sdk: null,
    state: null,
    toastTimer: null,
    refreshInFlight: false,
    pendingEnable: false,
    pendingRules: {},
    openingIds: {},
    sigs: { top: '', rules: '', jobs: '', list: '', usage: '' }
  }

  var SHORT_RULE_NAMES = {
    pentakill: '五杀',
    death: '阵亡',
    steal: '抢龙'
  }

  function $(id) { return document.getElementById(id) }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }
  function pad2(n) { return String(n).padStart(2, '0') }

  function formatTimeShort(ts) {
    var d = new Date(Number(ts))
    if (isNaN(d.getTime())) return ''
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
  }

  function formatBytes(n) {
    var v = Number(n) || 0
    if (v >= 1024 * 1024 * 1024) return Number((v / 1073741824).toFixed(2)) + ' GB'
    if (v >= 1048576) return Number((v / 1048576).toFixed(1)) + ' MB'
    if (v >= 1024) return Math.round(v / 1024) + ' KB'
    return v + ' B'
  }

  function toast(msg, isErr) {
    var el = $('toast')
    el.textContent = msg
    el.classList.toggle('is-err', !!isErr)
    el.classList.remove('hidden')
    clearTimeout(app.toastTimer)
    app.toastTimer = setTimeout(function () { el.classList.add('hidden') }, 2800)
  }

  function withTimeout(promise, ms, label) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error((label || '请求') + '超时')) }, ms)
      promise.then(function (v) { clearTimeout(t); resolve(v) }, function (e) { clearTimeout(t); reject(e) })
    })
  }

  function backend(method, params) {
    return withTimeout(app.sdk.backend.call(method, params || {}), 15000, method)
  }

  function getEncoderShort(state) {
    var enc = state.recorder && state.recorder.encoder
    if (!enc) return ''
    return enc.shortLabel || enc.label || enc.id || ''
  }

  // ---------- 1. 顶部 ----------
  function renderTop(state) {
    var rec = state.recorder || {}
    var settings = state.settings || {}
    var enabled = settings.enabled !== false
    var status = rec.status || 'stopped'
    var sourceMode = rec.sourceMode || (settings.captureMode === 'ddagrab' ? 'ddagrab' : 'gfxcapture')
    var fallback = !!rec.fallbackReason

    var stClass = 'is-idle'
    var stText = '已暂停'
    var subText = '后台自动录制已停用，历史成片可随时打开'

    if (enabled) {
      if (status === 'running') {
        var srcShort = (fallback || sourceMode === 'ddagrab') ? '桌面画面(回退)' : '游戏窗口'
        stClass = (fallback || sourceMode === 'ddagrab') ? 'is-warn' : 'is-live'
        stText = '录制中'
        var parts = ['循环录制', srcShort]
        var enc = getEncoderShort(state)
        if (enc) parts.push(enc)
        if (rec.hasAudio) parts.push('有声')
        subText = parts.join(' · ')
      } else if (status === 'starting' || status === 'probing') {
        stClass = 'is-warn'
        stText = '启动中'
        subText = '正在检测编码器与捕获源，稍后自动开始录制…'
      } else if (status === 'error' || status === 'crashed') {
        stClass = 'is-bad'
        stText = '异常重启中'
        subText = '录制出现异常，正在自动重启恢复…'
      } else {
        stClass = 'is-idle'
        stText = '待机'
        subText = '自动录制已启用，正在准备循环缓冲…'
      }
    }

    var sig = [enabled, stClass, stText, subText, rec.fallbackReason || '', app.pendingEnable].join('|')
    if (sig === app.sigs.top) return
    app.sigs.top = sig

    var badge = $('status-inline')
    badge.className = 'status-inline ' + stClass
    $('status-inline-text').textContent = stText
    var subEl = $('status-sub')
    subEl.textContent = subText
    subEl.title = rec.fallbackReason ? ('回退原因：' + rec.fallbackReason) : subText

    var btn = $('enable-btn')
    btn.setAttribute('aria-checked', enabled ? 'true' : 'false')
    btn.classList.toggle('is-busy', app.pendingEnable)
  }

  // ---------- 2. 规则独立按钮 ----------
  function effectiveWindowText(state, defId) {
    var settings = state.settings || {}
    var rc = (settings.rules && settings.rules[defId]) || {}
    var pre = rc.preSeconds != null ? rc.preSeconds : settings.preSeconds
    var post = rc.postSeconds != null ? rc.postSeconds : settings.postSeconds
    return '前 ' + pre + ' 秒 / 后 ' + post + ' 秒'
  }

  function shortRuleName(def) {
    var raw = SHORT_RULE_NAMES[def.id] || def.shortName || def.name || def.label || def.id || ''
    raw = String(raw).replace(/\s+/g, '')
    return (raw || '规则').slice(0, 4)
  }

  // 配几个就显示几个：1 个独占一行；2~3 个一行；4 个排 2×2；5~6 个排两行（3 列）；7~9 个排三行（3×3）
  function ruleLayoutForCount(count) {
    if (count <= 1) return { cols: 1, rows: 1 }
    if (count === 2) return { cols: 2, rows: 1 }
    if (count === 3) return { cols: 3, rows: 1 }
    if (count === 4) return { cols: 2, rows: 2 }
    if (count <= 6) return { cols: 3, rows: 2 }
    return { cols: 3, rows: 3 }
  }

  function renderRules(state) {
    var allDefs = Array.isArray(state.ruleDefs) ? state.ruleDefs : []
    var defs = allDefs.slice(0, MAX_RULES)
    var layout = ruleLayoutForCount(defs.length)
    var rsettings = (state.settings && state.settings.rules) || {}
    var masterOn = !(state.settings && state.settings.enabled === false)

    var sigParts = [masterOn ? 'm1' : 'm0', defs.length, layout.cols + 'x' + layout.rows]
    defs.forEach(function (def) {
      var cfg = rsettings[def.id] || {}
      sigParts.push(def.id + ':' + shortRuleName(def) + ':' + (cfg.enabled !== false ? 1 : 0) + (app.pendingRules[def.id] ? 'b' : ''))
    })
    var sig = sigParts.join(',')
    if (sig === app.sigs.rules) return
    app.sigs.rules = sig

    var html = ''
    defs.forEach(function (def) {
      var cfg = rsettings[def.id] || {}
      var on = cfg.enabled !== false
      var busy = !!app.pendingRules[def.id]
      var shortName = shortRuleName(def)
      var scopeText = ''
      if (def.scopes && def.scopes.length) {
        def.scopes.forEach(function (s) { if (s.value === cfg.scope) scopeText = s.label })
      }
      var tip = (on ? '已开启' : '已关闭') + '「' + (def.name || shortName) + '」规则\n'
      if (scopeText) tip += '范围：' + scopeText + '\n'
      tip += '切片窗口：' + effectiveWindowText(state, def.id) + '\n'
      if (!masterOn) tip += '注意：自动录制总开关当前已停用\n'
      tip += '点击按钮' + (on ? '关闭' : '开启') + '此规则（前后秒数在顶栏「录制」页修改）'
      html += '<button type="button" class="rule-chip' + (on ? ' is-on' : '') + (busy ? ' is-busy' : '') + '" ' +
        'data-rule-id="' + esc(def.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '" title="' + esc(tip) + '">' +
        '<i class="chip-dot"></i><span>' + esc(shortName) + '</span></button>'
    })
    var grid = $('rules-grid')
    grid.className = 'rules-grid cols-' + layout.cols + ' rows-' + layout.rows + (!masterOn ? ' is-paused' : '')
    if (grid.parentElement) {
      grid.parentElement.classList.toggle('hidden', defs.length === 0)
      grid.parentElement.classList.toggle('is-compact', layout.rows >= 2)
    }
    grid.innerHTML = html
    updateListFade()
  }

  // ---------- 3. 进行中的剪辑 + 历史记录 ----------
  function renderActiveJobs(state) {
    var masterOn = !(state.settings && state.settings.enabled === false)
    var jobs = state.activeJobs || []
    var pending = masterOn ? jobs.filter(function (j) { return j.status === 'pending' || j.status === 'selected' }) : []
    var box = $('active-job')
    if (!pending.length) {
      if (app.sigs.jobs !== 'none') { box.classList.add('hidden'); box.innerHTML = ''; app.sigs.jobs = 'none' }
      return
    }
    var j = pending[0]
    var label = j.label || '精彩瞬间'
    var remain = j.remainSec != null ? Math.max(0, j.remainSec) : 0
    var text = j.status === 'selected'
      ? '正在拼接「' + label + '」…'
      : '正在录「' + label + '」后段 · 约 ' + Math.round(remain) + 's'
    var sig = text + '|' + pending.length
    if (sig === app.sigs.jobs) return
    app.sigs.jobs = sig
    box.innerHTML = '<span class="spinner"></span><span>' + esc(text) + '</span>'
    box.title = text
    box.classList.remove('hidden')
    updateListFade()
  }

  function ruleBadgeForClip(clip) {
    // 优先使用成片自带的具体标签（如「抢男爵」「抢远古龙」「五杀」「阵亡」），最直观
    if (clip.label) return String(clip.label).slice(0, 6)
    if (clip.manual || !clip.ruleIds || !clip.ruleIds.length) return '手动'
    var firstId = clip.ruleIds[0]
    if (SHORT_RULE_NAMES[firstId]) return SHORT_RULE_NAMES[firstId]
    var defs = (app.state && app.state.ruleDefs) || []
    for (var i = 0; i < defs.length; i += 1) {
      if (defs[i].id === firstId && defs[i].name) return String(defs[i].name).slice(0, 4)
    }
    return '自动'
  }

  function updateListFade(listEl) {
    var el = listEl || $('clip-list')
    if (!el) return
    var canScrollMore = el.scrollHeight - el.clientHeight - el.scrollTop > 4
    el.classList.toggle('at-bottom', !canScrollMore)
  }

  function renderUsage(state) {
    var clips = state.clips || []
    var total = state.clipsTotalBytes != null
      ? Number(state.clipsTotalBytes)
      : clips.reduce(function (acc, c) { return acc + (Number(c.size) || 0) }, 0)
    if (!isFinite(total) || total < 0) total = 0
    var limit = Number(state.clipsLimitBytes) > 0 ? Number(state.clipsLimitBytes) : DEFAULT_LIMIT_BYTES
    var text = formatBytes(total) + ' / ' + formatBytes(limit)
    var near = total >= limit * 0.8
    var sig = text + '|' + near
    if (sig === app.sigs.usage) return
    app.sigs.usage = sig
    var el = $('storage-usage')
    el.textContent = text
    el.classList.toggle('is-near-limit', near)
    el.title = '已保存成片总占用：' + formatBytes(total) + '\n存储上限：' + formatBytes(limit) +
      '（超出后自动从最旧的开始清理至约 ' + formatBytes(limit * 0.8) + '，不会删掉全部）'
  }

  function renderList(state) {
    renderUsage(state)
    var clips = state.clips || []
    var shown = clips.slice(0, MAX_CARD_CLIPS)
    var parts = shown.map(function (c) {
      return [c.id, c.fileName, c.label, (c.ruleIds || []).join('/'), c.createdAt, c.durationSec, c.size, c.partial ? 1 : 0, app.openingIds[c.id] ? 1 : 0].join(':')
    })
    var pureSig = parts.join('|') + '#' + clips.length
    if (pureSig === app.sigs.list) return
    app.sigs.list = pureSig

    $('history-title').textContent = clips.length > MAX_CARD_CLIPS ? '剪辑记录（最近 10 条）' : '剪辑记录'
    $('history-title').title = clips.length > MAX_CARD_CLIPS
      ? ('共保存 ' + clips.length + ' 条成片，此处可滚动查看最近 10 条；全部记录见「录制」页')
      : '点文件名在文件管理器中定位该成片'

    var listEl = $('clip-list')
    var prevScroll = listEl.scrollTop
    if (!shown.length) {
      listEl.innerHTML = '<div class="empty-box"><div>还没有保存的成片</div>' +
        '<div class="empty-sub">打出精彩操作会自动剪辑，也可在顶栏「录制」页手动保存</div></div>'
      updateListFade(listEl)
      return
    }

    var playSvg = '<svg class="clip-play" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><path d="M3 1.8v8.4L10 6 3 1.8z"/></svg>'
    var html = ''
    shown.forEach(function (c) {
      var dur = c.durationSec ? Math.round(Number(c.durationSec)) : 0
      var tip = '点击在文件管理器中定位：\n' + (c.fileName || '')
      html += '<button type="button" class="clip-item' + (app.openingIds[c.id] ? ' is-opening' : '') + '" ' +
        'data-clip-id="' + esc(c.id) + '" title="' + esc(tip) + '">' +
        '<div class="clip-file-line">' + playSvg + '<span class="clip-file">' + esc(c.fileName || c.id) + '</span></div>' +
        '<div class="clip-meta"><span class="tag">' + esc(ruleBadgeForClip(c)) + '</span>' +
        '<span>·</span><span>' + esc(formatTimeShort(c.createdAt)) + '</span>' +
        '<span>·</span><span>' + dur + 's</span>' +
        '<span>·</span><span>' + esc(formatBytes(c.size)) + '</span></div>' +
        '</button>'
    })
    listEl.innerHTML = html
    listEl.scrollTop = prevScroll
    updateListFade(listEl)
  }

  function applyState(state) {
    if (!state || typeof state !== 'object') return
    app.state = state
    renderTop(state)
    renderRules(state)
    renderActiveJobs(state)
    renderList(state)
  }

  function refreshState() {
    if (app.refreshInFlight) return Promise.resolve()
    app.refreshInFlight = true
    return backend('state.get', {}).then(function (s) {
      applyState(s)
    }).catch(function (err) {
      $('status-sub').textContent = '后端连接异常：' + ((err && err.message) || err)
      $('status-sub').title = $('status-sub').textContent
    }).then(function () { app.refreshInFlight = false })
  }

  function bindEvents() {
    $('clip-list').addEventListener('scroll', function () { updateListFade(this) }, { passive: true })
    window.addEventListener('resize', function () { updateListFade() })

    // 规则开关（事件委托）
    $('rules-grid').addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-rule-id]') : null
      if (!btn) return
      var id = btn.getAttribute('data-rule-id')
      if (app.pendingRules[id]) return
      var cur = app.state && app.state.settings && app.state.settings.rules && app.state.settings.rules[id]
      var nextEnabled = !(cur ? cur.enabled !== false : true)
      app.pendingRules[id] = true
      renderRules(app.state)

      backend('rules.update', { id: id, enabled: nextEnabled }).then(function (s) {
        delete app.pendingRules[id]
        applyState(s)
      }).catch(function (err) {
        delete app.pendingRules[id]
        if (app.state) renderRules(app.state)
        toast('切换规则失败：' + ((err && err.message) || err), true)
      })
    })

    // 总开关（button role="switch"，无 label 合成点击问题）
    $('enable-btn').addEventListener('click', function () {
      if (app.pendingEnable) return
      var curEnabled = app.state && app.state.settings ? app.state.settings.enabled !== false : true
      var nextEnabled = !curEnabled
      app.pendingEnable = true
      $('enable-btn').classList.add('is-busy')
      backend('settings.update', { enabled: nextEnabled }).then(function (s) {
        app.pendingEnable = false
        applyState(s)
      }).catch(function (err) {
        app.pendingEnable = false
        if (app.state) applyState(app.state)
        toast('切换失败：' + ((err && err.message) || err), true)
      })
    })

    // 点文件名在本地直接打开
    $('clip-list').addEventListener('click', function (e) {
      var item = e.target && e.target.closest ? e.target.closest('[data-clip-id]') : null
      if (!item) return
      var id = item.getAttribute('data-clip-id')
      if (app.openingIds[id]) return
      app.openingIds[id] = true
      item.classList.add('is-opening')
      backend('clips.open', { id: id }).then(function (r) {
        delete app.openingIds[id]
        item.classList.remove('is-opening')
        if (r && r.ok === false) {
          toast(r.error || '打开失败', true)
          return
        }
        toast('已在文件管理器中定位', false)
      }).catch(function (err) {
        delete app.openingIds[id]
        item.classList.remove('is-opening')
        toast(((err && err.message) || String(err)), true)
      })
    })
  }

  function init() {
    if (!window.lbPlugin) {
      $('status-sub').textContent = '未检测到宿主插件环境（请在 LeagueBuddy 中打开）'
      return
    }
    app.sdk = window.lbPlugin
    withTimeout(app.sdk.ready, 8000, 'SDK 握手').then(function () {
      bindEvents()
      return backend('state.get', {})
    }).then(function (s) {
      applyState(s)
      app.sdk.on('backend.event', function (payload) {
        if (payload && payload.channel === 'state' && payload.payload) {
          applyState(payload.payload)
        } else if (payload && payload.channel === 'clip-saved') {
          refreshState()
        }
      })
      setInterval(function () {
        if (!document.hidden) refreshState()
      }, 2500)
    }).catch(function (err) {
      $('status-inline-text').textContent = '未连接'
      $('status-inline').className = 'status-inline is-bad'
      $('status-sub').textContent = '后端启动中或连接失败：' + ((err && err.message) || err)
      setInterval(function () {
        if (!document.hidden) refreshState()
      }, 3000)
    })
  }

  init()
})()
