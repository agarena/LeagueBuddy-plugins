(function () {
  'use strict';

  var DECK = window.LB_WORD_DECK || { books: [], words: [] };
  var wordMap = {};
  var bookMap = {};
  DECK.words.forEach(function (w) { wordMap[w.id] = w; });
  DECK.books.forEach(function (b) { bookMap[b.id] = b; });

  // 艾宾浩斯常用复习阶梯：第 1~6 阶段分别间隔 1/2/4/7/15/30 天，答错回第 0 阶当天重练。
  var STAGE_DAYS = [0, 1, 2, 4, 7, 15, 30];
  var GOAL_STEPS = [10, 20, 30, 50, 80, 100, 120];
  function normGoal(g) {
    var n = Number(g);
    var best = GOAL_STEPS[0];
    var bestDist = Math.abs(n - best);
    for (var i = 1; i < GOAL_STEPS.length; i++) {
      var d = Math.abs(n - GOAL_STEPS[i]);
      if (d < bestDist) { bestDist = d; best = GOAL_STEPS[i]; }
    }
    return best;
  }
  var KEYS = {
    prefs: 'wc.prefs.v1',
    progress: 'wc.progress.v1',
    meta: 'wc.meta.v1',
    stars: 'wc.stars.v1',
    wrong: 'wc.wrong.v1'
  };

  var state = {
    prefs: { book: 'cet4', direction: 'en2zh', goal: 10, accent: 'us', autoSpeak: true },
    progress: {},
    meta: { history: {} },
    stars: [],
    wrong: {},
    view: 'home',
    listType: 'wrong',
    session: null,
    audioInfo: '真人发音服务连接中…',
    audioReady: false,
    audioDirect: false
  };

  var currentAudio = null;
  var currentAudioKey = '';
  var playSeq = 0;
  var toastTimer = null;

  function $(sel) { return document.querySelector(sel); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function shuffle(arr) {
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i -= 1) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }
  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function dateStr(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function todayStr() { return dateStr(new Date()); }
  function addDays(day, n) {
    var p = day.split('-');
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    d.setDate(d.getDate() + n);
    return dateStr(d);
  }
  function todayRec(create) {
    var k = todayStr();
    if (!state.meta.history) state.meta.history = {};
    if (!state.meta.history[k] && create) {
      state.meta.history[k] = { doneIds: [], attempts: 0, ok: 0, checked: false };
    }
    return state.meta.history[k] || { doneIds: [], attempts: 0, ok: 0, checked: false };
  }
  function isStarred(id) { return state.stars.indexOf(id) >= 0; }
  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.add('is-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('is-show'); }, 2200);
  }

  function sget(key) {
    return lbPlugin.call('storage.get', { key: key }).then(function (r) { return r ? r.value : null; });
  }
  function broadcastPrefs(extra) {
    if (location.protocol === 'file:') return Promise.resolve();
    var payload = {
      book: state.prefs.book,
      direction: state.prefs.direction,
      goal: state.prefs.goal,
      accent: state.prefs.accent,
      autoSpeak: state.prefs.autoSpeak
    };
    if (extra) Object.keys(extra).forEach(function (k) { payload[k] = extra[k]; });
    return lbPlugin.backend.call('ui.broadcastPrefs', payload).catch(function () {});
  }

  function sset(key, value) {
    return lbPlugin.call('storage.set', { key: key, value: value }).catch(function (err) {
      toast('记录保存失败：' + (err && err.message ? err.message : '未知错误'));
    });
  }

  function computeStreak() {
    var cursor = todayStr();
    var todayChecked = !!todayRec(false).checked;
    if (!todayChecked) cursor = addDays(cursor, -1);
    var count = 0;
    while (state.meta.history[cursor] && state.meta.history[cursor].checked && count < 9999) {
      count += 1;
      cursor = addDays(cursor, -1);
    }
    return count;
  }

  function last7Days() {
    var out = [];
    var labels = ['日', '一', '二', '三', '四', '五', '六'];
    var names = ['日', '一', '二', '三', '四', '五', '六'];
    for (var i = 6; i >= 0; i -= 1) {
      var ds = addDays(todayStr(), -i);
      var d = new Date(ds + 'T00:00:00');
      out.push({
        date: ds,
        label: i === 0 ? '今' : labels[d.getDay()],
        full: names[d.getDay()],
        done: !!(state.meta.history[ds] && state.meta.history[ds].checked),
        today: i === 0
      });
    }
    return out;
  }

  var bookIdsCache = {};
  var bookObjsCache = {};
  var posObjsCache = {};
  DECK.words.forEach(function (w) {
    var k = w.pos || '';
    if (!posObjsCache[k]) posObjsCache[k] = [];
    posObjsCache[k].push(w);
  });
  function bookWordIds(bookId) {
    if (!bookIdsCache[bookId]) {
      var b = bookMap[bookId] || DECK.books[0];
      bookIdsCache[bookId] = b ? b.words.filter(function (id) { return !!wordMap[id]; }) : [];
    }
    return bookIdsCache[bookId];
  }
  function bookWordObjs(bookId) {
    if (!bookObjsCache[bookId]) bookObjsCache[bookId] = bookWordIds(bookId).map(function (id) { return wordMap[id]; }).filter(Boolean);
    return bookObjsCache[bookId];
  }
  function shortGloss(g) {
    var first = String(g || '').split(/[，,；;]/)[0].trim();
    return first || String(g || '');
  }
  function sampleFrom(list, n, excludeIds, outIds) {
    var added = 0, guard = 0;
    if (!list || !list.length) return added;
    while (added < n && guard < 200) {
      guard += 1;
      var w = list[Math.floor(Math.random() * list.length)];
      if (!w || excludeIds.indexOf(w.id) >= 0 || outIds.indexOf(w.id) >= 0) continue;
      outIds.push(w.id);
      added += 1;
    }
    return added;
  }
  function dueIds(bookId) {
    var today = todayStr();
    return bookWordIds(bookId).filter(function (id) {
      var p = state.progress[id];
      return p && p.seen > 0 && p.next && p.next <= today;
    }).sort(function (a, b) { return state.progress[a].next < state.progress[b].next ? -1 : 1; });
  }

  function buildPlanIds() {
    var ids = bookWordIds(state.prefs.book);
    var done = todayRec(false).doneIds || [];
    var groupSize = Math.min(10, state.prefs.goal);
    var picked = [];
    function take(list) {
      list.forEach(function (id) {
        if (picked.length < groupSize && picked.indexOf(id) < 0 && done.indexOf(id) < 0) picked.push(id);
      });
    }
    take(dueIds(state.prefs.book));
    take(ids.filter(function (id) { var p = state.progress[id]; return !p || !p.seen; }));
    take(ids);
    if (picked.length < groupSize) {
      take(ids.filter(function (id) { return picked.indexOf(id) < 0; }));
    }
    return picked;
  }

  function pickOptions(word) {
    var bPool = bookWordObjs(state.prefs.book);
    var sameBookPos = bPool.filter(function (w) { return w.pos === word.pos && w.id !== word.id; });
    var samePosAll = posObjsCache[word.pos || ''] || [];
    var outIds = [word.id];
    sampleFrom(sameBookPos, 2, [word.id], outIds);
    if (outIds.length < 4) sampleFrom(samePosAll, 4 - outIds.length, [word.id], outIds);
    if (outIds.length < 4) sampleFrom(DECK.words, 4 - outIds.length, [word.id], outIds);
    return shuffle(outIds);
  }

  function speakerSvg() {
    return '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2h2.4L8 3.6v8.8L4.9 9.8H2.5z"/><path d="M10.5 5.6a3.5 3.5 0 010 4.8M12.2 4a6 6 0 010 8"/></svg>';
  }
  function starSvg(on) {
    return '<svg viewBox="0 0 16 16" width="16" height="16" fill="' + (on ? 'currentColor' : 'none') + '" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M8 2.2l1.8 3.7 4.1.6-3 2.9.7 4.1L8 11.6l-3.6 1.9.7-4.1-3-2.9 4.1-.6z"/></svg>';
  }

  function stopAudio() {
    playSeq += 1;
    if (currentAudio) {
      try { currentAudio.pause(); currentAudio.src = ''; } catch (e) {}
      currentAudio = null;
    }
    if (window.speechSynthesis) { try { window.speechSynthesis.cancel(); } catch (e) {} }
  }

  function pickVoice(accent) {
    if (!window.speechSynthesis) return null;
    var voices = window.speechSynthesis.getVoices() || [];
    var want = accent === 'uk' ? 'en-gb' : 'en-us';
    var best = null, score = -1;
    voices.forEach(function (v) {
      var lang = String(v.lang || '').toLowerCase();
      if (lang.indexOf('en') !== 0) return;
      var s = lang === want ? 30 : 10;
      if (/natural|online|neural|google/i.test(v.name)) s += 5;
      if (s > score) { score = s; best = v; }
    });
    return best;
  }

  function speakBrowser(text, isSentence, note) {
    if (!window.speechSynthesis) {
      toast('当前环境不支持系统语音朗读');
      return;
    }
    try {
      window.speechSynthesis.cancel();
      var u = new SpeechSynthesisUtterance(text);
      var v = pickVoice(state.prefs.accent);
      if (v) u.voice = v;
      u.lang = (v && v.lang) || (state.prefs.accent === 'uk' ? 'en-GB' : 'en-US');
      u.rate = isSentence ? 0.95 : 0.9;
      u.pitch = 1;
      if (note) state.audioInfo = note;
      setTimeout(function () {
        try { window.speechSynthesis.speak(u); } catch (e) {}
      }, 70);
      if (note) renderAudioNoteOnly();
    } catch (e) {}
  }

  function playWord(text, accent, force, buttonLabel) {
    if (!text) return;
    accent = accent || state.prefs.accent;
    if (!force && !state.prefs.autoSpeak) return;
    var audioKey = text + '|' + accent;
    if (!force && currentAudio && currentAudioKey === audioKey && !currentAudio.paused && !currentAudio.ended) return;
    stopAudio();
    currentAudioKey = audioKey;
    var seq = ++playSeq;
    var fellBack = false;
    var audio = new Audio();
    currentAudio = audio;

    function fallback(reason) {
      if (fellBack || seq !== playSeq) return;
      fellBack = true;
      clearTimeout(timer);
      try { audio.pause(); } catch (e) {}
      speakBrowser(text, false, '真人发音暂不可用，已切到系统语音');
    }

    var timer = setTimeout(function () { fallback('timeout'); }, 8000);
    audio.onplaying = function () {
      if (seq !== playSeq) return;
      clearTimeout(timer);
      state.audioInfo = '真人发音播放中…';
      renderAudioNoteOnly();
    };
    audio.onended = function () {
      if (seq !== playSeq) return;
      state.audioInfo = state.audioDirect ? '真人发音播放正常（浏览器直连）' : '真人发音服务正常（听过自动缓存）';
      renderAudioNoteOnly();
    };
    audio.onerror = function () { fallback('error'); };
    state.audioInfo = '正在加载真人发音…';
    renderAudioNoteOnly();

    lbPlugin.backend.call('audio.url', { text: text, accent: accent }).then(function (r) {
      if (seq !== playSeq) return;
      url = r.url;
      audio.src = url;
      var p = audio.play();
      if (p && p.catch) p.catch(function (err) {
        if (err && err.name === 'NotAllowedError') {
          clearTimeout(timer);
          state.audioInfo = '浏览器拦截了自动播放，请点一下小喇叭';
          renderAudioNoteOnly();
        } else fallback('play');
      });
    }).catch(function () { fallback('backend'); });
    var url = '';
  }

  function speakSentence(text) {
    stopAudio();
    speakBrowser(text, true, '');
  }

  function renderAudioNoteOnly() {
    var nodes = document.querySelectorAll('[data-role="audio-status"]');
    for (var i = 0; i < nodes.length; i += 1) nodes[i].textContent = state.audioInfo;
  }

  function showOnly(id) {
    var ids = ['view-home', 'view-quiz', 'view-result', 'view-list'];
    ids.forEach(function (vid) { $('#' + vid).hidden = vid !== id; });
  }

  function updateChrome() {
    $('#wrongCount').textContent = String(Object.keys(state.wrong).length);
    $('#starCount').textContent = String(state.stars.length);
    var tagMap = { home: '今日学习', quiz: '答题练习', result: '本轮结算', list: state.listType === 'wrong' ? '错题本' : '收藏夹' };
    $('#viewTag').textContent = tagMap[state.view] || '今日学习';
    $('#backBtn').hidden = state.view === 'home';
    var navs = document.querySelectorAll('.top-nav .nav-btn');
    for (var i = 0; i < navs.length; i += 1) {
      var n = navs[i].getAttribute('data-nav');
      var active = (state.view === 'home' || state.view === 'quiz' || state.view === 'result') ? n === 'home' : n === state.listType;
      navs[i].classList.toggle('is-active', active);
    }
  }

  function segHtml(action, options, current) {
    return '<div class="seg">' + options.map(function (opt) {
      return '<button type="button" class="seg-btn' + (current === opt[0] ? ' is-active' : '') + '" data-action="' + action + '" data-value="' + esc(opt[0]) + '">' + esc(opt[1]) + '</button>';
    }).join('') + '</div>';
  }

  function renderHome() {
    var tr = todayRec(false);
    var doneCount = Math.min(state.prefs.goal, tr.attempts || 0);
    var pct = Math.round(doneCount * 100 / state.prefs.goal);
    var streak = computeStreak();
    var due = dueIds(state.prefs.book);
    var wrongN = Object.keys(state.wrong).length;
    var book = bookMap[state.prefs.book];

    var dots = last7Days().map(function (d) {
      return '<div class="day-dot' + (d.done ? ' done' : '') + (d.today ? ' today' : '') + '" title="' + esc(d.date + (d.done ? ' 已打卡' : ' 未打卡')) + '"><i></i><span>' + esc(d.label) + '</span></div>';
    }).join('');

    var html = '<div class="stack">' +
      '<section class="card checkin-card">' +
        '<div class="checkin-left">' +
          '<div class="eyebrow"><span>今日打卡</span><span class="badge">' + esc(book.short) + '</span></div>' +
          '<div class="goal-line"><span class="goal-num">' + doneCount + ' / ' + state.prefs.goal + '</span><span class="goal-sub">' + (tr.checked ? '今日已完成打卡目标' : '今日已答题数 / 目标题数') + '</span></div>' +
          '<div class="progress-track"><div class="progress-fill" style="width:' + pct + '%"></div></div>' +
        '</div>' +
        '<div class="checkin-right">' +
          '<div class="streak-pill">连续打卡 ' + streak + ' 天</div>' +
          '<div class="dots">' + dots + '</div>' +
        '</div>' +
      '</section>' +

      '<section class="card form-grid">' +
        '<div class="form-line"><span class="form-label">选择词书</span>' + segHtml('set-book', DECK.books.map(function (b) { return [b.id, b.name]; }), state.prefs.book) + '</div>' +
        '<div class="form-line"><span class="form-label">出题方式</span>' + segHtml('set-dir', [['en2zh', '看英文选中文'], ['zh2en', '看中文选英文'], ['mixed', '两种混合']], state.prefs.direction) + '</div>' +
        '<div class="form-line goal-form-line"><span class="form-label">每日目标</span>' +
          '<div class="goal-slider-box"><input id="goalRange" class="goal-range" type="range" min="0" max="' + (GOAL_STEPS.length - 1) + '" step="1" value="' + GOAL_STEPS.indexOf(normGoal(state.prefs.goal)) + '" aria-label="每日目标滑块">' +
          '<div class="goal-ticks">' + GOAL_STEPS.map(function (n) { return '<span>' + n + '</span>'; }).join('') + '</div></div>' +
          '<span class="goal-value" id="goalValue">每日 ' + normGoal(state.prefs.goal) + ' 题</span>' +
        '</div>' +
        '<div class="form-line"><span class="form-label">发音设置</span>' +
          segHtml('set-accent', [['us', '美音'], ['uk', '英音']], state.prefs.accent) +
          '<label class="check-label"><input id="autoSpeakCheck" type="checkbox"' + (state.prefs.autoSpeak ? ' checked' : '') + '>自动朗读单词</label>' +
        '</div>' +
        '<div class="hint"><span data-role="audio-status">' + esc(state.audioInfo) + '</span><span class="dot-sep">·</span>复习阶梯：1 → 2 → 4 → 7 → 15 → 30 天</div>' +
      '</section>' +

      '<div class="stats-grid">' +
        '<div class="card stat-card"><button type="button" data-action="start-due"' + (due.length ? '' : ' disabled') + ' style="border:0;background:none;color:inherit;padding:0"><span>到期复习</span><b>' + due.length + '</b></button></div>' +
        '<div class="card stat-card"><button type="button" data-action="go-list" data-kind="wrong" style="border:0;background:none;color:inherit;padding:0"><span>错题本</span><b>' + wrongN + '</b></button></div>' +
        '<div class="card stat-card"><button type="button" data-action="go-list" data-kind="star" style="border:0;background:none;color:inherit;padding:0"><span>收藏夹</span><b>' + state.stars.length + '</b></button></div>' +
      '</div>' +

      '<div class="start-row">' +
        '<div><button type="button" class="btn btn-primary btn-lg" data-action="start-plan">' + (tr.checked ? '今日已打卡 · 再练一组' : '开始练习（今日目标 ' + state.prefs.goal + ' 题）') + '</button>' +
        '<div class="hint" style="margin-top:6px">' + esc(DECK.books.map(function (b) { return b.name + ' ' + b.words.length + ' 词'; }).join(' · ')) + '（内置词库，随插件自带；每日目标按当天累计答题数计算）</div></div>' +
        '<button type="button" class="btn" data-action="open-rules">查看艾宾浩斯规则</button>' +
      '</div>' +
    '</div>';
    $('#view-home').innerHTML = html;
  }

  function renderRules() {
    var html = '<div class="stack">' +
      '<section class="card">' +
        '<h2 style="margin:0 0 8px;font-size:15px">艾宾浩斯式复习怎么排</h2>' +
        '<div class="hint" style="color:var(--text-2);line-height:1.7">这里用的是轻量间隔重复（Leitner 阶梯），不引入复杂算法库：<br>' +
        '· 一个新词第一次答对后，按第 1 阶安排到 <b>1 天后</b>复习。<br>' +
        '· 复习答对就升一级：<b>2 天 → 4 天 → 7 天 → 15 天 → 30 天</b>。<br>' +
        '· 答错会退回第 0 阶，明天优先复习；本轮结算页可点「只练本轮错词」立即巩固。<br>' +
        '· 每天开始时先排「今天到期的复习词」，再补新词凑够每日目标。<br>' +
        '· 收藏和错题只是单独的练习入口，不会打乱艾宾浩斯复习排期。</div>' +
      '</section>' +
      '<div><button type="button" class="btn" data-action="close-rules">返回首页</button></div>' +
    '</div>';
    $('#view-home').innerHTML = html;
  }

  function startIds(ids, kind, label) {
    if (!ids.length) { toast('这里暂时没有可练的词'); return; }
    stopAudio();
    state.session = {
      kind: kind || 'plan',
      label: label || '今日练习',
      baseIds: ids.slice(),
      items: ids.slice(),
      retryAdded: {},
      idx: 0,
      answered: false,
      pickedIndex: -1,
      right: false,
      dir: 'en2zh',
      options: [],
      firstResults: {},
      firstWrongIds: [],
      note: ''
    };
    state.view = 'quiz';
    prepareQuestion();
  }

  function startPlan() {
    startIds(buildPlanIds(), 'plan', '今日练习');
  }

  function startDue() {
    var ids = dueIds(state.prefs.book);
    startIds(ids, 'due', '到期复习');
  }

  function prepareQuestion() {
    var s = state.session;
    if (!s || s.idx >= s.items.length) { endSession(); return; }
    var w = wordMap[s.items[s.idx]];
    s.dir = state.prefs.direction === 'mixed' ? (Math.random() < 0.5 ? 'en2zh' : 'zh2en') : state.prefs.direction;
    s.options = pickOptions(w);
    s.answered = false;
    s.pickedIndex = -1;
    s.right = false;
    s.note = '';
    render();
    if (s.dir === 'en2zh' && state.prefs.autoSpeak) {
      setTimeout(function () { playWord(w.w, state.prefs.accent, false); }, 40);
    }
  }

  function nextQuestion() {
    var s = state.session;
    if (!s) return;
    stopAudio();
    s.idx += 1;
    prepareQuestion();
  }

  function answer(index) {
    var s = state.session;
    if (!s || s.answered || state.view !== 'quiz') return;
    var w = wordMap[s.items[s.idx]];
    var chosen = wordMap[s.options[index]];
    if (!chosen) return;
    var ok = chosen.id === w.id;
    s.answered = true;
    s.pickedIndex = index;
    s.right = ok;

    if (!Object.prototype.hasOwnProperty.call(s.firstResults, w.id)) {
      s.firstResults[w.id] = ok;
      if (!ok) s.firstWrongIds.push(w.id);
    }

    var today = todayStr();
    var p = state.progress[w.id] || { seen: 0, correct: 0, wrong: 0, stage: 0, next: today, last: '' };
    p.seen = (p.seen || 0) + 1;
    p.last = today;
    if (ok) {
      p.correct = (p.correct || 0) + 1;
      p.stage = Math.min(6, (p.stage || 0) + 1);
      p.next = addDays(today, STAGE_DAYS[p.stage] || 30);
    } else {
      p.wrong = (p.wrong || 0) + 1;
      p.stage = 0;
      p.next = today;
    }
    state.progress[w.id] = p;

    s.note = '';
    if (!ok) {
      var wr = state.wrong[w.id] || { count: 0, last: '' };
      wr.count += 1;
      wr.last = today;
      state.wrong[w.id] = wr;
      s.note = '已自动加入错题本（结算页可重练）';
      sset(KEYS.wrong, state.wrong);
    } else if (s.kind === 'wrong' && Object.prototype.hasOwnProperty.call(state.wrong, w.id)) {
      delete state.wrong[w.id];
      s.note = '错题重练答对，已移出错题本';
      sset(KEYS.wrong, state.wrong);
    }

    var tr = todayRec(true);
    if (tr.doneIds.indexOf(w.id) < 0) tr.doneIds.push(w.id);
    tr.attempts += 1;
    if (ok) tr.ok += 1;
    if (!tr.checked && (tr.attempts || 0) >= state.prefs.goal) {
      tr.checked = true;
      s.justChecked = true;
      toast('今日目标完成，已自动打卡！');
    }

    sset(KEYS.progress, state.progress);
    sset(KEYS.meta, state.meta);
    render();
    if (state.prefs.autoSpeak) {
      setTimeout(function () { playWord(w.w, state.prefs.accent, false); }, 50);
    }
  }

  function endSession() {
    stopAudio();
    state.view = 'result';
    render();
  }

  function renderQuiz() {
    var s = state.session;
    if (!s) { state.view = 'home'; renderHome(); return; }
    var w = wordMap[s.items[s.idx]];
    var baseN = s.baseIds.length;
    var stepN = Math.min(s.idx + 1, baseN);
    var isRetry = s.idx >= baseN;
    var pct = Math.min(100, Math.round(s.idx * 100 / baseN));
    var on = isStarred(w.id);
    var top = '<div class="quiz-top">' +
      '<div class="quiz-step">' + esc(s.label) + ' · 第 ' + (s.idx + 1) + ' 题' + (isRetry ? '<span class="retry-tag">错词巩固</span>' : '') + '</div>' +
      '<div class="hint">计划 ' + baseN + ' 题<span class="dot-sep">·</span>本题进度 ' + (s.answered ? '已作答' : '作答中') + '</div>' +
    '</div><div class="progress-track" style="max-width:none;margin-bottom:10px"><div class="progress-fill" style="width:' + pct + '%"></div></div>';

    var prompt = '';
    if (s.dir === 'en2zh') {
      prompt = '<div class="prompt-word">' + esc(w.w) + '</div>' +
        '<div class="phonetic-line">' +
          '<span>英 /' + esc(w.uk.replace(/^\/+|\/+$/g, '')) + '/</span>' +
          '<button type="button" class="speak-btn is-small" data-action="speak-word" data-id="' + esc(w.id) + '" data-accent="uk" title="播放英音真人发音">' + speakerSvg() + '英音</button>' +
          '<span>美 /' + esc(w.us.replace(/^\/+|\/+$/g, '')) + '/</span>' +
          '<button type="button" class="speak-btn is-small" data-action="speak-word" data-id="' + esc(w.id) + '" data-accent="us" title="播放美音真人发音">' + speakerSvg() + '美音</button>' +
        '</div>' +
        '<div class="prompt-sub">选出正确的中文意思</div>';
    } else {
      prompt = '<div class="prompt-zh"><span class="pos-chip">' + esc(w.pos) + '</span>' + esc(w.gloss) + '</div>' +
        '<div class="prompt-sub">选出对应的英文单词（作答后展示例句与发音）</div>';
    }

    var opts = s.options.map(function (id, i) {
      var optW = wordMap[id];
      var cls = 'opt-btn';
      if (s.answered) {
        if (id === w.id) cls += ' is-right is-picked';
        else if (i === s.pickedIndex) cls += ' is-wrong is-picked';
      }
      var text = s.dir === 'en2zh' ? '<span><span class="opt-pos">' + esc(optW.pos) + '</span>' + esc(shortGloss(optW.gloss)) + '</span>' : esc(optW.w);
      return '<button type="button" class="' + cls + '" data-action="pick" data-index="' + i + '" title="' + esc(optW.pos + ' ' + (optW.glossAll || optW.gloss)) + '"' + (s.answered ? ' disabled' : '') + '><span class="key-cap">' + (i + 1) + '</span><span class="opt-text">' + text + '</span></button>';
    }).join('');

    var answerHtml = '';
    if (s.answered) {
      var accentText = state.prefs.accent === 'uk' ? '英音' : '美音';
      var formBadge = w.form && w.form !== w.w ? '<span class="badge">句中形式：' + esc(w.form) + '</span>' : '';
      var src = w.src || {};
      var sentenceBoxHtml = w.en
        ? '<div class="sentence-box">' +
            '<div class="sentence-en" data-role="sentence-en">' + esc(w.en) + '</div>' +
            '<div class="sentence-zh">' + esc(w.zh) + '</div>' +
            '<div class="sentence-meta">' +
              '<span><span class="src-label">Tatoeba 人工语料 #' + esc(src.id) + '</span><span class="dot-sep">·</span>原句 ' + esc(src.author || '') + '<span class="dot-sep">·</span>翻译 ' + esc(src.zhAuthor || '') + '</span>' +
              '<span class="row" style="gap:5px">' + formBadge +
                '<button type="button" class="speak-btn is-small" data-action="speak-word" data-id="' + esc(w.id) + '" title="真人发音">单词真人音</button>' +
              '</span>' +
            '</div>' +
          '</div>'
        : '<div class="sentence-box">' +
            '<div class="gloss-line">完整词义：' + esc(w.glossAll || w.gloss) + '</div>' +
            (w.formsNote ? '<div class="sentence-meta">词形变化：' + esc(w.formsNote) + '</div>' : '<div class="sentence-meta">该词暂无匹配到的人工语料例句，显示完整词典释义</div>') +
          '</div>';
      answerHtml = '<div class="answer-box ' + (s.right ? 'is-right' : 'is-wrong') + '">' +
        '<div class="answer-head">' +
          '<div class="answer-title">' + (s.right ? '回答正确' : (s.dir === 'en2zh' ? '正确答案：' + esc(w.gloss) : '正确答案：' + esc(w.w))) + '</div>' +
          '<div class="answer-actions">' + (s.note ? '<span class="badge">' + esc(s.note) + '</span>' : '') + '</div>' +
        '</div>' +
        '<div class="word-inline"><span>' + esc(w.w) + '</span><span class="ipa">' + esc(state.prefs.accent === 'uk' ? w.uk : w.us) + '</span></div>' +
        '<div class="gloss-line" title="' + esc(w.glossAll || w.gloss) + '"><span class="opt-pos">' + esc(w.pos) + '</span>' + esc(w.gloss) + '</div>' +
        (w.en
          ? '<div class="sentence-box">' +
            '<div class="sentence-en" data-role="sentence-en">' + esc(w.en) + '</div>' +
            '<div class="sentence-zh">' + esc(w.zh) + '</div>' +
            '<div class="sentence-meta">' +
              '<span><span class="src-label">Tatoeba 人工语料 #' + esc(src.id) + '</span><span class="dot-sep">·</span>原句 ' + esc(src.author || '') + '<span class="dot-sep">·</span>翻译 ' + esc(src.zhAuthor || '') + '</span>' +
              '<span class="row" style="gap:5px">' + formBadge +
                '<button type="button" class="speak-btn is-small" data-action="speak-word" data-id="' + esc(w.id) + '" title="真人发音">' + speakerSvg() + '单词真人音</button>' +
              '</span>' +
            '</div>' +
          '</div>'
          : '<div class="sentence-box">' +
            '<div class="gloss-line">完整词义：' + esc(w.glossAll || w.gloss) + '</div>' +
            (w.formsNote ? '<div class="sentence-meta" style="margin-top:6px">词形变化：' + esc(w.formsNote) + '</div>' : '<div class="sentence-meta" style="margin-top:6px">该词未匹配到合适的人工语料例句，展示词典完整释义</div>') +
          '</div>') +
      '</div>';
    }

    var foot = '<div class="quiz-foot">' +
      '<span class="hint">' + (s.answered ? '按回车或空格继续下一题' : (s.dir === 'en2zh' ? '按 1–4 选择，按空格重听发音' : '按 1–4 选择答案')) + '</span>' +
      '<div class="row">' +
        '<button type="button" class="btn btn-ghost" data-action="back-home">退出本轮</button>' +
        (s.answered ? '<button type="button" class="btn btn-primary" data-action="next">下一题</button>' : '') +
      '</div>' +
    '</div>';

    $('#view-quiz').innerHTML = top + '<div class="card quiz-card">' +
      '<button type="button" class="star-btn' + (on ? ' is-on' : '') + '" data-action="toggle-star" data-id="' + esc(w.id) + '" title="' + (on ? '取消收藏' : '加入收藏') + '">' + starSvg(on) + '</button>' +
      prompt + '</div>' +
      '<div class="options-grid">' + opts + '</div>' + answerHtml + foot;

    // 用安全 DOM 节点给目标词/句中形式加高亮，避免 innerHTML 注入。
    var sen = $('#view-quiz [data-role="sentence-en"]');
    if (sen && s.answered && w.en) paintHighlight(sen, w.en, w.form || w.w, w.w);
  }

  function paintHighlight(container, sentence, primary, fallbackWord) {
    while (container.firstChild) container.removeChild(container.firstChild);
    var low = sentence.toLowerCase();
    var needle = String(primary || '').toLowerCase();
    var pos = low.indexOf(needle);
    var len = needle.length;
    if (pos < 0) { needle = String(fallbackWord || '').toLowerCase(); len = needle.length; pos = low.indexOf(needle); }
    if (pos < 0 || !len) { container.textContent = sentence; return; }
    container.appendChild(document.createTextNode(sentence.slice(0, pos)));
    var mark = document.createElement('mark');
    mark.textContent = sentence.slice(pos, pos + len);
    container.appendChild(mark);
    container.appendChild(document.createTextNode(sentence.slice(pos + len)));
  }

  function renderResult() {
    var s = state.session;
    if (!s) { state.view = 'home'; renderHome(); return; }
    var vals = Object.keys(s.firstResults).map(function (k) { return s.firstResults[k]; });
    var rightN = vals.filter(Boolean).length;
    var total = vals.length || 1;
    var acc = Math.round(rightN * 100 / total);
    var tr = todayRec(false);
    var checked = !!tr.checked;
    var wrongItems = s.firstWrongIds.map(function (id) { return wordMap[id]; }).filter(Boolean);
    var mini = wrongItems.length ? '<div class="mini-wrong-list">' + wrongItems.map(function (w) {
      return '<div class="mini-wrong-row"><div><b style="font-family:Georgia,serif;font-size:15px">' + esc(w.w) + '</b><span class="opt-pos" style="margin-left:8px">' + esc(w.gloss) + '</span></div><div class="row" style="gap:4px"><button type="button" class="speak-btn is-small" data-action="speak-word" data-id="' + esc(w.id) + '">' + speakerSvg() + '</button><button type="button" class="btn is-small" data-action="toggle-star" data-id="' + esc(w.id) + '">' + (isStarred(w.id) ? '已收藏' : '收藏') + '</button></div></div>';
    }).join('') + '</div>' : '<p class="hint" style="margin-top:10px">本轮没有首次答错的词。</p>';

    $('#view-result').innerHTML = '<div class="stack">' +
      '<section class="card result-hero">' +
        '<div class="result-badge' + (checked ? '' : ' is-pending') + '">' + (checked ? '今日打卡已完成' : '今日打卡进度 ' + Math.min(state.prefs.goal, tr.attempts || 0) + '/' + state.prefs.goal) + '</div>' +
        '<div class="result-title">' + (s.justChecked ? '打卡成功！' : '本轮练习结束') + '</div>' +
        '<div class="result-sub">计划题首答正确率 ' + acc + '%（' + rightN + '/' + vals.length + '）<span class="dot-sep">·</span>连续打卡 ' + computeStreak() + ' 天</div>' +
      '</section>' +
      '<section class="card"><div class="eyebrow">本轮错题</div>' + mini + '</section>' +
      '<div class="start-row">' +
        '<div class="row">' +
          (wrongItems.length ? '<button type="button" class="btn" data-action="retry-first-wrong">只练本轮错词（' + wrongItems.length + '）</button>' : '') +
          '<button type="button" class="btn btn-primary" data-action="start-plan">再来一组</button>' +
        '</div>' +
        '<button type="button" class="btn btn-ghost" data-action="back-home">返回学习首页</button>' +
      '</div>' +
    '</div>';
  }

  function renderList() {
    var isWrong = state.listType === 'wrong';
    var ids = isWrong ? Object.keys(state.wrong) : state.stars.slice();
    ids = ids.filter(function (id) { return !!wordMap[id]; });
    var shownIds = ids.slice(0, 100);
    var moreNote = ids.length > shownIds.length ? '<div class="hint" style="margin-top:8px">共 ' + ids.length + ' 个词，列表显示前 100 个；点「在房间卡片练」可刷全部词。</div>' : '';
    var rows = shownIds.map(function (id) {
      var w = wordMap[id];
      var meta = isWrong ? '<span class="badge">错 ' + esc(state.wrong[id].count) + ' 次</span>' : '';
      return '<div class="card word-row"><div class="word-main">' +
        '<div class="word-top"><span class="word-name">' + esc(w.w) + '</span><span class="word-ipa">' + esc(state.prefs.accent === 'uk' ? w.uk : w.us) + '</span>' + meta + '</div>' +
        '<div class="word-gloss" title="' + esc(w.glossAll || w.gloss) + '">' + esc(w.pos + ' ' + w.gloss) + '</div>' +
        (w.en
          ? '<div class="word-ex" title="' + esc(w.en + ' ' + w.zh) + '">' + esc(w.en) + ' · ' + esc(w.zh) + '</div>'
          : '<div class="word-ex" title="' + esc(w.glossAll || w.gloss) + '">' + esc(w.formsNote || (w.glossAll || w.gloss)) + '</div>') +
      '</div><div class="word-side">' +
        '<button type="button" class="speak-btn is-small" data-action="speak-word" data-id="' + esc(w.id) + '">' + speakerSvg() + '</button>' +
        '<button type="button" class="btn btn-ghost" data-action="' + (isWrong ? 'remove-wrong' : 'remove-star') + '" data-id="' + esc(w.id) + '">移出</button>' +
      '</div></div>';
    }).join('');

    $('#view-list').innerHTML = '<div class="list-head">' +
      '<div><h2>' + (isWrong ? '错题本' : '收藏夹') + '（' + ids.length + '）</h2><p>' + (isWrong ? '答错的词自动进入；在这里重练答对一次就会移出' : '手动星标收藏的词会跨词书保留在这里') + '</p></div>' +
      '<div class="row"><button type="button" class="btn btn-primary" data-action="send-to-card" data-kind="' + (isWrong ? 'wrong' : 'star') + '"' + (ids.length ? '' : ' disabled') + '>在房间卡片练</button><button type="button" class="btn" data-action="practice-list" data-kind="' + (isWrong ? 'wrong' : 'star') + '"' + (ids.length ? '' : ' disabled') + '>在本页练</button><button type="button" class="btn" data-action="back-home">返回</button></div>' +
    '</div>' +
    (rows ? '<div class="word-list">' + rows + '</div>' + moreNote : '<div class="card empty-box"><h3>' + (isWrong ? '还没有错题' : '还没有收藏') + '</h3><p>' + (isWrong ? '答题时点错选项，它会自动出现在这里。' : '答题卡右上角点星标，就能把生词收进来。') + '</p><button type="button" class="btn btn-primary" data-action="start-plan">去做几道题</button></div>');
  }

  function render() {
    updateChrome();
    showOnly('view-' + (state.view === 'list' ? 'list' : state.view));
    if (state.view === 'home') renderHome();
    else if (state.view === 'quiz') renderQuiz();
    else if (state.view === 'result') renderResult();
    else if (state.view === 'list') renderList();
  }

  function goList(kind) {
    stopAudio();
    state.listType = kind || 'wrong';
    state.view = 'list';
    state.session = null;
    render();
  }

  document.querySelector('.top-nav').addEventListener('click', function (e) {
    var b = e.target.closest('[data-nav]');
    if (!b) return;
    var nav = b.getAttribute('data-nav');
    if (nav === 'home') { stopAudio(); state.view = 'home'; state.session = null; render(); }
    else goList(nav);
  });

  $('#backBtn').addEventListener('click', function () { stopAudio(); state.view = 'home'; state.session = null; render(); });

  function refreshGoalProgressDom() {
    var tr = todayRec(false);
    var doneCount = Math.min(state.prefs.goal, tr.attempts || 0);
    var pct = Math.round(doneCount * 100 / state.prefs.goal);
    var numEl = document.querySelector('.goal-num');
    if (numEl) numEl.textContent = doneCount + ' / ' + state.prefs.goal;
    var fillEl = document.querySelector('.progress-fill');
    if (fillEl) fillEl.style.width = pct + '%';
    var subEl = document.querySelector('.goal-sub');
    if (subEl) subEl.textContent = tr.checked ? '今日已完成打卡目标' : '今日已答题数 / 目标题数';
    var label = document.getElementById('goalValue');
    if (label) label.textContent = '每日 ' + state.prefs.goal + ' 题';
    var startBtn = document.querySelector('[data-action="start-plan"]');
    if (startBtn) startBtn.textContent = tr.checked ? '今日已打卡 · 再练一组' : '开始练习（今日目标 ' + state.prefs.goal + ' 题）';
  }

  $('#main').addEventListener('input', function (e) {
    if (e.target && e.target.id === 'goalRange') {
      var idx = Math.max(0, Math.min(GOAL_STEPS.length - 1, Number(e.target.value) || 0));
      state.prefs.goal = GOAL_STEPS[idx];
      refreshGoalProgressDom();
    }
  });

  $('#main').addEventListener('change', function (e) {
    if (e.target && e.target.id === 'goalRange') {
      var idx2 = Math.max(0, Math.min(GOAL_STEPS.length - 1, Number(e.target.value) || 0));
      state.prefs.goal = GOAL_STEPS[idx2];
      refreshGoalProgressDom();
      sset(KEYS.prefs, state.prefs).then(function () { broadcastPrefs(); });
      return;
    }
    if (e.target && e.target.id === 'autoSpeakCheck') {
      state.prefs.autoSpeak = !!e.target.checked;
      sset(KEYS.prefs, state.prefs);
      broadcastPrefs();
    }
  });

  $('#main').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-action]');
    if (!btn || btn.disabled) return;
    var act = btn.getAttribute('data-action');
    var id = btn.getAttribute('data-id');
    var val = btn.getAttribute('data-value');
    var kind = btn.getAttribute('data-kind');

    if (act === 'set-book' || act === 'set-dir' || act === 'set-accent' || act === 'set-goal') {
      var fieldMap = { 'set-book': 'book', 'set-dir': 'direction', 'set-goal': 'goal', 'set-accent': 'accent' };
      var field = fieldMap[act];
      state.prefs[field] = field === 'goal' ? Number(val) : val;
      sset(KEYS.prefs, state.prefs);
      broadcastPrefs();
      renderHome();
      return;
    }
    if (act === 'toggle-star') {
      var i = state.stars.indexOf(id);
      if (i >= 0) { state.stars.splice(i, 1); toast('已取消收藏'); }
      else { state.stars.push(id); toast('已加入收藏'); }
      sset(KEYS.stars, state.stars).then(function () { broadcastPrefs(); });
      render();
      return;
    }
    if (act === 'remove-wrong') { delete state.wrong[id]; sset(KEYS.wrong, state.wrong).then(function () { broadcastPrefs(); }); render(); return; }
    if (act === 'remove-star') { state.stars = state.stars.filter(function (x) { return x !== id; }); sset(KEYS.stars, state.stars).then(function () { broadcastPrefs(); }); render(); return; }
    if (act === 'pick') { answer(Number(btn.getAttribute('data-index'))); return; }
    if (act === 'next') { nextQuestion(); return; }
    if (act === 'start-plan') { startPlan(); return; }
    if (act === 'start-due') { startDue(); return; }
    if (act === 'send-to-card') {
      lbPlugin.backend.call('ui.broadcastPrefs', { bank: kind }).catch(function () {});
      lbPlugin.panel.close();
      return;
    }
    if (act === 'practice-list') {
      var list = kind === 'wrong' ? shuffle(Object.keys(state.wrong)) : shuffle(state.stars.slice());
      startIds(list, kind, kind === 'wrong' ? '错题本专项练习' : '收藏夹练习');
      return;
    }
    if (act === 'retry-first-wrong' && state.session) {
      var ids = state.session.firstWrongIds.slice();
      startIds(ids, 'wrong-review', '本轮错词巩固');
      return;
    }
    if (act === 'back-home') { stopAudio(); state.view = 'home'; state.session = null; render(); return; }
    if (act === 'go-list') { goList(kind); return; }
    if (act === 'open-rules') { renderRules(); return; }
    if (act === 'close-rules') { renderHome(); return; }
    if (act === 'speak-word') {
      var w = wordMap[id];
      if (w) { stopAudio(); playWord(w.w, btn.getAttribute('data-accent') || state.prefs.accent, true); }
      return;
    }
  });

  document.addEventListener('keydown', function (e) {
    if (state.view !== 'quiz' || !state.session) return;
    var tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
    var s = state.session;
    if (!s.answered && ['1', '2', '3', '4'].indexOf(e.key) >= 0) {
      e.preventDefault();
      answer(Number(e.key) - 1);
    } else if (s.answered && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      nextQuestion();
    } else if (!s.answered && e.key === ' ' && s.dir === 'en2zh') {
      e.preventDefault();
      var w = wordMap[s.items[s.idx]];
      playWord(w.w, state.prefs.accent, true);
    }
  });

  window.addEventListener('message', function (e) {
    if (e.data && e.data.__standaloneClose && window.parent !== window) lbPlugin.panel.close();
  });

  if (lbPlugin.on) {
    lbPlugin.on('backend.event', function (evt) {
      if (!evt || evt.channel !== 'prefs-sync' || !evt.payload) return;
      var p = evt.payload;
      var changed = false;
      ['book', 'direction', 'goal', 'accent', 'autoSpeak'].forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(p, k) && state.prefs[k] !== p[k]) {
          state.prefs[k] = p[k];
          changed = true;
        }
      });
      if (changed) {
        state.prefs.goal = normGoal(state.prefs.goal);
        if (state.view === 'home') render();
      }
      sget(KEYS.stars).then(function (v) {
        if (Array.isArray(v)) { state.stars = v.filter(function (id) { return !!wordMap[id]; }); if (state.view === 'list' && state.listType === 'star') render(); updateChrome(); }
      });
      sget(KEYS.wrong).then(function (v) {
        if (v && typeof v === 'object') { state.wrong = v; if (state.view === 'list' && state.listType === 'wrong') render(); updateChrome(); }
      });
    });
  }

  Promise.all([sget(KEYS.prefs), sget(KEYS.progress), sget(KEYS.meta), sget(KEYS.stars), sget(KEYS.wrong)]).then(function (vals) {
    if (vals[0] && typeof vals[0] === 'object') {
      state.prefs = Object.assign({}, state.prefs, vals[0]);
    }
    // 旧预览里若存过大于 6 的目标，演示词库只有 6 词/本，收敛到演示范围。
    state.prefs.goal = normGoal(state.prefs.goal);
    if (!bookMap[state.prefs.book]) state.prefs.book = 'cet4';
    if (vals[1] && typeof vals[1] === 'object') state.progress = vals[1];
    if (vals[2] && typeof vals[2] === 'object') { state.meta = vals[2]; if (!state.meta.history) state.meta.history = {}; }
    if (Array.isArray(vals[3])) state.stars = vals[3].filter(function (id) { return !!wordMap[id]; });
    if (vals[4] && typeof vals[4] === 'object') state.wrong = vals[4];

    render();
    return lbPlugin.backend.call('audio.info', {}).then(function (info) {
      state.audioReady = true;
      state.audioDirect = !!info.direct;
      state.audioInfo = info.direct ? '真人发音服务可用（浏览器直连）' : '真人发音服务已就绪（本地缓存）';
      if (state.view === 'home') renderHome();
    }).catch(function () {
      state.audioInfo = '真人发音后端未启动，将使用系统语音';
      if (state.view === 'home') renderHome();
    });
  });
})();