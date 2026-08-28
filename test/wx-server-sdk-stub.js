// 测试桩：内存版 wx-server-sdk —— 只实现三个云函数用到的 API 面
// （init / getWXContext / database().collection 的 add/where.get/get/doc.get/doc.update / callFunction）
const state = {
  openid: 'o-customer-1',      // 当前调用者，测试里切换
  collections: {},             // name -> [doc]
  callFunctionHandler: null,   // 云函数内部再调云函数（refund）时的路由
  sentMessages: [],            // subscribeMessage.send 的调用记录
  sendShouldFail: false        // 模拟 43101（授权次数不足）
};
let seq = 0;

function coll(name) {
  if (!state.collections[name]) state.collections[name] = [];
  return state.collections[name];
}

// 数据库命令：只实现云函数用到的 set（整对象替换，绕开 update 的合并语义）
const SET = Symbol('dbSet');
const command = {
  set: (v) => ({ [SET]: v })
};

/**
 * 模拟真实云数据库 update 的**合并**语义：嵌套对象逐层 $set，
 * 目标不是对象时报错（真机报 Cannot create field 'x' in element {y: null}）。
 * 🔴 桩必须跟真机一致，否则「取消已支付订单」这类崩溃测不出来（2026-08-28 实际漏过）。
 */
function applyUpdate(target, data, path) {
  Object.keys(data).forEach((k) => {
    const v = data[k];
    const full = path ? path + '.' + k : k;
    if (v && typeof v === 'object' && SET in v) { target[k] = v[SET]; return; }   // _.set 整体替换
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      if (target[k] === null || target[k] === undefined) {
        const leaf = Object.keys(v)[0];
        throw new Error(`Cannot create field '${leaf}' in element {${k}: ${target[k] === null ? 'null' : 'undefined'}} (path ${full})`);
      }
      if (typeof target[k] !== 'object') {
        throw new Error(`Cannot create field in non-object element {${k}}`);
      }
      applyUpdate(target[k], v, full);
      return;
    }
    target[k] = v;
  });
}

const dbApi = {
  collection(name) {
    const arr = coll(name);
    const match = (f) => arr.filter(d => Object.keys(f || {}).every(k => d[k] === f[k]));
    // 与真实云数据库一致：get() 单次最多 100 条（分页 bug 靠这个才测得出来）
    const paged = (rows, skip, limit) => rows.slice(skip, skip + Math.min(limit || 100, 100));
    const makeQuery = (f, skip, limit) => ({
      get: async () => ({ data: paged(match(f), skip || 0, limit).map(d => Object.assign({}, d)) }),
      update: async ({ data }) => {
        const rows = match(f);
        rows.forEach(t => applyUpdate(t, data));
        return { stats: { updated: rows.length } };
      },
      remove: async () => {
        const rows = match(f);
        rows.forEach(t => { const i = arr.indexOf(t); if (i >= 0) arr.splice(i, 1); });
        return { stats: { removed: rows.length } };
      },
      skip: (n) => makeQuery(f, n, limit),
      limit: (m) => makeQuery(f, skip, m)
    });
    return {
      add: async ({ data }) => { const _id = 'doc' + (++seq); arr.push(Object.assign({}, data, { _id })); return { _id }; },
      get: async () => ({ data: paged(arr, 0, 100).map(d => Object.assign({}, d)) }),
      skip: (n) => makeQuery({}, n, undefined),
      limit: (m) => makeQuery({}, 0, m),
      where: (f) => makeQuery(f, 0, undefined),
      doc: (id) => ({
        get: async () => ({ data: Object.assign({}, arr.find(d => d._id === id)) }),
        update: async ({ data }) => {
          const t = arr.find(d => d._id === id);
          if (t) applyUpdate(t, data);
          return { stats: { updated: t ? 1 : 0 } };
        }
      })
    };
  }
};

module.exports = {
  init() {},
  openapi: {
    subscribeMessage: {
      send: async (opts) => {
        state.sentMessages.push(opts);
        if (state.sendShouldFail) { const e = new Error('rid'); e.errCode = 43101; throw e; }
        return { errCode: 0 };
      }
    }
  },
  DYNAMIC_CURRENT_ENV: 'test-env',
  getWXContext() { return { OPENID: state.openid }; },
  database() { return Object.assign({ command: command }, dbApi); },
  callFunction(opts) {
    if (!state.callFunctionHandler) return Promise.reject(new Error('未配置 callFunctionHandler'));
    return state.callFunctionHandler(opts);
  },
  __state: state
};
