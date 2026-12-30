(function () {
  'use strict';

  var DECK = window.LB_WORD_DECK || { books: [], words: [] };
  var wordMap = {};
  var bookMap = {};
  DECK.words.forEach(function (w) { wordMap[w.id] = w; });
  DECK.books.forEach(function (b) { bookMap[b.id] = b; });

  var STAGE_DAYS = [0, 1, 2, 4, 7, 15, 30];
  var GROUP_SIZE = 5; // 小卡单组题量固定 5 题；每日目标通过多组累计答题数达成
  var GOAL_STEPS = [10, 20, 30, 50, 80, 100, 120];
  function normGoal(g) {
    var n = Number(g);
    var best = GOAL_STEPS[0], bestDist = Math.abs(n - best);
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
    prefs: { book: 'cet4', bank: 'book', direction: 'en2zh', goal: 10, accent: 'us', autoSpeak: true, cols: 2 },
    progress: {},
    meta: { history: {} },
    stars: [],
    wrong: {},
    session: null,
    menuOpen: false,
    view: 'quiz',
    audioDirect: false,
    audioInfo: '真人发音连接中…'
  };

  var currentAudio = null;
  var currentAudioKey = '';
  var playSeq = 0;
  var toastTimer = null;

  function $(s) { return document.querySelector(s); }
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
    if (!state.meta.history[k] && create) state.meta.history[k] = { doneIds: [], attempts: 0, ok: 0, checked: false };
    return state.meta.history[k] || { doneIds: [], attempts: 0, ok: 0, checked: false };
  }
  function isStarred(id) { return state.stars.indexOf(id) >= 0; }
  function wrongCount() { return Object.keys(state.wrong).filter(function (id) { return !!wordMap[id]; }).length; }

  function sget(key) {
    return lbPlugin.call('storage.get', { key: key }).then(function (r) { return r ? r.value : null; });
  }
  function sset(key, value) {
    return lbPlugin.call('storage.set', { key: key, value: value }).catch(function () {});
  }
  function savePrefs() { return sset(KEYS.prefs, state.prefs); }
  function broadcastPrefs(extra) {
    var payload = {
      book: state.prefs.book,
      bank: state.prefs.bank,
      direction: state.prefs.direction,
      goal: state.prefs.goal,
      accent: state.prefs.accent,
      autoSpeak: state.prefs.autoSpeak,
      cols: state.prefs.cols
    };
    if (extra) Object.keys(extra).forEach(function (k) { payload[k] = extra[k]; });
    return lbPlugin.backend.call('ui.broadcastPrefs', payload).catch(function () {});
  }

  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.title = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 1900);
  }

  function speakerSvg() {
    return '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2h2.4L8 3.6v8.8L4.9 9.8H2.5z"/><path d="M10.5 5.6a3.5 3.5 0 010 4.8"/></svg>';
  }
  function starSvg(on) {
    return '<svg viewBox="0 0 16 16" width="13" height="13" fill="' + (on ? 'currentColor' : 'none') + '" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M8 2.2l1.8 3.7 4.1.6-3 2.9.7 4.1L8 11.6l-3.6 1.9.7-4.1-3-2.9 4.1-.6z"/></svg>';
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

  // 仅单词发音：优先有道词典真人录音（本地缓存），失败才回退系统语音并给出提示。
  function playWord(text, accent, force) {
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

    function fallback() {
      if (fellBack || seq !== playSeq) return;
      fellBack = true;
      clearTimeout(timer);
      try { audio.pause(); } catch (e) {}
      if (window.speechSynthesis) {
        try {
          window.speechSynthesis.cancel();
          var u = new SpeechSynthesisUtterance(text);
          var v = pickVoice(accent);
          if (v) u.voice = v;
          u.lang = (v && v.lang) || (accent === 'uk' ? 'en-GB' : 'en-US');
          u.rate = 0.9;
          window.speechSynthesis.speak(u);
          toast('词典真人音暂不可用，已用系统语音');
          return;
        } catch (e) {}
      }
      toast('单词发音加载失败，请稍后再试');
    }

    var timer = setTimeout(function () { fallback(); }, 8000);
    audio.onplaying = function () { if (seq === playSeq) clearTimeout(timer); };
    audio.onended = function () { if (seq === playSeq) state.audioInfo = '真人发音已缓存'; };
    audio.onerror = function () { fallback(); };

    lbPlugin.backend.call('audio.url', { text: text, accent: accent }).then(function (r) {
      if (seq !== playSeq) return;
      audio.src = r.url;
      var p = audio.play();
      if (p && p.catch) p.catch(function (err) {
        if (err && err.name === 'NotAllowedError') {
          clearTimeout(timer);
          toast('浏览器拦截自动播放，请点音标按钮');
        } else fallback();
      });
    }).catch(function () { fallback(); });
  }

  var bookIdCache = {};
  var bookObjCache = {};
  var posObjCache = {};
  DECK.words.forEach(function (w) {
    var k = w.pos || '';
    if (!posObjCache[k]) posObjCache[k] = [];
    posObjCache[k].push(w);
  });

  function bookIds(bookId) {
    if (!bookIdCache[bookId]) {
      var b = bookMap[bookId] || DECK.books[0];
      bookIdCache[bookId] = b ? b.words.filter(function (id) { return !!wordMap[id]; }) : [];
    }
    return bookIdCache[bookId];
  }

  function bookObjs(bookId) {
    if (!bookObjCache[bookId]) {
      bookObjCache[bookId] = bookIds(bookId).map(function (id) { return wordMap[id]; }).filter(Boolean);
    }
    return bookObjCache[bookId];
  }

  function bankPool() {
    if (state.prefs.bank === 'wrong') return Object.keys(state.wrong).filter(function (id) { return !!wordMap[id]; });
    if (state.prefs.bank === 'star') return state.stars.filter(function (id) { return wordMap[id]; });
    return bookIds(state.prefs.book);
  }

  function bankLabel() {
    if (state.prefs.bank === 'wrong') return '错题本';
    if (state.prefs.bank === 'star') return '收藏夹';
    return (bookMap[state.prefs.book] || DECK.books[0] || { short: '四级' }).short;
  }

  function shortGloss(g) {
    var first = String(g || '').split(/[，,；;]/)[0].trim();
    return first || String(g || '');
  }

  // 一个单词可能同属四级、六级、考研多本书：返回它所属的全部词书用于并列徽章展示。
  function badgesForWord(w) {
    var ids = [];
    if (Array.isArray(w.books) && w.books.length) {
      ids = w.books.filter(function (id) { return !!bookMap[id]; });
    }
    if (!ids.length) {
      DECK.books.forEach(function (b) {
        if (b.words.indexOf(w.id) >= 0 && ids.indexOf(b.id) < 0) ids.push(b.id);
      });
    }
    if (!ids.length && bookMap[state.prefs.book]) ids.push(state.prefs.book);
    return ids.map(function (id) { return bookMap[id]; });
  }

  function badgesHtml(w) {
    var books = badgesForWord(w);
    var allNames = books.map(function (b) { return b.name; }).join('、');
    return '<span class="w-badges" title="所属词书：' + esc(allNames) + '">' +
      books.map(function (b) {
        return '<span class="bank-chip' + (b.id === state.prefs.book ? '' : ' bank-other') + '" title="' + esc(b.name) + '">' + esc(b.short) + '</span>';
      }).join('') + '</span>';
  }

  function buildIds(forRetryIds) {
    if (forRetryIds && forRetryIds.length) return shuffle(forRetryIds);
    var pool = bankPool();
    if (!pool.length) return [];
    var done = todayRec(false).doneIds || [];
    var picked = [];
    var goal = GROUP_SIZE;

    function take(list, limit) {
      if (picked.length >= limit || !list.length) return;
      // 词书已按词频从高到低排序：只在前部窗口内随机抽样，兼顾核心高频优先与随机性，且不用每次打乱几千词。
      var windowSize = Math.min(list.length, Math.max(limit * 4, 60));
      var windowList = list.slice(0, windowSize);
      shuffle(windowList).forEach(function (id) {
        if (picked.length < limit && picked.indexOf(id) < 0) picked.push(id);
      });
    }

    if (state.prefs.bank === 'book') {
      var today = todayStr();
      var due = pool.filter(function (id) { var p = state.progress[id]; return p && p.seen > 0 && p.next && p.next <= today; });
      var fresh = pool.filter(function (id) { var p = state.progress[id]; return (!p || !p.seen) && done.indexOf(id) < 0; });
      var later = pool.filter(function (id) { return done.indexOf(id) < 0 && fresh.indexOf(id) < 0; });
      take(due, goal);
      take(fresh, goal);
      take(later, goal);
      take(pool, goal);
    } else {
      take(pool, Math.min(pool.length, 8));
    }
    return picked;
  }

  // 从候选数组中随机抽取 n 个不重复且不在 excludeIds 中的词（纯索引采样，几千词下也是 O(1) 均摊）。
  function sampleFrom(list, n, excludeIds, outIds) {
    var added = [];
    var guard = 0;
    if (!list || !list.length) return added;
    while (added.length < n && guard < 200) {
      guard += 1;
      var w = list[Math.floor(Math.random() * list.length)];
      if (!w || excludeIds.indexOf(w.id) >= 0 || outIds.indexOf(w.id) >= 0) continue;
      added.push(w.id);
      outIds.push(w.id);
    }
    return added;
  }

  function pickOptions(word) {
    var bookPool = bookObjs(state.prefs.book);
    var sameBookPos = bookPool.filter(function (w) { return w.pos === word.pos && w.id !== word.id; });
    var samePosAll = posObjCache[word.pos || ''] || [];
    var outIds = [word.id];
    sampleFrom(sameBookPos, 2, [word.id], outIds);
    if (outIds.length < 4) sampleFrom(samePosAll, 4 - outIds.length, [word.id], outIds);
    if (outIds.length < 4) sampleFrom(DECK.words, 4 - outIds.length, [word.id], outIds);
    var distractors = outIds.slice(1);
    return shuffle([word.id].concat(distractors));
  }

  function startSession(ids) {
    stopAudio();
    state.menuOpen = false;
    if (!ids || !ids.length) {
      state.session = null;
      state.view = 'empty';
      render();
      return;
    }
    state.session = {
      items: ids.slice(),
      idx: 0,
      answered: false,
      pickedIndex: -1,
      right: false,
      dir: 'en2zh',
      options: [],
      firstResults: {},
      firstWrongIds: [],
      justChecked: false
    };
    state.view = 'quiz';
    prepareQuestion();
  }

  function startForBank() { startSession(buildIds()); }

  function prepareQuestion() {
    var s = state.session;
    if (!s || s.idx >= s.items.length) { state.view = 'summary'; state.menuOpen = false; render(); return; }
    var w = wordMap[s.items[s.idx]];
    s.dir = state.prefs.direction === 'mixed' ? (Math.random() < 0.5 ? 'en2zh' : 'zh2en') : state.prefs.direction;
    s.options = pickOptions(w);
    s.answered = false;
    s.pickedIndex = -1;
    s.right = false;
    s.justChecked = false;
    state.view = 'quiz';
    render();
    if (s.dir === 'en2zh' && state.prefs.autoSpeak) {
      setTimeout(function () {
        if (state.session === s && !s.answered && state.view === 'quiz') playWord(w.w, state.prefs.accent, false);
      }, 60);
    }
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
      s.note = '已入错题本';
      sset(KEYS.wrong, state.wrong);
    } else if (state.prefs.bank === 'wrong' && Object.prototype.hasOwnProperty.call(state.wrong, w.id)) {
      delete state.wrong[w.id];
      s.note = '已移出错题';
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
    if (state.prefs.autoSpeak) setTimeout(function () { playWord(w.w, state.prefs.accent, false); }, 60);
  }

  function nextQuestion() {
    var s = state.session;
    if (!s || !s.answered) return;
    stopAudio();
    s.idx += 1;
    prepareQuestion();
  }

  function toggleStar(id) {
    if (!id || !wordMap[id]) return;
    var i = state.stars.indexOf(id);
    if (i >= 0) { state.stars.splice(i, 1); toast('已取消收藏'); }
    else { state.stars.push(id); toast('已加入收藏'); }
    sset(KEYS.stars, state.stars);
    renderStarBtn();
  }

  function renderStarBtn() {
    var btn = $('#starBtn');
    var s = state.session;
    var w = (state.view === 'quiz' && s) ? wordMap[s.items[s.idx]] : null;
    btn.disabled = !w;
    btn.innerHTML = starSvg(w ? isStarred(w.id) : false);
    btn.classList.toggle('is-on', !!(w && isStarred(w.id)));
    btn.title = w ? (isStarred(w.id) ? '取消收藏 ' + w.w : '收藏 ' + w.w) : '收藏当前单词';
    btn.setAttribute('aria-pressed', w && isStarred(w.id) ? 'true' : 'false');
  }

  function renderMenu() {
    var old = $('#bankMenu');
    if (old) old.remove();
    if (!state.menuOpen) return;
    var p = state.prefs;
    function item(act, val, label, active, right) {
      return '<button type="button" class="menu-item' + (active ? ' active' : '') + '" data-action="' + act + '"' + (val !== undefined ? ' data-value="' + esc(val) + '"' : '') + '><span>' + esc(label) + '</span>' + (right ? '<span>' + esc(right) + '</span>' : '') + '</button>';
    }
    function seg(act, options, current) {
      return '<div class="menu-seg">' + options.map(function (o) {
        return '<button type="button" class="seg-item' + (current === o[0] ? ' active' : '') + '" data-action="' + act + '" data-value="' + esc(o[0]) + '">' + esc(o[1]) + '</button>';
      }).join('') + '</div>';
    }
    var html = '<div class="menu-label">选择题库</div>' +
      DECK.books.map(function (b) { return item('set-bank-book', b.id, b.name, p.bank === 'book' && p.book === b.id); }).join('') +
      item('set-bank-special', 'wrong', '错题本', p.bank === 'wrong', wrongCount() ? String(wrongCount()) + ' 词' : '空') +
      item('set-bank-special', 'star', '收藏夹', p.bank === 'star', state.stars.length ? String(state.stars.length) + ' 词' : '空') +
      '<div class="menu-sep"></div>' +
      '<div class="menu-row"><span class="menu-row-label">选项排列</span>' + seg('set-cols', [[2, '一行两个'], [4, '一行四个']], Number(p.cols)) + '</div>' +
      '<div class="menu-row"><span class="menu-row-label">出题方向</span>' + seg('set-dir', [['en2zh', '看英文选中文'], ['zh2en', '看中文选英文']], p.direction) + '</div>';

    var menu = document.createElement('div');
    menu.id = 'bankMenu';
    menu.className = 'bank-menu';
    menu.innerHTML = html;
    $('#app').appendChild(menu);
  }

  // 高亮英文例句中的目标词（支持句中变形 form）；找不到时用纯文本，防注入。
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

  function paintBlank(container, sentence, primary, fallbackWord) {
    while (container.firstChild) container.removeChild(container.firstChild);
    var low = sentence.toLowerCase();
    var needle = String(primary || '').toLowerCase();
    var pos = low.indexOf(needle);
    if (pos < 0) { needle = String(fallbackWord || '').toLowerCase(); pos = low.indexOf(needle); }
    if (pos < 0 || !needle.length) { container.textContent = sentence; return; }
    container.appendChild(document.createTextNode(sentence.slice(0, pos)));
    var span = document.createElement('span');
    span.className = 'ex-blank';
    span.textContent = '______';
    container.appendChild(span);
    container.appendChild(document.createTextNode(sentence.slice(pos + needle.length)));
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

  function render() {
    var app = $('#app');
    app.dataset.cols = String(Number(state.prefs.cols) === 4 ? 4 : 2);
    var c = $('#content');

    if (state.view === 'empty' || (state.view === 'quiz' && !state.session)) {
      app.classList.remove('is-answered');
      c.innerHTML = '<div class="summary"><div class="summary-title">' + (state.prefs.bank === 'wrong' ? '错题本是空的' : state.prefs.bank === 'star' ? '收藏夹还是空的' : '词书暂无单词') + '</div>' +
        '<div class="summary-sub">答错的词会自动进错题本；点右上角星标收藏生词</div>' +
        '<div class="summary-actions"><button type="button" class="btn primary" data-action="go-book">去刷' + esc(bookMap[state.prefs.book].short) + '词书</button></div></div>' +
        '<div class="foot"><span class="foot-text">' + esc(bankLabel()) + '</span><button type="button" class="btn mode-switch" data-action="toggle-menu">题库</button></div>';
      renderStarBtn();
      renderMenu();
      return;
    }

    if (state.view === 'summary') {
      var s = state.session || { firstResults: {}, firstWrongIds: [] };
      var vals = Object.keys(s.firstResults).map(function (k) { return s.firstResults[k]; });
      var rightN = vals.filter(Boolean).length;
      var total = vals.length || 1;
      var tr = todayRec(false);
      app.classList.remove('is-answered');
      c.innerHTML = '<div class="summary">' +
        '<div class="summary-title">' + (tr.checked ? '今日已打卡 · 连续 ' + computeStreak() + ' 天' : '今日打卡 ' + Math.min(state.prefs.goal, tr.attempts || 0) + '/' + state.prefs.goal) + '</div>' +
        '<div class="summary-main">答对 ' + rightN + ' / ' + total + '</div>' +
        '<div class="summary-line">' + (s.firstWrongIds.length ? '错 ' + s.firstWrongIds.length + ' 词（已入错题本）' : '全部答对，保持住') + '</div>' +
        '<div class="summary-sub">下次复习按 1→2→4→7→15→30 天顺延</div>' +
        '<div class="summary-actions">' +
          (s.firstWrongIds.length ? '<button type="button" class="btn" data-action="retry-session-wrong">重练错词</button>' : '') +
          '<button type="button" class="btn primary" data-action="again">再来一组</button>' +
        '</div></div>' +
        '<div class="foot"><span class="foot-text">' + esc(bankLabel()) + ' · 第 ' + total + '/' + total + ' 题</span><button type="button" class="btn mode-switch" data-action="toggle-menu">题库</button></div>';
      renderStarBtn();
      renderMenu();
      return;
    }

    var qs = state.session;
    var w = wordMap[qs.items[qs.idx]];
    app.classList.toggle('is-answered', qs.answered);

    var badges = badgesHtml(w);
    var hero = '';
    if (qs.dir === 'en2zh' || qs.answered) {
      var wordTip = w.w + '  ' + (state.prefs.accent === 'uk' ? w.uk : w.us) + '  ' + w.pos + ' ' + w.gloss;
      hero = '<div class="w-word-row"><span class="w-word" title="' + esc(wordTip) + '">' + esc(w.w) + '</span>' + badges + '</div>' +
        '<div class="phon-row">' +
          '<button type="button" class="phon-btn" data-action="speak" data-accent="uk" title="播放英式真人发音 /' + esc(w.uk.replace(/^\/+|\/+$/g, '')) + '/">' + speakerSvg() + '英 ' + esc(w.uk) + '</button>' +
          '<button type="button" class="phon-btn" data-action="speak" data-accent="us" title="播放美式真人发音 /' + esc(w.us.replace(/^\/+|\/+$/g, '')) + '/">' + speakerSvg() + '美 ' + esc(w.us) + '</button>' +
        '</div>';
    } else {
      hero = '<div class="w-zh-row" title="' + esc(w.pos + ' ' + w.gloss) + '"><span class="w-zh"><span class="w-pos">' + esc(w.pos) + '</span>' + esc(w.gloss) + '</span>' + badges + '</div>';
    }

    var opts = qs.options.map(function (id, i) {
      var ow = wordMap[id];
      var cls = 'w-opt';
      if (qs.answered) {
        if (id === w.id) cls += ' correct';
        else if (i === qs.pickedIndex) cls += ' wrong';
        else cls += ' dim';
      }
      var text = qs.dir === 'en2zh' ? shortGloss(ow.gloss) : ow.w;
      var fullTitle = qs.dir === 'en2zh' ? (ow.pos + ' ' + (ow.glossAll || ow.gloss)) : (ow.w + '  ' + ow.pos + ' ' + (ow.glossAll || ow.gloss));
      return '<button type="button" class="' + cls + '" data-action="pick" data-index="' + i + '" title="' + esc(fullTitle) + '"' + (qs.answered ? ' disabled' : '') + '>' +
        '<span class="k">' + (i + 1) + '</span><span class="t">' + esc(text) + '</span></button>';
    }).join('');

    var stage = '';
    if (w.en) {
      var src = w.src || {};
      var srcTip = 'Tatoeba 人工语料 #' + (src.id || '') + (src.author ? ' · 原句 ' + src.author : '') + (src.zhAuthor ? ' · 翻译 ' + src.zhAuthor : '') + '（中文繁简规范化转换）';
      var formTag = (w.form && w.form !== w.w) ? '<span class="ex-form" title="例句中使用了变形形式：' + esc(w.form) + '">句中 ' + esc(w.form) + '</span>' : '';
      var showZh = qs.dir === 'zh2en' || qs.answered;
      var exEnTitle = (qs.dir === 'zh2en' && !qs.answered) ? '作答后显示完整例句（空格处即答案单词）' : w.en;
      stage = '<div class="w-ex ' + (qs.answered ? (qs.right ? 'ok' : 'bad') : 'is-plain') + (showZh ? '' : ' no-zh') + '" title="' + esc(srcTip) + '">' +
        '<div class="ex-head"><span class="ex-src">例句 #' + esc(src.id || '') + '</span>' + formTag + '</div>' +
        '<div class="ex-en" data-role="ex-en" title="' + esc(exEnTitle) + '"></div>' +
        (showZh ? '<div class="ex-zh" title="' + esc(w.zh) + '">' + esc(w.zh) + '</div>' : '') +
        '</div>';
    } else {
      var allGloss = w.glossAll || w.gloss;
      var formsText = w.formsNote || '';
      stage = '<div class="w-ex is-vocab ' + (qs.answered ? (qs.right ? 'ok' : 'bad') : 'is-plain') + '">' +
        '<div class="ex-head"><span class="ex-src">释义与词形</span></div>' +
        '<div class="ex-def" title="' + esc(allGloss) + '">' + esc(allGloss) + '</div>' +
        (formsText ? '<div class="ex-zh" title="' + esc(formsText) + '">' + esc(formsText) + '</div>' : '') +
        '</div>';
    }

    var footText = '';
    var footCls = '';
    if (qs.answered) {
      footText = qs.right ? '答对了' : '答错了';
      footCls = qs.right ? ' ok' : ' bad';
      if (qs.justChecked) footText = '已自动打卡';
      if (qs.note) footText += ' · ' + qs.note;
    } else {
      footText = bankLabel() + ' 第' + (qs.idx + 1) + '/' + qs.items.length + '题';
    }
    var footBtns = '<button type="button" class="btn mode-switch" data-action="toggle-menu" title="选择题库、选项排列与出题方向">' + (state.menuOpen ? '收起' : '题库') + '</button>' +
      (qs.answered ? '<button type="button" class="btn primary" data-action="next">' + (qs.idx + 1 >= qs.items.length ? '看结果' : '下一题') + '</button>' : '');

    c.innerHTML = '<div class="w-body">' +
      '<div class="w-hero">' + hero + '</div>' +
      '<div class="w-options">' + opts + '</div>' +
      '<div class="w-stage">' + stage + '</div>' +
      '</div>' +
      '<div class="foot"><span class="foot-text' + footCls + '" title="' + esc(footText) + '">' + esc(footText) + '</span>' + footBtns + '</div>';

    var sen = $('[data-role="ex-en"]');
    if (sen && w.en) {
      if (qs.dir === 'zh2en' && !qs.answered) paintBlank(sen, w.en, w.form || w.w, w.w);
      else paintHighlight(sen, w.en, w.form || w.w, w.w);
    }
    renderStarBtn();
    renderMenu();
  }

  function normalizePrefs() {
    var p = state.prefs;
    if (!bookMap[p.book]) p.book = 'cet4';
    if (['book', 'wrong', 'star'].indexOf(p.bank) < 0) p.bank = 'book';
    if (['en2zh', 'zh2en', 'mixed'].indexOf(p.direction) < 0) p.direction = 'en2zh';
    p.goal = normGoal(p.goal);
    p.accent = p.accent === 'uk' ? 'uk' : 'us';
    p.cols = Number(p.cols) === 4 ? 4 : 2;
  }

  function applyRemote(p) {
    if (!p || typeof p !== 'object') return;
    var prevBook = state.prefs.book, prevBank = state.prefs.bank, prevDir = state.prefs.direction;
    ['book', 'bank', 'direction', 'accent', 'goal', 'autoSpeak', 'cols'].forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(p, k)) state.prefs[k] = p[k];
    });
    normalizePrefs();
    Promise.all([sget(KEYS.stars), sget(KEYS.wrong)]).then(function (vals) {
      if (Array.isArray(vals[0])) state.stars = vals[0].filter(function (id) { return wordMap[id]; });
      if (vals[1] && typeof vals[1] === 'object') state.wrong = vals[1];
      var bankChanged = prevBook !== state.prefs.book || prevBank !== state.prefs.bank || prevDir !== state.prefs.direction;
      if (bankChanged) startForBank();
      else render();
    });
  }

  function currentWord() {
    var s = state.session;
    return (state.view === 'quiz' && s && wordMap[s.items[s.idx]]) ? wordMap[s.items[s.idx]] : null;
  }

  function bindEvents() {
    $('#starBtn').addEventListener('click', function () {
      var s = state.session;
      if (state.view === 'quiz' && s) toggleStar(s.items[s.idx]);
    });
    $('#panelBtn').addEventListener('click', function () {
      Promise.resolve(lbPlugin.panel.open('word-book')).catch(function () {
        toast('无法打开记录面板');
      });
    });

    $('#app').addEventListener('click', function (e) {
      var menu = $('#bankMenu');
      var actEl = e.target.closest('[data-action]');
      if (!actEl) {
        if (state.menuOpen && menu && !menu.contains(e.target)) {
          state.menuOpen = false;
          render();
        }
        return;
      }
      if (actEl.disabled) return;
      var act = actEl.getAttribute('data-action');
      var val = actEl.getAttribute('data-value');

      if (act === 'pick') { answer(Number(actEl.getAttribute('data-index'))); return; }
      if (act === 'next') { nextQuestion(); return; }
      if (act === 'toggle-menu') { state.menuOpen = !state.menuOpen; render(); return; }
      if (act === 'speak') {
        var w = currentWord();
        if (w) playWord(w.w, actEl.getAttribute('data-accent') || state.prefs.accent, true);
        return;
      }
      if (act === 'set-bank-book') {
        state.prefs.book = val;
        state.prefs.bank = 'book';
        savePrefs();
        broadcastPrefs();
        startForBank();
        return;
      }
      if (act === 'set-bank-special') {
        state.prefs.bank = val;
        savePrefs();
        broadcastPrefs();
        startForBank();
        return;
      }
      if (act === 'set-cols') {
        state.prefs.cols = Number(val) === 4 ? 4 : 2;
        savePrefs();
        broadcastPrefs();
        render();
        return;
      }
      if (act === 'set-dir') {
        state.prefs.direction = val;
        state.menuOpen = false;
        savePrefs();
        broadcastPrefs();
        startForBank();
        return;
      }
      if (act === 'again') { startForBank(); return; }
      if (act === 'retry-session-wrong' && state.session) {
        startSession(state.session.firstWrongIds);
        return;
      }
      if (act === 'go-book') {
        state.prefs.bank = 'book';
        savePrefs();
        broadcastPrefs();
        startForBank();
        return;
      }
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && state.menuOpen) {
        e.preventDefault();
        e.stopPropagation();
        state.menuOpen = false;
        render();
        return;
      }
      if (state.view !== 'quiz' || !state.session) return;
      var s = state.session;
      if (!s.answered && ['1', '2', '3', '4'].indexOf(e.key) >= 0) {
        e.preventDefault();
        answer(Number(e.key) - 1);
      } else if (s.answered && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        nextQuestion();
      } else if (!s.answered && e.key === ' ' && s.dir === 'en2zh') {
        e.preventDefault();
        var w = currentWord();
        if (w) playWord(w.w, state.prefs.accent, true);
      }
    });

    if (lbPlugin.on) {
      lbPlugin.on('backend.event', function (evt) {
        if (evt && evt.channel === 'prefs-sync') applyRemote(evt.payload);
      });
    }

    window.addEventListener('message', function (e) {
      if (e.data && e.data.__standaloneClose && window.parent !== window) lbPlugin.panel.close();
    });
  }

  normalizePrefs();
  bindEvents();
  Promise.all([sget(KEYS.prefs), sget(KEYS.progress), sget(KEYS.meta), sget(KEYS.stars), sget(KEYS.wrong)]).then(function (vals) {
    if (vals[0] && typeof vals[0] === 'object') state.prefs = Object.assign({}, state.prefs, vals[0]);
    normalizePrefs();
    if (vals[1] && typeof vals[1] === 'object') state.progress = vals[1];
    if (vals[2] && typeof vals[2] === 'object') { state.meta = vals[2]; if (!state.meta.history) state.meta.history = {}; }
    if (Array.isArray(vals[3])) state.stars = vals[3].filter(function (id) { return !!wordMap[id]; });
    if (vals[4] && typeof vals[4] === 'object') state.wrong = vals[4];
    render();
    startForBank();
    lbPlugin.backend.call('audio.info', {}).then(function (info) {
      state.audioDirect = !!(info && info.direct);
      state.audioInfo = '真人发音服务已就绪';
    }).catch(function () { state.audioInfo = '真人发音后端未连接'; });
  });
})();