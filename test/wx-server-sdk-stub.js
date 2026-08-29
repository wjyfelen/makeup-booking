// 测试桩：内存版 wx-server-sdk —— 只实现三个云函数用到的 API 面
// （init / getWXContext / database().collection 的 add/where.get/get/doc.get/doc.update / callFunction）
const existingCollections = new Set();

const state = {
  openid: 'o-customer-1',      // 当前调用者，测试里切换
  // 集合表：写入即视为「已在控制台建好」；未建的集合被访问时抛 -502005（对齐真机）
  collections: new Proxy({}, {
    set(t, k, v) { existingCollections.add(k); t[k] = v; return true; },
    deleteProperty(t, k) { existingCollections.delete(k); delete t[k]; return true; }
  }),
  callFunctionHandler: null,   // 云函数内部再调云函数（refund）时的路由
  sentMessages: [],            // subscribeMessage.send 的调用记录
  sendShouldFail: false,       // 模拟 43101（授权次数不足）
  // 模板字段规格（来自 mp.weixin.qq.com「我的模板」实拉），用于校验 47003
  templateSpecs: {
    'Ty2X-qPczxu2ZuQdhTPKoP7Ga2cGBAkfstnkjNIACw0': ['character_string1', 'thing2', 'thing8', 'time11', 'thing12'],
    'DpsmSvotOqW1DjxSQWmdHFfxmT9X6weizkRrSWiwfmw': ['thing31', 'time2', 'thing7', 'phrase11', 'thing18']
  }
};
let seq = 0;

/**
 * 取集合。🔴 真机：集合不存在时报
 * `collection.get:fail -502005 database collection not exists`——
 * 桩原来自动建集合，把「忘建集合」这类线上故障全放过了
 * （2026-08-28 schedules 集合未建导致下单整条链路崩，真机才发现）。
 */
function coll(name) {
  if (!existingCollections.has(name)) {
    const e = new Error(`collection.get:fail -502005 database collection not exists. [ResourceNotFound] Db or Table not exist: ${name}.`);
    e.errCode = -502005;
    throw e;
  }
  return state.collections[name];
}

/** 测试用：显式声明某集合已建好 */
function createCollection(name) {
  if (!state.collections[name]) state.collections[name] = [];
  return state.collections[name];
}

/** 真机拒绝 undefined 值的写入；桩原来直接赋值，会放过漏传字段的 bug */
function rejectUndefined(data, path) {
  Object.keys(data).forEach((k) => {
    const v = data[k];
    const full = path ? path + '.' + k : k;
    if (v === undefined) throw new Error(`invalid data: field '${full}' is undefined`);
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(SET in v)) {
      rejectUndefined(v, full);
    }
  });
}

// 数据库命令：只实现云函数用到的 set（整对象替换，绕开 update 的合并语义）
// 与 in（字段值落在给定集合内，artists 云函数数未完成订单要用）
const SET = Symbol('dbSet');
const IN = Symbol('dbIn');
const command = {
  set: (v) => ({ [SET]: v }),
  in: (list) => ({ [IN]: list })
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
  // 云函数可以自己建集合（真机 wx-server-sdk 有这个 API）；已存在时报错
  async createCollection(name) {
    if (existingCollections.has(name)) {
      const e = new Error('collection already exist'); e.errCode = -501001; throw e;
    }
    createCollection(name);
    return { errMsg: 'createCollection:ok' };
  },
  collection(name) {
    const arr = coll(name);
    // 条件匹配：普通值全等；_.in(list) 判断字段值是否落在集合内
    const hit = (docVal, cond) => (cond && typeof cond === 'object' && IN in cond)
      ? cond[IN].indexOf(docVal) >= 0
      : docVal === cond;
    const match = (f) => arr.filter(d => Object.keys(f || {}).every(k => hit(d[k], f[k])));
    // 与真实云数据库一致：get() 单次最多 100 条（分页 bug 靠这个才测得出来）
    const paged = (rows, skip, limit) => rows.slice(skip, skip + Math.min(limit || 100, 100));
    const makeQuery = (f, skip, limit) => ({
      get: async () => ({ data: paged(match(f), skip || 0, limit).map(d => Object.assign({}, d)) }),
      // 真机 count 返回全量条数，不受单次 get 的 100 条上限约束
      count: async () => ({ total: match(f).length }),
      update: async ({ data }) => {
        rejectUndefined(data);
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
      add: async ({ data }) => {
        rejectUndefined(data);
        const _id = 'doc' + (++seq); arr.push(Object.assign({}, data, { _id })); return { _id };
      },
      get: async () => ({ data: paged(arr, 0, 100).map(d => Object.assign({}, d)) }),
      count: async () => ({ total: arr.length }),
      skip: (n) => makeQuery({}, n, undefined),
      limit: (m) => makeQuery({}, 0, m),
      where: (f) => makeQuery(f, 0, undefined),
      doc: (id) => ({
        get: async () => ({ data: Object.assign({}, arr.find(d => d._id === id)) }),
        update: async ({ data }) => {
          rejectUndefined(data);
          const t = arr.find(d => d._id === id);
          // 真机对不存在的文档 update 会报错，不是静默 0 行
          if (!t) { const e = new Error('document.update:fail -502002 document does not exist'); e.errCode = -502002; throw e; }
          applyUpdate(t, data);
          return { stats: { updated: 1 } };
        },
        remove: async () => {
          const i = arr.findIndex(d => d._id === id);
          if (i < 0) { const e = new Error('document.remove:fail -502002 document does not exist'); e.errCode = -502002; throw e; }
          arr.splice(i, 1);
          return { stats: { removed: 1 } };
        }
      })
    };
  }
};

module.exports = {
  init() {},
  openapi: {
    subscribeMessage: {
      // 按真实模板字段做校验：真机字段不齐/超长/格式错返回 47003，
      // 桩不校验就等于把 47003 全放过（模板字段是外部约束，必须在测试里守住）
      send: async (opts) => {
        const spec = state.templateSpecs[opts.templateId];
        if (spec) {
          const keys = Object.keys(opts.data || {});
          const missing = spec.filter(k => keys.indexOf(k) < 0);
          const extra = keys.filter(k => spec.indexOf(k) < 0);
          if (missing.length || extra.length) {
            const e = new Error(`invalid template data: missing=${missing} extra=${extra}`); e.errCode = 47003; throw e;
          }
          for (const k of keys) {
            const v = String((opts.data[k] || {}).value === undefined ? '' : opts.data[k].value);
            if (!v) { const e = new Error(`empty field ${k}`); e.errCode = 47003; throw e; }
            if (k.indexOf('thing') === 0 && v.length > 20) { const e = new Error(`thing too long: ${k}`); e.errCode = 47003; throw e; }
            if (k.indexOf('phrase') === 0 && v.length > 5) { const e = new Error(`phrase too long: ${k}`); e.errCode = 47003; throw e; }
            if (k.indexOf('time') === 0 && !/\d{4}-\d{2}-\d{2}/.test(v)) { const e = new Error(`bad time: ${k}`); e.errCode = 47003; throw e; }
          }
        }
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
  __state: state,
  __createCollection: createCollection
};
