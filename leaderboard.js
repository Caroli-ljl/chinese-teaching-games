/* 实时排行榜数据层 —— Supabase REST（免费层）+ 本地离线兜底
   发布用 key（publishable）按 Supabase 官方设计可放前端，写/读权限由服务端 RLS 控制。
   表：game_scores(player, game_type, mode, score, correct, wrong, duration, created_at)

   离线兜底设计（国内网络不稳时）：
   1. 所有请求带 6 秒超时，绝不长时间挂起；
   2. 每次提交先写本地 localStorage（标记未同步），再尝试上传；
   3. 读取榜单失败时返回本地缓存，按分数排序 —— 页面不白屏、不报错；
   4. 网络恢复（任一次读取成功）时自动把本地未同步成绩补传到云端；
   5. 对外接口不变：getTopN / getChampion 永远返回数组/对象，不抛异常。 */
(function (global) {
  'use strict';
  var REST = 'https://phmtbctpcpnjbvsgvvgn.supabase.co/rest/v1/game_scores';
  var KEY = 'sb_publishable_ffY9A8RrVJwu2_wvWJbO9Q_07WunKPv';
  var HEADERS = {
    'apikey': KEY,
    'Authorization': 'Bearer ' + KEY,
    'Content-Type': 'application/json'
  };
  var TIMEOUT = 6000;              // 单次请求超时（毫秒）
  var LS_KEY = 'LB_LOCAL_SCORES';  // 本地成绩缓存键
  var MAX_LOCAL = 300;             // 本地最多保留条数

  var GAME_NAMES = {
    kan_tu_xuan_pinyin: '看图选拼音', hanzi_pinyin: '汉字拼音消消乐',
    stroke: '汉字笔顺大师', unit_match: '识字消消乐', emoji_match: '汉字小达人',
    word_translate: '中英消消乐', idiom: '成语消消乐', pinyin_sentence: '汉字拼音连句',
    pinyin_wheel: '拼音大转盘', three_mode: '三模式闯关', calligraphy: '书法生成器',
    qing_family: '青字族转盘', radical: '偏旁绘制', stroke_demo: '笔顺演示', ziling: '字灵世界'
  };

  /* ===== 运行状态（供页面显示「实时 / 本机」） ===== */
  var STATE = { online: false, source: 'local', lastError: '' };

  /* ===== 本地缓存读写 ===== */
  function readLocal() {
    try {
      var raw = global.localStorage && global.localStorage.getItem(LS_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }
  function writeLocal(arr) {
    try {
      if (!global.localStorage) return;
      var kept = arr.slice(-MAX_LOCAL);
      global.localStorage.setItem(LS_KEY, JSON.stringify(kept));
    } catch (e) { /* 隐私模式/空间不足：静默降级，不影响游戏 */ }
  }
  function uid() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  /* ===== 带超时的 fetch ===== */
  function fetchTimeout(url, opts) {
    opts = opts || {};
    if (typeof AbortController === 'function') {
      var ctl = new AbortController();
      var timer = setTimeout(function () { ctl.abort(); }, TIMEOUT);
      var o = {};
      for (var k in opts) { if (Object.prototype.hasOwnProperty.call(opts, k)) o[k] = opts[k]; }
      o.signal = ctl.signal;
      return fetch(url, o).then(
        function (r) { clearTimeout(timer); return r; },
        function (e) { clearTimeout(timer); throw e; }
      );
    }
    return Promise.race([
      fetch(url, opts),
      new Promise(function (_, rej) { setTimeout(function () { rej(new Error('请求超时')); }, TIMEOUT); })
    ]);
  }

  /* ===== 规范化成绩记录 ===== */
  function normalize(rec) {
    rec = rec || {};
    return {
      player: String(rec.player || '匿名学员').trim().slice(0, 20) || '匿名学员',
      game_type: String(rec.game_type || 'hanzi_pinyin').slice(0, 40),
      mode: String(rec.mode || 'single').slice(0, 20),
      score: Math.max(0, Math.min(1000000, Number(rec.score) || 0)),
      correct: Math.max(0, Number(rec.correct) || 0),
      wrong: Math.max(0, Number(rec.wrong) || 0),
      duration: Math.max(0, Number(rec.duration) || 0),
      created_at: rec.created_at || new Date().toISOString()
    };
  }
  function sortByScore(a, b) { return (Number(b.score) || 0) - (Number(a.score) || 0); }
  function toPublic(r) {
    return {
      player: r.player, game_type: r.game_type, mode: r.mode, score: r.score,
      correct: r.correct, created_at: r.created_at,
      _local: r._synced === false
    };
  }

  /* ===== 把本地未同步成绩补传到云端（网络恢复时自动调用） ===== */
  var flushing = false;
  function flushPending() {
    if (flushing) return;
    var local = readLocal();
    var pending = local.filter(function (r) { return !r._synced; });
    if (!pending.length) return;
    flushing = true;
    (async function () {
      for (var i = 0; i < pending.length; i++) {
        var r = pending[i];
        try {
          var payload = {
            player: r.player, game_type: r.game_type, mode: r.mode,
            score: r.score, correct: r.correct, wrong: r.wrong,
            duration: r.duration, created_at: r.created_at
          };
          var res = await fetchTimeout(REST, {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'Prefer': 'return=representation' }),
            body: JSON.stringify(payload)
          });
          if (!res.ok) continue;
          var cur = readLocal();
          var hit = cur.filter(function (x) { return x._lid === r._lid; })[0];
          if (hit) { hit._synced = true; writeLocal(cur); }
        } catch (e) { /* 单条失败不影响其余，下次再试 */ }
      }
      flushing = false;
    })();
  }

  /* ===== 提交一局成绩：先写本地，再尝试上传；永不抛错 ===== */
  async function submitScore(rec) {
    var base = normalize(rec);
    var localRec = Object.assign({}, base, { _lid: uid(), _synced: false, _ts: Date.now() });
    var local = readLocal();
    local.push(localRec);
    writeLocal(local);

    try {
      var payload = {
        player: base.player, game_type: base.game_type, mode: base.mode,
        score: base.score, correct: base.correct, wrong: base.wrong,
        duration: base.duration, created_at: base.created_at
      };
      var res = await fetchTimeout(REST, {
        method: 'POST',
        headers: Object.assign({}, HEADERS, { 'Prefer': 'return=representation' }),
        body: JSON.stringify(payload)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var rows = await res.json();
      var cur = readLocal();
      var hit = cur.filter(function (x) { return x._lid === localRec._lid; })[0];
      if (hit) { hit._synced = true; writeLocal(cur); }
      STATE.online = true; STATE.source = 'remote'; STATE.lastError = '';
      flushPending();
      return (rows && rows[0]) || base;
    } catch (e) {
      STATE.online = false; STATE.source = 'local';
      STATE.lastError = (e && e.message) ? e.message : String(e);
      // 返回带本地标记的记录，调用方照常刷新榜单，不显示「同步失败」
      return Object.assign({}, localRec, { _local: true });
    }
  }

  /* ===== 拉取榜单：网络优先，失败用本地缓存；永不抛错 ===== */
  async function getTopN(limit, gameType) {
    var n = Math.max(1, Math.min(100, Number(limit) || 20));
    var url = REST + '?select=player,game_type,mode,score,correct,created_at&order=score.desc&limit=' + n;
    if (gameType) url += '&game_type=eq.' + encodeURIComponent(gameType);

    var local = readLocal();
    var localView = local
      .filter(function (r) { return !gameType || r.game_type === gameType; })
      .slice()
      .sort(sortByScore)
      .slice(0, n)
      .map(toPublic);

    try {
      var res = await fetchTimeout(url, { headers: HEADERS, cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var rows = await res.json();
      STATE.online = true; STATE.source = 'remote'; STATE.lastError = '';
      flushPending(); // 网络恢复：把离线期间的成绩补传
      // 远端为主 + 本地尚未同步的成绩（已同步的已在远端，避免重复）
      var pendingView = local
        .filter(function (r) { return !r._synced && (!gameType || r.game_type === gameType); })
        .map(toPublic);
      var merged = (rows || []).concat(pendingView).sort(sortByScore).slice(0, n);
      return merged;
    } catch (e) {
      STATE.online = false; STATE.source = 'local';
      STATE.lastError = (e && e.message) ? e.message : String(e);
      return localView;
    }
  }

  async function getChampion(gameType) {
    var list = await getTopN(1, gameType);
    return list && list[0] ? list[0] : null;
  }

  function gameName(key) { return GAME_NAMES[key] || key; }
  function getStatus() {
    return { online: STATE.online, source: STATE.source, pending: readLocal().filter(function (r) { return !r._synced; }).length };
  }

  global.LB = {
    submitScore: submitScore,
    getTopN: getTopN,
    getChampion: getChampion,
    gameName: gameName,
    getStatus: getStatus,
    GAME_NAMES: GAME_NAMES,
    REST: REST
  };
})(window);
