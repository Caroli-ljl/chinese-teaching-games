/* ============================================================================
 * cloudbase-bridge.js —— 把已销毁的 CloudBase 后端调用桥接到免费 Supabase
 *
 * 背景：原 7 款游戏的排行榜/学情/联机都依赖 CloudBase（已销毁，连不上）。
 * 本垫片劫持 window.cloudbase，让游戏的 scores 集合读写转给 window.LB
 * （Supabase REST，见 leaderboard.js），游戏主体代码一行都不用改。
 *
 * 覆盖范围（对应用户选择的「排行榜成绩共享」）：
 *   - collection('scores').add / where / orderBy / limit / get / watch → Supabase
 *   - collection('attempts').add → 静默丢弃（未选学情）
 *   - collection('rooms') 联机 → 静默降级（未选联机）
 *   - callFunction() 内容/AI API → 静默返回空（云端服务已下线）
 *
 * 隐私：本文件不含任何密钥；Supabase publishable key 在 leaderboard.js 中，
 *       按 Supabase 官方设计为前端可公开，写权限由服务端 RLS 控制。
 * ==========================================================================*/
(function (global) {
  'use strict';

  var LB = global.LB;

  function effectiveGameType(explicit) {
    if (explicit) return explicit;
    try { return global.GAME_TYPE || ''; } catch (e) { return ''; }
  }

  /* ---------- 集合查询对象：模拟 CloudBase 的链式调用 ---------- */
  function makeQuery(name) {
    var state = { gameType: '', limitN: 60 };
    var q = {};

    q.where = function (cond) {
      if (cond && cond.game_type) state.gameType = cond.game_type;
      return q;
    };
    q.orderBy = function () { return q; };          // 榜单固定按 score desc，由 LB 处理
    q.limit = function (n) { state.limitN = n; return q; };

    q.get = function () {
      if (name === 'scores') {
        var gt = effectiveGameType(state.gameType);
        return LB.getTopN(state.limitN, gt || undefined).then(function (rows) {
          return { data: rows };
        });
      }
      // attempts / rooms 等非榜单集合：返回空，不影响游戏流程
      return Promise.resolve({ data: [] });
    };

    q.add = function (rec) {
      if (name === 'scores') {
        rec = rec || {};
        if (!rec.game_type) rec.game_type = effectiveGameType('') || 'hanzi_pinyin';
        return Promise.resolve(LB.submitScore(rec)).then(function (saved) {
          return { id: (saved && saved._lid) || ('lb-' + Date.now()) };
        });
      }
      // attempts：用户未选学情记录，静默丢弃；rooms：未选联机
      return Promise.resolve({ id: 'noop-' + Date.now() });
    };

    q.watch = function (opt) {
      // 实时推送：各游戏本身已有 setInterval 轮询（8s），这里返回空 watcher 即可。
      // 不额外触发，避免双重刷新。保留 close 接口以兼容游戏调用。
      return {
        close: function () {},
        _close: function () {}
      };
    };

    // 联机房间文档接口（未启用联机，静默降级，保证不抛错）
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

  /* ---------- 假的 CloudBase SDK ---------- */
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
        // 内容 API / AI 云函数：云端已下线，静默返回空，避免控制台报错
        return Promise.resolve({ result: { ok: true, items: [] } });
      }
    };
  }

  var fakeSDK = { init: function () { return makeTcb(); } };

  /* ---------- 劫持 window.cloudbase：吞掉真实 SDK，永远返回垫片 ----------
     用 defineProperty 而非直接赋值，确保无论 cloudbase.full.js 是同步还是 defer、
     先加载还是后加载，window.cloudbase 都稳定返回垫片，不受脚本顺序影响。 */
  try {
    Object.defineProperty(global, 'cloudbase', {
      configurable: true,
      enumerable: true,
      get: function () { return fakeSDK; },
      set: function () { /* 吞掉真实 SDK 赋值 */ }
    });
  } catch (e) {
    global.cloudbase = fakeSDK;  // 极端降级
  }
})(window);
