/* ============================================================================
 * supabase-bridge.js —— 游戏与 Supabase 之间的轻量桥接
 *
 * 所有排行榜成绩读写都转发给 window.LB（Supabase REST，见 leaderboard.js）。
 * 本文件不加载、不连接任何旧云端 SDK，数据只存 Supabase 免费项目。
 *
 * 为兼容游戏内 common.js 的历史调用，仍暴露同名窗口对象作为别名，
 * 但其实现完全是本地转发，不含任何旧云端逻辑或网络请求。
 *
 *   - collection('scores').add / where / orderBy / limit / get / watch → Supabase
 *   - 其他集合（attempts/rooms）→ 静默空响应（未启用学情/联机）
 *   - callFunction() → 静默空响应（云端函数已下线）
 * ==========================================================================*/
(function (global) {
  'use strict';

  function LB() {
    return global.LB;
  }

  function effectiveGameType(explicit) {
    if (explicit) return explicit;
    try { return global.GAME_TYPE || ''; } catch (e) { return ''; }
  }

  function makeQuery(name) {
    var state = { gameType: '', limitN: 60 };
    var q = {};

    q.where = function (cond) {
      if (cond && cond.game_type) state.gameType = cond.game_type;
      return q;
    };
    q.orderBy = function () { return q; };
    q.limit = function (n) { state.limitN = n; return q; };

    q.get = function () {
      if (name === 'scores') {
        var l = LB();
        if (!l) return Promise.resolve({ data: [] });
        var gt = effectiveGameType(state.gameType);
        return l.getTopN(state.limitN, gt || undefined).then(function (rows) {
          return { data: rows };
        });
      }
      return Promise.resolve({ data: [] });
    };

    q.add = function (rec) {
      if (name === 'scores') {
        var l = LB();
        if (!l) return Promise.resolve({ id: 'noop-nolb' });
        rec = rec || {};
        if (!rec.game_type) rec.game_type = effectiveGameType('') || 'hanzi_pinyin';
        return Promise.resolve(l.submitScore(rec)).then(function (saved) {
          return { id: (saved && saved._lid) || ('lb-' + Date.now()) };
        });
      }
      return Promise.resolve({ id: 'noop-' + Date.now() });
    };

    q.watch = function () { return { close: function () {}, _close: function () {} }; };

    q.doc = function () {
      return {
        get: function () { return Promise.resolve({ data: [] }); },
        set: function () { return Promise.resolve({}); },
        update: function () { return Promise.resolve({}); },
        watch: function () { return { close: function () {} }; }
      };
    };

    return q;
  }

  function makeTcb() {
    return {
      auth: function () {
        return {
          signInAnonymously: function () { return Promise.resolve({}); },
          currentUser: { uid: 'local' }
        };
      },
      database: function () {
        return { collection: function (name) { return makeQuery(name); } };
      },
      callFunction: function () {
        return Promise.resolve({ result: { ok: true, items: [] } });
      }
    };
  }

  var fakeSDK = { init: function () { return makeTcb(); } };
  global.SupaBridge = fakeSDK;

  // 兼容别名：common.js 仍以旧名访问，实际拿到的是上面的纯 Supabase 转发对象。
  try {
    Object.defineProperty(global, 'cloudbase', {
      configurable: true,
      enumerable: true,
      get: function () { return fakeSDK; },
      set: function () { /* 忽略任何旧 SDK 赋值 */ }
    });
  } catch (e) {
    global.cloudbase = fakeSDK;
  }
})(window);
