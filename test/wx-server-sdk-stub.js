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
        rows.forEach(t => Object.assign(t, data));
        return { stats: { updated: rows.length } };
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
          if (t) Object.assign(t, data);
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
  database() { return dbApi; },
  callFunction(opts) {
    if (!state.callFunctionHandler) return Promise.reject(new Error('未配置 callFunctionHandler'));
    return state.callFunctionHandler(opts);
  },
  __state: state
};
