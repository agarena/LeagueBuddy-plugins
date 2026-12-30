(function () {
  'use strict'

  var app = {
    sdk: null,
    base: '',
    token: '',
    state: null,
    toastTimer: null,
    polling: false,
    playingId: null
  }

  function $(id) { return document.getElementById(id) }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }
  function isFocused(el) { return el && document.activeElement === el }

  function toast(msg) {
    var el = $('toast')
    el.textContent = msg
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

  function setValIfNotFocused(el, value) {
    if (!el || isFocused(el)) return
    el.value = value == null ? '' : String(value)
  }

  function formatBytes(n) {
    var v = Number(n) || 0
    if (v >= 1024 * 1024 * 1024) return (v / 1073741824).toFixed(2) + ' GB'
    if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB'
    if (v >= 1024) return (v / 1024).toFixed(0) + ' KB'
    return v + ' B'
  }

  function formatTime(ts) {
    try {
      var d = new Date(Number(ts))
      function p(n) { return String(n).padStart(2, '0') }
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    } catch (_) { return String(ts) }
  }

  function applyState(state) {
    if (!state || typeof state !== 'object') return
    app.state = state
    render()
  }

  function renderRules(state) {
    var grid = $('rules-grid')
    if (grid.contains(document.activeElement)) return // 正在输入时保留 DOM，失焦后再刷新
    var defs = state.ruleDefs || []
    var rsettings = (state.settings && state.settings.rules) || {}
    // 保留已有卡片 DOM 以避免闪烁，简单起见直接重建但跳过聚焦检查
    var html = ''
    defs.forEach(function (def) {
      var cfg = rsettings[def.id] || { enabled: true }
      var scopeHtml = ''
      if (def.scopes && def.scopes.length) {
        scopeHtml = '<label>范围 <select data-rule="' + esc(def.id) + '" data-rfield="scope">'
        def.scopes.forEach(function (s) {
          scopeHtml += '<option value="' + esc(s.value) + '"' + (cfg.scope === s.value ? ' selected' : '') + '>' + esc(s.label) + '</option>'
        })
        scopeHtml += '</select></label>'
      }
      html += '<div class="rule-card' + (cfg.enabled === false ? ' disabled' : '') + '">' +
        '<div class="rule-head">' +
          '<label><input type="checkbox" data-rule="' + esc(def.id) + '" data-rfield="enabled"' + (cfg.enabled !== false ? ' checked' : '') + '> ' + esc(def.name) + '</label>' +
        '</div>' +
        '<div class="rule-desc">' + esc(def.desc) + '</div>' +
        '<div class="rule-opts">' +
          scopeHtml +
          '<label>pre <input type="number" min="0" max="60" step="1" placeholder="全局" data-rule="' + esc(def.id) + '" data-rfield="preSeconds" value="' + (cfg.preSeconds == null ? '' : esc(cfg.preSeconds)) + '"></label>' +
          '<label>post <input type="number" min="0" max="60" step="1" placeholder="全局" data-rule="' + esc(def.id) + '" data-rfield="postSeconds" value="' + (cfg.postSeconds == null ? '' : esc(cfg.postSeconds)) + '"></label>' +
        '</div>' +
      '</div>'
    })
    if (!grid.contains(document.activeElement) || !grid.querySelector('[data-rule]')) {
      grid.innerHTML = html
    } else {
      // 聚焦在输入框内时仅同步非聚焦元素
      grid.innerHTML = html
    }
  }

  function render() {
    var s = app.state
    if (!s) return
    var rec = s.recorder || {}
    var live = s.live || {}
    var settings = s.settings || {}

    var enabled = settings.enabled !== false
    $('btn-toggle-enabled').textContent = enabled ? '录制中（点击停止）' : '已停止（点击开始）'

    var srcText = rec.sourceMode === 'gfxcapture' ? '游戏窗口 gfxcapture' : ('显示器 ddagrab (' + (settings.monitorIndex || 0) + ')')
    $('st-source').textContent = srcText
    $('st-source-desc').textContent = rec.status === 'running' ? ('状态正常 · 已运行 ' + (rec.uptimeSec || 0) + ' 秒') : (rec.detail || rec.status || '-')

    $('st-encoder').textContent = rec.encoder ? rec.encoder.label : '检测中...'
    $('st-encoder-desc').textContent = (rec.width || 1920) + '×' + (rec.height || 1080) + '@60fps · 重启 ' + (rec.totalRestarts || 0) + ' 次'

    var audio = rec.audio || {}
    if (!rec.hasAudio && enabled && rec.status === 'running') {
      $('st-audio').textContent = '未启用/无声兜底'
    } else {
      $('st-audio').textContent = audio.status === 'running' ? '系统声音环回正常' : (audio.status || '-')
    }
    $('st-audio-desc').textContent = audio.detail || 'AAC 48kHz 立体声'

    var ring = rec.ring || {}
    $('st-ring').textContent = (ring.closedSegments || 0) + ' 段闭合 / ' + formatBytes(ring.bytes)
    $('st-ring-desc').textContent = '最近一段 ' + (ring.lastClosedAgeSec != null ? ring.lastClosedAgeSec + ' 秒前' : '-') + ' · 保留 ' + (settings.ringSeconds || 90) + ' 秒'

    $('st-live').textContent = live.connected ? '已连接对局' : '未在对局中'
    $('st-live-desc').textContent = live.connected
      ? ('时间 ' + Math.round(live.gameTime || 0) + 's · ' + (live.mapName || '') + ' · ' + (live.selfName || ''))
      : ('127.0.0.1:2999 每 1s 轮询 · 进游戏自动识别')

    // 提示条
    var banner = $('banner-notice')
    if (rec.fallbackReason) {
      banner.textContent = '提示：' + rec.fallbackReason
      banner.className = 'notice warn'
    } else if (rec.status === 'error' || rec.lastError) {
      banner.textContent = '录制器提示：' + (rec.lastError || rec.detail || '异常')
      banner.className = 'notice warn'
    } else {
      banner.className = 'notice hidden'
    }

    // 设置输入框（不覆盖正在聚焦输入的框）
    setValIfNotFocused($('inp-pre'), settings.preSeconds)
    setValIfNotFocused($('inp-post'), settings.postSeconds)
    setValIfNotFocused($('inp-mpre'), settings.manualPreSeconds)
    setValIfNotFocused($('inp-mpost'), settings.manualPostSeconds)
    setValIfNotFocused($('inp-monitor'), settings.monitorIndex)
    setValIfNotFocused($('inp-winexe'), settings.gameWindowExe)
    setValIfNotFocused($('inp-ffmpeg'), settings.ffmpegPath)
    var cm = $('inp-capture-mode')
    if (!isFocused(cm)) cm.value = settings.captureMode || 'auto'
    var rs = $('inp-resolution')
    if (!isFocused(rs)) rs.value = settings.resolution || '1920x1080'
    var ca = $('chk-audio')
    if (!isFocused(ca)) ca.checked = settings.audioEnabled !== false

    renderRules(s)

    // FFmpeg 信息与编码器烟测结果
    var ff = rec.ffmpeg || {}
    var cap = ff.capabilities || {}
    $('ffmpeg-info').textContent = '当前 ffmpeg：' + (ff.path || '-') + '（' + (ff.source || '') + '）版本 ' + (ff.version || '-') +
      ' · gfxcapture=' + !!cap.gfxcapture + ' · dup_frames=' + !!cap.dupFrames + ' · libx264=' + !!cap.libx264
    var testedHtml = ''
    ;(rec.testedEncoders || []).forEach(function (t) {
      testedHtml += '<span class="tag ' + (t.ok ? 'ok' : 'bad') + '">' + esc(t.id) + (t.ok ? ' 可用' : ' 跳过') + '</span>'
    })
    $('tested-list').innerHTML = testedHtml

    // 进行中任务
    var jobs = s.activeJobs || []
    $('jobs-hint').textContent = jobs.length ? ('共 ' + jobs.length + ' 个任务') : ''
    if (jobs.length) {
      $('jobs-list').innerHTML = jobs.map(function (j) {
        var stText = j.status === 'slicing' ? '正在无损拼接...' : ('等待 post-roll 结束（约 ' + j.remainSec + ' 秒后选段）')
        return '<div class="job-item"><div><strong>' + esc(j.label) + '</strong><div class="job-meta">' + esc(stText) + '</div></div>' +
          (j.partial ? '<span class="tag bad">部分覆盖</span>' : '') + '</div>'
      }).join('')
    } else {
      $('jobs-list').innerHTML = '<div class="empty">暂无进行中的切片任务</div>'
    }

    var fails = (s.recentJobs || []).filter(function (j) { return j.status === 'failed' }).slice(0, 5)
    $('failed-list').innerHTML = fails.map(function (j) {
      return '<div>失败：' + esc(j.label) + ' — ' + esc(j.error || '') + '</div>'
    }).join('')

    // 已保存片段（保留正在播放的 video 不被重建打断）
    var clips = s.clips || []
    var listEl = $('clips-list')
    var activeVideo = listEl.querySelector('video')
    if (activeVideo && !activeVideo.paused && !activeVideo.ended) {
      // 正在播放：只更新顶部状态栏即可，不动列表 DOM
      return
    }
    if (!clips.length) {
      listEl.innerHTML = '<div class="empty">还没有保存过片段（触发规则或点击上方「手动存片段」即可生成）</div>'
      return
    }
    listEl.innerHTML = clips.map(function (c) {
      return '<div class="clip-item" data-clip-row="' + esc(c.id) + '">' +
        '<div class="clip-row">' +
          '<div class="clip-main">' +
            '<div class="clip-title">' + esc(c.label) + (c.manual ? ' <span class="tag">手动</span>' : '') + (c.partial ? ' <span class="tag bad">部分覆盖</span>' : '') + '</div>' +
            '<div class="clip-sub">' + esc(formatTime(c.createdAt)) + ' · ' + (c.durationSec || 0) + 's · ' + formatBytes(c.size) + ' · ' + (c.segmentCount || 0) + ' 段 · ' + esc(c.fileName) + '</div>' +
          '</div>' +
          '<div class="clip-actions">' +
            '<button class="btn sm primary" data-action="play" data-id="' + esc(c.id) + '">播放</button>' +
            '<button class="btn sm" data-action="folder" data-id="' + esc(c.id) + '">所在位置</button>' +
            '<button class="btn sm danger" data-action="delete" data-id="' + esc(c.id) + '">删除</button>' +
          '</div>' +
        '</div>' +
        '<div class="clip-video-wrap" id="video-wrap-' + esc(c.id) + '"></div>' +
      '</div>'
    }).join('')
  }

  function onSettingsFieldChange(el) {
    var key = el.getAttribute('data-setting')
    if (!key) return
    var val
    if (el.type === 'checkbox') val = el.checked
    else if (el.type === 'number') val = el.value === '' ? undefined : Number(el.value)
    else val = el.value
    if (val === undefined) return
    var patch = {}
    patch[key] = val
    backend('settings.update', patch).then(applyState).catch(function (e) { toast('保存设置失败：' + e.message) })
  }

  function onRuleFieldChange(el) {
    var rid = el.getAttribute('data-rule')
    var field = el.getAttribute('data-rfield')
    if (!rid || !field || !app.state) return
    var cur = (app.state.settings.rules && app.state.settings.rules[rid]) || {}
    var val
    if (field === 'enabled') val = el.checked
    else if (field === 'scope') val = el.value
    else {
      val = el.value === '' ? null : Number(el.value)
      if (val != null && !isFinite(val)) val = null
    }
    var rulePatch = { enabled: cur.enabled, scope: cur.scope, preSeconds: cur.preSeconds, postSeconds: cur.postSeconds }
    rulePatch[field] = val
    var rulesPatch = {}
    rulesPatch[rid] = rulePatch
    backend('settings.update', { rules: rulesPatch }).then(applyState).catch(function (e) { toast('规则保存失败：' + e.message) })
  }

  function bindEvents() {
    document.addEventListener('change', function (e) {
      var t = e.target
      if (!t) return
      if (t.hasAttribute('data-setting')) onSettingsFieldChange(t)
      if (t.hasAttribute('data-rule')) onRuleFieldChange(t)
    })
    document.addEventListener('blur', function (e) {
      var t = e.target
      if (t && t.hasAttribute && t.hasAttribute('data-rule') && t.getAttribute('data-rfield') !== 'enabled') {
        onRuleFieldChange(t)
      }
    }, true)

    $('btn-toggle-enabled').addEventListener('click', function () {
      if (!app.state) return
      var next = !(app.state.settings && app.state.settings.enabled !== false)
      backend('settings.update', { enabled: next }).then(applyState).catch(function (e) { toast(e.message) })
    })
    $('btn-restart').addEventListener('click', function () {
      backend('recorder.restart', {}).then(function () { toast('已发起录制器重启') }).catch(function (e) { toast(e.message) })
    })
    $('btn-redetect').addEventListener('click', function () {
      backend('tools.redetect', {}).then(function () { toast('后台重新检测编码器中...') }).catch(function (e) { toast(e.message) })
    })
    $('btn-save-manual').addEventListener('click', function () {
      var pre = Number($('inp-mpre').value)
      var post = Number($('inp-mpost').value)
      var params = {}
      if (isFinite(pre)) params.preSeconds = pre
      if (isFinite(post)) params.postSeconds = post
      backend('clip.saveNow', params).then(function (r) {
        toast('已提交手动存片段（post-roll 约 ' + (r.waitPostRollSec || 0) + ' 秒后出片）')
        return refreshState()
      }).catch(function (e) {
        toast('提交手动片段失败：' + e.message)
        refreshState().catch(function () {})
      })
    })
    $('btn-open-folder').addEventListener('click', function () {
      backend('clips.openFolder', {}).catch(function (e) { toast(e.message) })
    })

    $('clips-list').addEventListener('click', function (e) {
      var btn = e.target
      while (btn && btn !== this && !btn.getAttribute('data-action')) btn = btn.parentNode
      if (!btn || !btn.getAttribute) return
      var action = btn.getAttribute('data-action')
      var id = btn.getAttribute('data-id')
      if (!id) return
      if (action === 'play') {
        var wrap = $('video-wrap-' + id)
        if (!wrap) return
        var existing = wrap.querySelector('video')
        if (existing) {
          existing.paused ? existing.play() : existing.pause()
          return
        }
        var v = document.createElement('video')
        v.controls = true
        v.preload = 'metadata'
        v.src = app.base + '/api/clips/stream?id=' + encodeURIComponent(id) + '&token=' + encodeURIComponent(app.token)
        wrap.innerHTML = ''
        wrap.appendChild(v)
        v.play().catch(function () {})
      } else if (action === 'folder') {
        backend('clips.openFolder', { id: id }).catch(function (e) { toast(e.message) })
      } else if (action === 'delete') {
        backend('clips.delete', { id: id }).then(function () {
          toast('已删除片段')
          return refreshState()
        }).catch(function (e) { toast('删除失败：' + e.message) })
      }
    })
  }

  function refreshState() {
    return backend('state.get', {}).then(function (s) {
      applyState(s)
      return s
    })
  }

  function init() {
    if (!window.lbPlugin) {
      toast('宿主 SDK 未加载')
      return
    }
    app.sdk = window.lbPlugin
    withTimeout(app.sdk.ready, 8000, 'SDK 握手').then(function () {
      return backend('server.info', {})
    }).then(function (info) {
      app.base = info.baseUrl
      app.token = info.token
      bindEvents()

      app.sdk.on('backend.event', function (payload) {
        if (payload && payload.channel === 'state' && payload.payload) {
          applyState(payload.payload)
        } else if (payload && payload.channel === 'clip-saved') {
          toast('新片段已生成：' + (payload.payload && payload.payload.label ? payload.payload.label : '片段'))
          refreshState().catch(function () {})
        }
      })

      return refreshState()
    }).then(function () {
      setInterval(function () {
        if (document.hidden || app.polling) return
        app.polling = true
        refreshState().catch(function () {}).finally(function () { app.polling = false })
      }, 2500)
    }).catch(function (err) {
      $('subtitle').textContent = '后端连接失败：' + ((err && err.message) || err)
      toast('后端连接失败：' + ((err && err.message) || err))
    })
  }

  init()
})()
