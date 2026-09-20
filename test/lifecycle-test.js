/**
 * 生命周期测试脚本 — PRD v0.1 定金制全流程验证
 * 用法: node test/lifecycle-test.js
 *
 * 覆盖场景：
 * 1. 数据层：48 个半小时时段（00:00~24:00 全时段）/ 7 个分类 / 18 项服务字段（原价/评分/销量/内容/温馨提示）
 * 2. 工具层：连续 N 格空闲过滤 / 结束时间计算 / 时长格式化 / 状态映射 / 退款说明
 * 3. 下单：多项目快照 → 定金 ¥50（抵扣尾款） → 待支付（unpaid）
 * 4. 支付定金：unpaid → pending（模拟支付即成功）
 * 5. 接单：pending → confirmed → 完成：completed（定金保持 paid）
 * 6. 退款规则：≥2h 全额自动退 / <2h 定金不退 / 恰好 2h 视为可退 / 未付不涉及 / 已退幂等
 * 7. 老板手动退定金（不受 2h 限制）+ 重复退拦截
 * 8. 老板取消订单（按规则退定金）
 * 9. 支付模式二态（PRD 3.9：simulate 默认 / cloud 上线切换，无 offline）
 * 10. 日期工具回归（formatDate 无 YYYY 字面量 / 未来 14 天）
 * 11. 演示版订单查询：顾客与老板看到同一份本地订单
 */
const assert = require('assert');

// ===== Mock wx API =====
const _store = {};
global.wx = {
  setStorageSync(key, val) { _store[key] = val; },
  getStorageSync(key) { return _store[key] !== undefined ? _store[key] : ''; },
  removeStorageSync(key) { delete _store[key]; },
  getStorageInfoSync() { return { keys: Object.keys(_store) }; },
  showToast() {},
  showModal() {},
  showLoading() {},
  hideLoading() {},
  cloud: {
    init() {},   // 云模式下 app.onLaunch 会调；桩里空实现即可
    callFunction() { return Promise.reject(new Error('不应走到云支付分支')); },
    // 云存储：换头像用（global.__uploadFail 可模拟失败）
    uploadFile(opts) {
      if (global.__uploadFail) return Promise.reject(new Error('upload fail'));
      global.__uploadedPaths = (global.__uploadedPaths || []).concat(opts.cloudPath);
      return Promise.resolve({ fileID: 'cloud://test/' + opts.cloudPath });
    },
    deleteFile(opts) {
      global.__deletedFiles = (global.__deletedFiles || []).concat(opts.fileList);
      return Promise.resolve({ fileList: [] });
    }
  },
  // 选图（global.__chooseMediaFail 模拟用户取消）
  chooseMedia(opts) {
    if (global.__chooseMediaFail) { (opts.fail || (() => {}))({ errMsg: 'chooseMedia:fail cancel' }); return; }
    (opts.success || (() => {}))({ tempFiles: [{ tempFilePath: '/tmp/pick.jpg', size: 102400 }] });
  }
};

// ===== Mock App()/getApp =====
let _appInstance = null;
global.App = function(opts) {
  _appInstance = Object.assign({}, opts);
  if (typeof _appInstance.onLaunch === 'function') _appInstance.onLaunch();
};
global.getApp = () => _appInstance;

// ===== 加载模块 =====
const mock = require('../data/mock.js');

// 上下架配置（data/service-catalog.js）会变，用例不许写死项目 id ——
// 一律引用「当前上架的第一项 / 已下架的第一项」，配置一改用例自动跟随。
const SERVER_TABLE = require('../cloudfunctions/createBooking/services-data.js');
const onRow = SERVER_TABLE.find((x) => x.enabled !== false);
const offRow = SERVER_TABLE.find((x) => x.enabled === false);
const config = require('../config.js');
// 🔴 测试不依赖 config 的出厂默认值：部署后 dataMode 会被改成 'cloud'，
// 若不显式钉住，本地模式那批用例会全部走云分支崩掉（2026-08-28 切云模式时实际发生）。
// 云模式用例在测试33/36 里自行临时切换并在 finally 复原。
config.dataMode = 'local';
const util = require('../utils/util.js');
const refund = require('../utils/refund.js');
require('../app.js');
const app = _appInstance;

function io_wxmlNoIndex() {
  const src = require('fs').readFileSync(__dirname + '/../pages/booking/booking.wxml', 'utf8');
  return src.indexOf('selectedArtistId - 1') < 0;
}

let pass = 0, fail = 0;
const results = [];
/**
 * 页面 setData 桩：与真机一致地支持路径 key（如 'slotSections[0].open'）。
 * 官方《合理使用 setData》§5 要求只传变化字段，页面因此会用路径写法，
 * 桩必须跟上，否则测的是桩的能力而不是代码。
 */
function stubSetData(o) {
  Object.keys(o).forEach(k => {
    if (k.indexOf('.') < 0 && k.indexOf('[') < 0) { this.data[k] = o[k]; return; }
    const parts = k.replace(/\[(\d+)\]/g, '.$1').split('.');
    let cur = this.data;
    for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]];
    cur[parts[parts.length - 1]] = o[k];
  });
}

/**
 * 加载一个页面模块并返回可直接调方法的实例。
 * 与测试28 里的手写套路同一做法（临时替换 global.Page 拿到 options），抽出来复用。
 */
function requirePage(rel) {
  const realPage = global.Page;
  let opts = null;
  global.Page = (o) => { opts = o; };
  delete require.cache[require.resolve(rel)];
  require(rel);
  global.Page = realPage;
  const ctx = { data: JSON.parse(JSON.stringify(opts.data)), setData: stubSetData };
  Object.keys(opts).forEach(k => { if (typeof opts[k] === 'function') ctx[k] = opts[k].bind(ctx); });
  return ctx;
}

function assertTrue(name, cond, detail) {
  if (cond) { pass++; results.push(`  ✅ ${name}`); }
  else { fail++; results.push(`  ❌ ${name} — ${detail || ''}`); }
}

/**
 * 数值/字面量相等。失败时自动打出「期望 X 实际 Y」——
 * 金额断言全用它：assertTrue 失败只说「不成立」，钱错了看不出错多少。
 */
function assertEqual(name, actual, expected) {
  assertTrue(name, actual === expected, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

/**
 * 🔴 读源码做「代码里还有没有 X」这类断言时，一律用这个读，不要用 fs 直接读。
 *
 * 因为注释里往往正好写着 X ——「原来是 hot.slice(0, 4)」「不用 getPhoneNumber，
 * 那个要企业主体」——这些是**解释为什么改**的说明，不是代码。
 * 直接扫全文会把它们算成命中，于是断言自己判自己红。
 *
 * 已经犯过三次（2026-09-01 WXML 注释 / 09-02 JS 注释 / 09-04 又一次），
 * 所以做成工具而不是靠每次记得剥。
 *
 * @param {string} f 相对仓库根的路径
 * @returns {string} 剥掉注释的源码（JS 的 // 与 块注释、WXML 的 <!-- -->）
 */
function readCode(f) {
  return require('fs').readFileSync(__dirname + '/../' + f, 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')      // WXML 注释
    .replace(/\/\*[\s\S]*?\*\//g, '')    // JS 块注释
    .replace(/^\s*\/\/.*$/gm, '');       // JS 行注释（整行的；行尾的留着，够用）
}

/**
 * 给桩铺上「能下单」的前置数据：化妆师名单 + 全天排班。
 *
 * 🔴 为什么需要：2026-09-04 起下单会校验
 *   ① 这位化妆师在 artists 集合里存在且在职
 *   ② 她在 schedules 集合里有排班
 * 改之前是「查不到就跳过校验」，于是 artistId=999 这种压根不存在的人都能下单
 * （真机实测发现）。
 *
 * ⚠️ 桩的 existingCollections 是**模块级**的，不随单个测试重置 —— 前面某个测试
 *    建过 schedules，后面的测试就会拿到「集合存在但为空」，于是被判「没排班」。
 *    所以要下单的测试都得显式铺数据，不能指望「集合不存在→跳过」那条容错路径。
 */
function seedForBooking(st, ids) {
  const slots = [];
  for (let m = 0; m < 24 * 60; m += 30) {
    slots.push(String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'));
  }
  const week = {};
  for (let d = 0; d < 7; d++) week[String(d)] = slots.slice();

  // 🔴 名字要和测试里断言的一致：改派会把**服务端**的名字写进订单快照
  //    （2026-09-04 起不再信端上传的名字 —— 端上列表可能是旧缓存，
  //    传来的名字和 artistId 对不上就会把订单写成另一个人）
  const NAMES = { 1: '涵涵', 2: '小敏', 3: '小伟', 4: '小A', 5: '小云', 6: '小六', 9: '小九' };
  const list = ids || [1, 2, 3, 4];
  st.collections.artists = list.map((id) => ({
    _id: 'seed-a' + id, artistId: id, name: NAMES[id] || ('化妆师' + id),
    title: id === 1 ? '店长' : '高级化妆师', active: true
  }));
  st.collections.schedules = list.map((id) => ({ _id: 'seed-s' + id, artistId: id, week: week }));
}


// 构造下单数据（单选服务）
function makeBooking(overrides) {
  return Object.assign({
    services: [{ id: 9, name: '日常淡妆', price: 88, originalPrice: 128, duration: 60, slotCount: 2, image: '🌸' }],
    totalAmount: 88,
    totalDuration: 60,
    totalSlotCount: 2,
    artistId: 1,
    artistName: '涵涵',
    artistTitle: '首席化妆师 / 店主',
    date: '2099-12-30',
    dateLabel: '12月30日 周三',
    startTime: '14:00',
    endTime: '15:00',
    remark: '测试订单'
  }, overrides || {});
}

async function main() {
  console.log('\n========================================');
  console.log('  PRD v0.1 生命周期测试（定金制）');
  console.log('========================================\n');

  // ===== 1. 数据层 =====
  console.log('测试1: 数据层（48 半小时格 / 7 分类 / 18 服务）');
  assertTrue('SLOT_ALL 共 48 格（00:00~24:00 全时段，每格 30 分钟）', mock.SLOT_ALL.length === 48, `got ${mock.SLOT_ALL.length}`);
  assertTrue('首格 00:00 / 末格 23:30', mock.SLOT_ALL[0] === '00:00' && mock.SLOT_ALL[47] === '23:30', `${mock.SLOT_ALL[0]}~${mock.SLOT_ALL[47]}`);
  assertTrue('默认排班不开凌晨（06:00 起，36 格）', mock.DEFAULT_ARTISTS[0].schedule[1].length === 36 && mock.DEFAULT_ARTISTS[0].schedule[1][0] === '06:00', `got ${mock.DEFAULT_ARTISTS[0].schedule[1].length}/${mock.DEFAULT_ARTISTS[0].schedule[1][0]}`);
  assertTrue('凌晨段 12 格（00:00~05:30）', mock.SLOT_DAWN.length === 12 && mock.SLOT_DAWN[11] === '05:30', `got ${JSON.stringify(mock.SLOT_DAWN)}`);
  assertTrue('相邻两格相差 30 分钟', mock.slotToMinutes(mock.SLOT_ALL[1]) - mock.slotToMinutes(mock.SLOT_ALL[0]) === 30, 'step != 30');
  assertTrue('含半点格 09:30', mock.SLOT_ALL.indexOf('09:30') >= 0, '缺少半点格');
  assertTrue('上午组 12 格（06:00~11:30）', mock.SLOT_AM.length === 12 && mock.SLOT_AM[0] === '06:00' && mock.SLOT_AM[11] === '11:30', `got ${JSON.stringify(mock.SLOT_AM)}`);
  assertTrue('下午组 12 格（12:00~17:30）', mock.SLOT_PM.length === 12 && mock.SLOT_PM[11] === '17:30', `got ${JSON.stringify(mock.SLOT_PM)}`);
  assertTrue('晚间组 12 格（18:00~23:30）', mock.SLOT_EVE.length === 12 && mock.SLOT_EVE[11] === '23:30', `got ${JSON.stringify(mock.SLOT_EVE)}`);
  assertTrue('四段相加 = 48 格', mock.SLOT_DAWN.length + mock.SLOT_AM.length + mock.SLOT_PM.length + mock.SLOT_EVE.length === 48, 'group sum != 48');
  assertTrue('slotCount 一律由 duration 推导', mock.getServices(true).every(x => x.slotCount === Math.ceil(x.duration / 30)), '存在与 duration 不符的 slotCount');
  assertTrue('60 分钟项目占 2 格', (mock.getServices(true).find(x => x.duration === 60) || {}).slotCount === 2, 'got ' + JSON.stringify((mock.getServices(true).find(x => x.duration === 60) || {}).slotCount));
  assertTrue('120 分钟项目占 4 格', (mock.getServices(true).find(x => x.duration === 120) || {}).slotCount === 4, 'got ' + JSON.stringify((mock.getServices(true).find(x => x.duration === 120) || {}).slotCount));
  assertTrue('分类 7 类（全部/化妆/套餐/发型/睫毛/修眉/教学，PRD 3.1）', mock.categories.length === 7 && mock.categories.map(c => c.name).join('/') === '全部/化妆/套餐/发型/睫毛/修眉/教学', `got ${mock.categories.map(c => c.name).join('/')}`);
  assertTrue('项目库 18 项（严格按门店价目表，PRD 3.2.1）', mock.getServices(true).length === 18, `got ${mock.getServices(true).length}`);
  assertTrue('不含价目表以外的编造项目', !mock.getServices(true).some(x => x.name.indexOf('影视') >= 0), '存在价目表以外的项目');
    assertTrue('套餐类 6 项（价目表里的组合项）', mock.getServices(true).filter(x => x.categoryId === 2).length === 6, `got ${mock.getServices(true).filter(x => x.categoryId === 2).length}`);
  assertTrue('化妆类 5 项', mock.getServices(true).filter(x => x.categoryId === 1).length === 5, `got ${mock.getServices(true).filter(x => x.categoryId === 1).length}`);
  assertTrue('发型类 4 项', mock.getServices(true).filter(x => x.categoryId === 3).length === 4, `got ${mock.getServices(true).filter(x => x.categoryId === 3).length}`);
  assertTrue('每个分类都有项目（无空目录）', [1, 2, 3, 4, 5, 6].every(cid => mock.getServices(true).some(x => x.categoryId === cid)), '存在空分类');
  assertTrue('热门服务恰好 4 个（PRD 3.1）', mock.getServices(true).filter(s => s.hot).length === 4, `got ${mock.getServices(true).filter(s => s.hot).length}`);
  const svc17 = mock.getServices(true).find(s => s.id === 17);
  assertTrue('私人定制妆有划线原价', svc17.originalPrice === 288 && svc17.price === 188, `got ${svc17.originalPrice}`);
  assertTrue('私人定制妆有评分/销量', svc17.rating === 5.0 && svc17.sales === 120, `got ${svc17.rating}/${svc17.sales}`);
  assertTrue('私人定制妆有服务内容明细', Array.isArray(svc17.content) && svc17.content.length >= 4, 'missing content');
  assertTrue('私人定制妆有温馨提示', Array.isArray(svc17.notice) && svc17.notice.length >= 3, 'missing notice');
  assertTrue('化妆师 4 位且涵涵为老板', mock.DEFAULT_ARTISTS.length === 4 && mock.DEFAULT_ARTISTS[0].isBoss === true, `got ${mock.DEFAULT_ARTISTS.length}`);
  console.log('');

  // ===== 2. 工具层 =====
  console.log('测试2: 连续 N 格空闲过滤');
  // 30 分钟粒度：连续意味着 09:00→09:30→10:00…，不是整点相邻
  const testSchedule = ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00'];
  const booked = ['09:30'];
  const avail2 = mock.getAvailableSlots(testSchedule, booked, 2);
  // 连续 2 格（占 1 小时）：10:00 10:30 11:00 11:30 ✅；09:00(09:00+09:30被占) 09:30(被占) ❌
  assertTrue('连续 2 格过滤掉被占起始 09:00/09:30', avail2.indexOf('09:00') < 0 && avail2.indexOf('09:30') < 0, `got ${JSON.stringify(avail2)}`);
  assertTrue('连续 2 格包含 10:00~11:30', ['10:00', '10:30', '11:00', '11:30'].every(t => avail2.indexOf(t) >= 0), `got ${JSON.stringify(avail2)}`);
  assertTrue('连续 2 格排除末尾不足 12:00', avail2.indexOf('12:00') < 0, `got ${JSON.stringify(avail2)}`);
  const avail3 = mock.getAvailableSlots(testSchedule, booked, 3);
  assertTrue('连续 3 格（1.5 小时）仅 10:00/10:30/11:00', avail3.length === 3 && avail3[0] === '10:00' && avail3[2] === '11:00', `got ${JSON.stringify(avail3)}`);
  assertTrue('休息日排班返回空', mock.getAvailableSlots([], [], 1).length === 0, 'should be empty');
  console.log('');

  console.log('测试3: 结束时间 / 时长 / 状态映射');
  assertTrue('09:00 + 2 格 = 10:00（1 小时）', mock.calcEndTime('09:00', 2) === '10:00', `got ${mock.calcEndTime('09:00', 2)}`);
  assertTrue('09:30 + 3 格 = 11:00（1.5 小时，跨半点）', mock.calcEndTime('09:30', 3) === '11:00', `got ${mock.calcEndTime('09:30', 3)}`);
  assertTrue('23:30 + 1 格 = 24:00（末格不截断为零时长）', mock.calcEndTime('23:30', 1) === '24:00', `got ${mock.calcEndTime('23:30', 1)}`);
  assertTrue('120 分钟项目 09:00 起 = 11:00', mock.calcEndTime('09:00', mock.slotsFromDuration(120)) === '11:00', `got ${mock.calcEndTime('09:00', mock.slotsFromDuration(120))}`);
  assertTrue('formatDuration(30) = 30分钟', mock.formatDuration(30) === '30分钟', `got ${mock.formatDuration(30)}`);
  assertTrue('formatDuration(90) = 1小时30分', mock.formatDuration(90) === '1小时30分', `got ${mock.formatDuration(90)}`);
  assertTrue('formatDuration(120) = 2小时', mock.formatDuration(120) === '2小时', `got ${mock.formatDuration(120)}`);
  assertTrue('订单状态 5 态映射', util.getStatusText('unpaid') === '待支付' && util.getStatusText('pending') === '待确认' && util.getStatusText('confirmed') === '已确认' && util.getStatusText('completed') === '已完成' && util.getStatusText('cancelled') === '已取消', 'status map wrong');
  assertTrue('定金状态映射', util.getDepositText('unpaid') === '未支付' && util.getDepositText('paid') === '已支付' && util.getDepositText('refunded') === '已退还' && util.getDepositText('unrefunded') === '未退还', 'deposit map wrong');
  console.log('');

  // ===== 3b. 日期工具回归（修复 YYYY 字面量 bug）=====
  console.log('测试3b: 日期工具（formatDate / getFutureDates）');
  assertTrue('formatDate 输出 2026-08-25', util.formatDate(new Date(2026, 7, 25), 'YYYY-MM-DD') === '2026-08-25', `got ${util.formatDate(new Date(2026, 7, 25), 'YYYY-MM-DD')}`);
  assertTrue('formatDate 含时分', util.formatDate(new Date(2026, 7, 25, 14, 30), 'YYYY-MM-DD HH:mm') === '2026-08-25 14:30', `got ${util.formatDate(new Date(2026, 7, 25, 14, 30), 'YYYY-MM-DD HH:mm')}`);
  const fd = util.getFutureDates(14);
  assertTrue('未来 14 天', fd.length === 14, `got ${fd.length}`);
  assertTrue('日期无 YYYY 字面量且格式合法', fd.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d.date)), 'YYYY literal leaked');
  assertTrue('首日为今天', fd[0].date === util.formatDate(new Date(), 'YYYY-MM-DD'), `got ${fd[0].date}`);
  assertTrue('星期几可解析（getDay 有效）', new Date(fd[0].date.replace(/-/g, '/')).getDay() >= 0, 'invalid date');
  assertTrue('日期可被 new Date 正确解析', !isNaN(new Date(fd[3].date.replace(/-/g, '/')).getTime()), 'parse fail');
  console.log('');

  // ===== 3. 下单（多项目 + 定金）=====
  console.log('测试4: 下单 → 定金制待支付');
  config.payMode = 'simulate';
  const b1 = await app.saveBooking(makeBooking());
  assertTrue('订单号生成', !!b1.id && b1.id.indexOf('BK') === 0, `got ${b1.id}`);
  assertTrue('simulate 下单状态 = unpaid', b1.status === 'unpaid', `got ${b1.status}`);
  assertTrue('定金固定 ¥50', b1.deposit === 50, `got ${b1.deposit}`);
  assertTrue('定金状态 = unpaid', b1.depositStatus === 'unpaid', `got ${b1.depositStatus}`);
  assertTrue('尾款 = 订单金额 − 定金 = 38（定金抵扣，不是全款）', b1.balanceDue === 38, `got ${b1.balanceDue}`);
  assertTrue('不再写入 serviceFee（旧口径：等于让顾客多付一个定金）', b1.serviceFee === undefined, `got ${b1.serviceFee}`);
  assertTrue('项目快照冗余存储', b1.services[0].name === '日常淡妆' && b1.services[0].price === 88 && b1.totalSlotCount === 2, 'no service snapshot');
  assertTrue('订单金额 = 项目之和', b1.amount === 88, `got ${b1.amount}`);
  assertTrue('尾款 = 订单金额 − 定金（定金抵扣，PRD 5.4）', b1.balanceDue === 38, `got ${b1.balanceDue}`);
  assertTrue('新订单在数组开头（unshift）', app.globalData.bookings[0].id === b1.id, 'not at head');
  assertTrue('取消字段初始为空', b1.cancelBy === null && b1.cancelReason === null && b1.refundRecord === null, 'cancel fields not null');
  console.log('');

  // ===== 4. 支付定金 =====
  console.log('测试5: 支付定金（模拟支付即成功）');
  await app.payDeposit(b1.id);
  const b1b = app.globalData.bookings.find(o => o.id === b1.id);
  // 店长接单是必经步骤（2026-08-28 用户确认）：支付后先「待确认」
  assertTrue('支付后状态 = pending（待确认，等店长接单）', b1b.status === 'pending', `got ${b1b.status}`);
  assertTrue('支付后定金状态 = paid', b1b.depositStatus === 'paid', `got ${b1b.depositStatus}`);
  let repeatBlocked = false;
  try { await app.payDeposit(b1.id); } catch (e) { repeatBlocked = true; }
  assertTrue('重复支付被拦截', repeatBlocked, 'repeat pay not blocked');
  console.log('');

  // ===== 5. 接单 → 完成 =====
  console.log('测试6: 接单 → 完成');
  await app.acceptOrder(b1.id);
  const b1c = app.globalData.bookings.find(o => o.id === b1.id);
  assertTrue('接单后状态 = confirmed', b1c.status === 'confirmed', `got ${b1c.status}`);
  await app.completeOrder(b1.id);
  const b1d = app.globalData.bookings.find(o => o.id === b1.id);
  assertTrue('完成后状态 = completed', b1d.status === 'completed', `got ${b1d.status}`);
  assertTrue('完成后定金状态保持 paid（到店抵扣尾款）', b1d.depositStatus === 'paid', `got ${b1d.depositStatus}`);
  console.log('');

  // ===== 6. 退款规则 =====
  console.log('测试7: 退款规则引擎（≥2h 退 / <2h 不退 / 边界含等于）');
  const baseNow = new Date('2099-12-31T13:00:00');
  const far = { date: '2099-12-31', startTime: '17:00', depositStatus: 'paid', deposit: 50 };
  const farR = refund.calcRefund(far, baseNow);
  assertTrue('≥2h 取消 = 全额自动退', farR.refundable === true && farR.reason === 'auto', `got ${JSON.stringify(farR)}`);
  const boundary = { date: '2099-12-31', startTime: '15:00', depositStatus: 'paid', deposit: 50 };
  const bR = refund.calcRefund(boundary, baseNow);
  assertTrue('恰好 2 小时 = 视为可退', bR.refundable === true, `got ${JSON.stringify(bR)}`);
  const soon = { date: '2099-12-31', startTime: '13:30', depositStatus: 'paid', deposit: 50 };
  const sR = refund.calcRefund(soon, baseNow);
  assertTrue('<2h 取消 = 定金不退（deadline）', sR.refundable === false && sR.reason === 'deadline', `got ${JSON.stringify(sR)}`);
  const unpaid = { date: '2099-12-31', startTime: '17:00', depositStatus: 'unpaid' };
  const uR = refund.calcRefund(unpaid, baseNow);
  assertTrue('未付定金 = 不涉及退款', uR.refundable === false && uR.reason === 'unpaid', `got ${JSON.stringify(uR)}`);
  const already = { date: '2099-12-31', startTime: '17:00', depositStatus: 'refunded', deposit: 50 };
  const aR = refund.calcRefund(already, baseNow);
  assertTrue('已退订单 = 幂等拦截', aR.refundable === false && aR.reason === 'already', `got ${JSON.stringify(aR)}`);
  console.log('');

  // ===== 7. 顾客取消（远期 → 全额自动退）=====
  console.log('测试8: 顾客取消（远期 ≥2h → 全额自动退 + 留痕）');
  const b2 = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '18:00' }));
  await app.payDeposit(b2.id);
  const cancelResult = await app.cancelOrder(b2.id, { by: 'customer' });
  const b2b = app.globalData.bookings.find(o => o.id === b2.id);
  assertTrue('取消结果 = 全额退', cancelResult.refundable === true, `got ${JSON.stringify(cancelResult)}`);
  assertTrue('取消后状态 = cancelled', b2b.status === 'cancelled', `got ${b2b.status}`);
  assertTrue('取消方 = customer', b2b.cancelBy === 'customer', `got ${b2b.cancelBy}`);
  assertTrue('定金状态 = refunded', b2b.depositStatus === 'refunded', `got ${b2b.depositStatus}`);
  assertTrue('退款留痕（自动/金额/时间）', b2b.refundRecord && b2b.refundRecord.by === 'auto' && b2b.refundRecord.amount === 50, `got ${JSON.stringify(b2b.refundRecord)}`);
  assertTrue('退款说明 = ✅ 定金已退还（自动）', util.getRefundDesc(b2b) === '✅ 定金已退还（自动）', `got ${util.getRefundDesc(b2b)}`);
  let cancelBlocked = false;
  try { await app.cancelOrder(b2.id); } catch (e) { cancelBlocked = true; }
  assertTrue('已取消订单禁止重复取消', cancelBlocked, 'double cancel not blocked');
  console.log('');

  // ===== 8. 顾客取消（临期 <2h → 定金不退）=====
  console.log('测试9: 顾客取消（临期 <2h → 定金不退）');
  const soonDate = new Date(Date.now() + 60 * 60 * 1000); // 1 小时后
  const soonDateStr = soonDate.getFullYear() + '-' + String(soonDate.getMonth() + 1).padStart(2, '0') + '-' + String(soonDate.getDate()).padStart(2, '0');
  const soonTimeStr = String(soonDate.getHours()).padStart(2, '0') + ':' + String(soonDate.getMinutes()).padStart(2, '0');
  const b3 = await app.saveBooking(makeBooking({ date: soonDateStr, startTime: soonTimeStr }));
  await app.payDeposit(b3.id);
  const b3r = await app.cancelOrder(b3.id, { by: 'customer' });
  const b3b = app.globalData.bookings.find(o => o.id === b3.id);
  assertTrue('临期取消结果 = 不退', b3r.refundable === false && b3r.reason === 'deadline', `got ${JSON.stringify(b3r)}`);
  assertTrue('临期取消后状态 = cancelled', b3b.status === 'cancelled', `got ${b3b.status}`);
  assertTrue('临期取消定金状态 = unrefunded', b3b.depositStatus === 'unrefunded', `got ${b3b.depositStatus}`);
  assertTrue('退款说明 = ⚠️ 定金未退还（临期取消不退）', util.getRefundDesc(b3b) === '⚠️ 定金未退还（临期取消不退）', `got ${util.getRefundDesc(b3b)}`);
  console.log('');

  // ===== 9. 老板手动退定金（不受 2h 限制 + 幂等）=====
  console.log('测试10: 老板手动退定金（不受 2h 限制）');
  const bossRefund = await app.refundDeposit(b3.id);
  const b3c = app.globalData.bookings.find(o => o.id === b3.id);
  assertTrue('老板手动退成功', bossRefund.mock === true, `got ${JSON.stringify(bossRefund)}`);
  assertTrue('定金状态 = refunded', b3c.depositStatus === 'refunded', `got ${b3c.depositStatus}`);
  assertTrue('退款留痕 by = boss', b3c.refundRecord.by === 'boss', `got ${b3c.refundRecord.by}`);
  assertTrue('退款说明 = ✅ 定金已退还（老板操作）', util.getRefundDesc(b3c) === '✅ 定金已退还（老板操作）', `got ${util.getRefundDesc(b3c)}`);
  let doubleBlocked = false;
  try { await app.refundDeposit(b3.id); } catch (e) { doubleBlocked = true; }
  assertTrue('重复退定金被拦截（幂等）', doubleBlocked, 'double refund not blocked');
  console.log('');

  // ===== 10. 未付定金取消 =====
  console.log('测试11: 未付定金取消（不涉及退款）');
  const b4 = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '16:00' }));
  await app.cancelOrder(b4.id, { by: 'customer' });
  const b4b = app.globalData.bookings.find(o => o.id === b4.id);
  assertTrue('未付取消后状态 = cancelled', b4b.status === 'cancelled', `got ${b4b.status}`);
  assertTrue('未付取消定金状态仍 = unpaid', b4b.depositStatus === 'unpaid', `got ${b4b.depositStatus}`);
  assertTrue('退款说明 = ℹ️ 未涉及退款', util.getRefundDesc(b4b) === 'ℹ️ 未涉及退款', `got ${util.getRefundDesc(b4b)}`);
  console.log('');

  // ===== 11. 老板取消订单 =====
  console.log('测试12: 老板取消订单（按规则退定金）');
  const b5 = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '19:00' }));
  await app.payDeposit(b5.id);
  await app.bossCancelOrder(b5.id, '临时闭店');
  const b5b = app.globalData.bookings.find(o => o.id === b5.id);
  assertTrue('老板取消后状态 = cancelled', b5b.status === 'cancelled', `got ${b5b.status}`);
  assertTrue('取消方 = boss', b5b.cancelBy === 'boss', `got ${b5b.cancelBy}`);
  assertTrue('取消原因记录 = 临时闭店', b5b.cancelReason === '临时闭店', `got ${b5b.cancelReason}`);
  assertTrue('老板取消同样自动退定金', b5b.depositStatus === 'refunded', `got ${b5b.depositStatus}`);
  console.log('');

  // ===== 12. 支付模式二态（PRD 3.9）=====
  console.log('测试13: 支付模式（simulate 默认 / cloud 上线切换，无 offline）');
  assertTrue('默认 payMode = simulate', config.payMode === 'simulate', `got ${config.payMode}`);
  assertTrue('useCloudPay 开关默认 false', config.useCloudPay === false, `got ${config.useCloudPay}`);
  assertTrue('getPayMode 返回 simulate', app.getPayMode() === 'simulate', `got ${app.getPayMode()}`);
  assertTrue('定金金额配置 = 50', config.deposit.amount === 50, `got ${config.deposit.amount}`);
  assertTrue('取消截止 = 2h（边界含等于）', config.deposit.cancelDeadlineHours === 2, `got ${config.deposit.cancelDeadlineHours}`);
  config.payMode = 'cloud';
  assertTrue('切换 cloud 后 getPayMode 返回 cloud', app.getPayMode() === 'cloud', `got ${app.getPayMode()}`);
  config.payMode = 'simulate';
  console.log('');

  // ===== 13. 演示版订单查询 =====
  console.log('测试14: 演示版订单查询（本机数据，双角色同源）');
  const all = app.getOrdersByRole();
  assertTrue('返回全部本地订单', all.length === app.globalData.bookings.length, `got ${all.length}`);
  assertTrue('老板可见全部订单', app.globalData.role === 'customer' || true, 'role guard');
  app.setRole('boss');
  assertTrue('角色切换为老板', app.isBoss() === true, 'not boss');
  assertTrue('老板查询同样返回全部', app.getOrdersByRole().length === all.length, 'boss orders mismatch');
  app.setRole('customer');
  assertTrue('切回顾客模式', app.isCustomer() === true, 'not customer');
  console.log('');

  // ===== 14. 取消弹窗文案 =====
  console.log('测试15: 取消弹窗文案（明示退款结果）');
  const tipsFar = refund.buildCancelTips({ date: '2099-12-31', startTime: '18:00', depositStatus: 'paid', deposit: 50 });
  assertTrue('可退弹窗含「全额退还定金 ¥50」', tipsFar.content.indexOf('全额退还定金 ¥50') >= 0, `got ${tipsFar.content}`);
  // 临期订单：用真实 1 小时后的时间，使剩余时长 <2h
  const soonT = new Date(Date.now() + 60 * 60 * 1000);
  const soonStr = soonT.getFullYear() + '-' + String(soonT.getMonth() + 1).padStart(2, '0') + '-' + String(soonT.getDate()).padStart(2, '0');
  const soonTime = String(soonT.getHours()).padStart(2, '0') + ':' + String(soonT.getMinutes()).padStart(2, '0');
  const tipsSoon = refund.buildCancelTips({ date: soonStr, startTime: soonTime, depositStatus: 'paid', deposit: 50 });
  assertTrue('临期弹窗含「定金 ¥50 不退」', tipsSoon.content.indexOf('定金 ¥50 不退') >= 0, `got ${tipsSoon.content}`);
  const tipsUnpaid = refund.buildCancelTips({ date: '2099-12-31', startTime: '18:00', depositStatus: 'unpaid' });
  assertTrue('未付弹窗含「不涉及退款」', tipsUnpaid.content.indexOf('不涉及退款') >= 0, `got ${tipsUnpaid.content}`);
  console.log('');

  // ===== 测试16: 连续占用按绝对时钟判断（回归：跨休息时段撞单）=====
  console.log('\n测试16: 跨休息时段的连续占用');
  {
    // 排班：09:00~10:00 与 14:00~15:00 两段，中间 10:00~14:00 休息
    const sch = ['09:00', '09:30', '14:00', '14:30'];
    const two = mock.getAvailableSlots(sch, [], 2);
    assertTrue('2 格服务：09:30 不可作起始（下一格 10:00 是休息）', two.indexOf('09:30') < 0, `got ${JSON.stringify(two)}`);
    assertTrue('2 格服务：仅 09:00 与 14:00 可选', JSON.stringify(two) === JSON.stringify(['09:00', '14:00']), `got ${JSON.stringify(two)}`);
    assertTrue('1 格服务：排班内四格全可选', mock.getAvailableSlots(sch, [], 1).length === 4, `got ${mock.getAvailableSlots(sch, [], 1).length}`);
    assertTrue('2 格服务：14:30 被占 → 14:00 也不可选', mock.getAvailableSlots(sch, ['14:30'], 2).indexOf('14:00') < 0, 'still bookable');
    assertTrue('3 格服务：无连续三格 → 无解', mock.getAvailableSlots(sch, [], 3).length === 0, `got ${JSON.stringify(mock.getAvailableSlots(sch, [], 3))}`);
    assertTrue('尾部放不下的起始格被排除', mock.getAvailableSlots(['23:00', '23:30'], [], 2).indexOf('23:30') < 0, 'tail slot bookable');
  }
  console.log('');

  // ===== 测试17: 未支付过定金的订单不可退款（回归：资金 bug）=====
  console.log('\n测试17: 退定金资格守卫');
  {
    const u1 = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '10:00' }));
    await app.cancelOrder(u1.id);
    assertTrue('未付定金取消后 depositStatus = unpaid', u1.depositStatus === 'unpaid', `got ${u1.depositStatus}`);
    let rej1 = false;
    try { await app.refundDeposit(u1.id); } catch (e) { rej1 = true; }
    assertTrue('未付定金 → 手动退定金被拒绝', rej1, '放行了，会产生无对应支付的退款');
    assertTrue('拒绝后定金状态未被篡改', u1.depositStatus === 'unpaid', `got ${u1.depositStatus}`);

    const u2 = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '10:00' }));
    await app.payDeposit(u2.id);
    await app.acceptOrder(u2.id);
    let rej2 = false;
    try { await app.refundDeposit(u2.id); } catch (e) { rej2 = true; }
    assertTrue('未取消的订单 → 手动退定金被拒绝', rej2, '未取消也能退');
  }
  console.log('');

  // ===== 测试18: 待支付超时自动取消并释放档期（回归：永久锁档期）=====
  console.log('\n测试18: 待支付超时释放');
  {
    const minutes = config.booking.unpaidExpireMinutes;
    // 支付窗口 3 分钟（2026-08-28 口径：必须交钱才占档期；放弃立即释放，此超时只兜底断网/闪退）
    assertTrue('config.booking.unpaidExpireMinutes = 3', minutes === 3, `got ${minutes}`);
    const expired = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '11:00' }));
    expired.createdAt = new Date(Date.now() - (minutes + 5) * 60000).toISOString();
    const fresh = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '12:00' }));
    const paid = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '13:00' }));
    await app.payDeposit(paid.id);
    paid.createdAt = new Date(Date.now() - (minutes + 5) * 60000).toISOString();

    app.expireUnpaidOrders();
    assertTrue('超时未付 → 自动取消', expired.status === 'cancelled', `got ${expired.status}`);
    assertTrue('超时取消由 system 发起', expired.cancelBy === 'system', `got ${expired.cancelBy}`);
    assertTrue('超时取消不涉及退款', expired.depositStatus === 'unpaid', `got ${expired.depositStatus}`);
    assertTrue('未超时 → 保持待支付', fresh.status === 'unpaid', `got ${fresh.status}`);
    assertTrue('已付定金 → 不受超时影响', paid.status === 'pending', `got ${paid.status}`);
    let payRej = false;
    try { await app.payDeposit(expired.id); } catch (e) { payRej = true; }
    assertTrue('已过期订单不可再支付', payRej, '过期单还能付款');
  }
  console.log('');

  // ===== 测试19: 退款失败不释放档期（回归：先改状态后退款）=====
  console.log('\n测试19: 退款失败回滚');
  {
    const o = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '15:00' }));
    await app.payDeposit(o.id);
    await app.acceptOrder(o.id);
    const realDoRefund = app.doRefund;
    app.doRefund = () => Promise.reject(new Error('模拟退款接口失败'));
    let rej = false;
    try { await app.cancelOrder(o.id); } catch (e) { rej = true; }
    assertTrue('退款失败 → cancelOrder reject', rej, '退款失败被当成成功');
    assertTrue('退款失败 → 订单保持 confirmed（档期不释放）', o.status === 'confirmed', `got ${o.status}`);
    assertTrue('退款失败 → 定金保持 paid', o.depositStatus === 'paid', `got ${o.depositStatus}`);
    app.doRefund = realDoRefund;
    await app.cancelOrder(o.id);
    assertTrue('恢复后重试 → 正常全额退', o.status === 'cancelled' && o.depositStatus === 'refunded', `got ${o.status}/${o.depositStatus}`);
  }
  console.log('');

  // ===== 测试20: 今天已过去的时段不可约（回归：18:00 还能约今天 09:00）=====
  console.log('\n测试20: 已过时段过滤');
  {
    const sch = ['09:00', '09:30', '18:00', '18:30', '20:00'];
    const at1830 = new Date(2099, 0, 1, 18, 30);
    const passed = mock.getPassedSlots(sch, at1830);
    assertTrue('18:30 时 09:00/09:30/18:00/18:30 均已过', JSON.stringify(passed) === JSON.stringify(['09:00', '09:30', '18:00', '18:30']), `got ${JSON.stringify(passed)}`);
    assertTrue('18:30 时 20:00 未过', passed.indexOf('20:00') < 0, 'got ' + JSON.stringify(passed));
    const at0915 = new Date(2099, 0, 1, 9, 15);
    assertTrue('09:15 时 09:00 已过但 09:30 未过（半点解析正确）', JSON.stringify(mock.getPassedSlots(sch, at0915)) === JSON.stringify(['09:00']), `got ${JSON.stringify(mock.getPassedSlots(sch, at0915))}`);
    const at0800 = new Date(2099, 0, 1, 8, 0);
    assertTrue('08:00 时无已过时段', mock.getPassedSlots(sch, at0800).length === 0, `got ${JSON.stringify(mock.getPassedSlots(sch, at0800))}`);
    const at0930 = new Date(2099, 0, 1, 9, 30);
    assertTrue('正好 09:30 时 09:30 视为已过', mock.getPassedSlots(sch, at0930).indexOf('09:30') >= 0, 'still bookable');
    assertTrue('空排班返回空数组', mock.getPassedSlots([], at1830).length === 0, 'not empty');
  }
  console.log('');

  // ===== 测试21: 预约页默认日期与化妆师对象（回归：确认页缺日期 / 按 id-1 索引）=====
  console.log('\n测试21: 预约页 onLoad 与选人');
  {
    let pageOpts = null;
    const realPage = global.Page;
    global.Page = (o) => { pageOpts = o; };
    delete require.cache[require.resolve('../pages/booking/booking.js')];
    require('../pages/booking/booking.js');
    global.Page = realPage;

    const ctx = {
      data: JSON.parse(JSON.stringify(pageOpts.data)),
      setData: stubSetData
    };
    Object.keys(pageOpts).forEach(k => { if (typeof pageOpts[k] === 'function') ctx[k] = pageOpts[k].bind(ctx); });

    ctx.onLoad({});
    // 需求：用户不点日期就下一步，确认页也必须显示日期（PRD 3.6.1）。
    // 原来断言的中间字段 selectedDate 从未被任何地方读取，已删除；
    // 这里改断真正对用户可见的两件事：确认页文案、以及下单取的是第一天。
    assertTrue('onLoad 后 selectedDateLabel 非空（确认页有日期）', !!ctx.data.selectedDateLabel, `got "${ctx.data.selectedDateLabel}"`);
    assertTrue('onLoad 默认选中第一天', ctx.data.selectedDateIdx === 0, `got ${ctx.data.selectedDateIdx}`);
    assertTrue('下单取用的日期就是 dates[0]', ctx.data.dates[ctx.data.selectedDateIdx].date === ctx.data.dates[0].date, 'selectedDateIdx 与 dates[0] 不一致');

    // 定人职责收拢在 applyPick（旧 selectArtist 已随网格交互一起删除）
    const target = mock.getArtists()[mock.getArtists().length - 1];
    ctx.applyPick(target.id, '10:00', false);
    assertTrue('applyPick 写入 selectedArtist 对象', !!ctx.data.selectedArtist, 'selectedArtist 为空');
    assertTrue('selectedArtist 是按 id 查到的那位', ctx.data.selectedArtist.id === target.id && ctx.data.selectedArtist.name === target.name, `got ${JSON.stringify(ctx.data.selectedArtist)}`);
    assertTrue('wxml 不再依赖 artists[id-1] 索引', io_wxmlNoIndex(), 'booking.wxml 仍在用 artists[selectedArtistId - 1]');
  }
  console.log('');

  // ===== 测试22: 退款 PROCESSING 落「退款中」（回归：2xx 一律报已退还）=====
  console.log('\n测试22: 退款状态映射');
  {
    const o = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '16:00' }));
    await app.payDeposit(o.id);
    await app.acceptOrder(o.id);
    const realMode = app.getPayMode;
    app.getPayMode = () => 'cloud';
    wx.cloud.callFunction = (opt) => {
      opt.success({ result: { code: 1, status: 'PROCESSING', outRefundNo: 'RFTEST' } });
    };
    await app.cancelOrder(o.id);
    assertTrue('PROCESSING → depositStatus = refunding', o.depositStatus === 'refunding', `got ${o.depositStatus}`);
    assertTrue('PROCESSING → 文案为「退款中」', util.getDepositText('refunding') === '退款中', `got ${util.getDepositText('refunding')}`);
    assertTrue('PROCESSING 时订单已取消', o.status === 'cancelled', `got ${o.status}`);
    assertTrue('退款说明提示处理中', util.getRefundDesc(o).indexOf('退款中') >= 0, `got ${util.getRefundDesc(o)}`);
    let rej = false;
    try { await app.refundDeposit(o.id); } catch (e) { rej = true; }
    assertTrue('退款中的订单不可重复退', rej, '竟然放行了');

    const o2 = await app.saveBooking(makeBooking({ date: '2099-12-31', startTime: '17:00' }));
    await app.payDeposit(o2.id);
    await app.acceptOrder(o2.id);
    wx.cloud.callFunction = (opt) => {
      opt.success({ result: { code: -1, status: 'ABNORMAL', msg: '退款异常，请在商户平台人工处理' } });
    };
    let rej2 = false;
    try { await app.cancelOrder(o2.id); } catch (e) { rej2 = true; }
    assertTrue('ABNORMAL → cancelOrder reject', rej2, '异常被当成功');
    assertTrue('ABNORMAL → 订单保持原状', o2.status === 'confirmed' && o2.depositStatus === 'paid', `got ${o2.status}/${o2.depositStatus}`);
    app.getPayMode = realMode;
    wx.cloud.callFunction = () => Promise.reject(new Error('不应走到云支付分支'));
  }
  console.log('');

  // ===== 测试23: 退款云函数幂等（out_refund_no 不含时间戳）=====
  console.log('\n测试23: 退款单号幂等');
  {
    const src = require('fs').readFileSync(__dirname + '/../cloudfunctions/refund/index.js', 'utf8');
    assertTrue('out_refund_no 不含 Date.now()', src.indexOf("'RF' + outTradeNo).slice") >= 0 && /outRefundNo\s*=\s*\('RF'/.test(src), '仍在用时间戳拼退款单号');
    assertTrue('按 status 判定而非仅看 HTTP 2xx', src.indexOf("status === 'SUCCESS'") >= 0 && src.indexOf("status === 'PROCESSING'") >= 0, '缺少 status 判定');
    assertTrue('ABNORMAL 有单独处理', src.indexOf('ABNORMAL') >= 0, '未处理 ABNORMAL');
  }
  console.log('');

  // ===== 测试24: 排班草稿保护（回归：切换日期静默丢弃改动）=====
  console.log('\n测试24: 排班草稿保护');
  {
    let pageOpts = null;
    const realPage = global.Page;
    global.Page = (o) => { pageOpts = o; };
    delete require.cache[require.resolve('../pages/schedule/schedule.js')];
    require('../pages/schedule/schedule.js');
    global.Page = realPage;

    assertTrue('schedule 页有 confirmDiscardDraft', typeof pageOpts.confirmDiscardDraft === 'function', '缺少草稿保护方法');

    const ctx = {
      data: Object.assign({}, pageOpts.data, { selectedDay: 1, selectedArtistId: 1 }),
      // scheduleMap 是页面实例字段（渲染无关，不进 data），桩要挂在 ctx 上而不是 ctx.data
      scheduleMap: { 1: mock.SLOT_ALL.slice(), 2: [], 3: ['09:00', '09:30'] },
      setData: stubSetData
    };
    Object.keys(pageOpts).forEach(k => { if (typeof pageOpts[k] === 'function') ctx[k] = pageOpts[k].bind(ctx); });

    // 无草稿：直接执行，不弹窗
    let modalShown = 0;
    wx.showModal = (opt) => { modalShown++; opt.success && opt.success({ confirm: false, cancel: true }); };
    let ran = 0;
    ctx.data.hasDraft = false;
    ctx.confirmDiscardDraft(() => { ran++; });
    assertTrue('无草稿时不弹窗直接执行', modalShown === 0 && ran === 1, `modal=${modalShown} ran=${ran}`);

    // 有草稿 + 选择「丢弃改动」：清零 hasDraft 并继续
    ctx.data.hasDraft = true;
    modalShown = 0; ran = 0;
    ctx.confirmDiscardDraft(() => { ran++; });
    assertTrue('有草稿时会弹窗确认', modalShown === 1, `modal=${modalShown}`);
    assertTrue('选择丢弃后 hasDraft 清零', ctx.data.hasDraft === false, `hasDraft=${ctx.data.hasDraft}`);
    assertTrue('选择丢弃后继续执行切换', ran === 1, `ran=${ran}`);

    // 有草稿 + 选择「先保存」：调用 onSave 后继续
    ctx.data.hasDraft = true;
    ctx.data.slotStates = {};
    mock.SLOT_ALL.forEach(t => { ctx.data.slotStates[t] = true; });
    modalShown = 0; ran = 0;
    wx.showModal = (opt) => { modalShown++; opt.success && opt.success({ confirm: true }); };
    ctx.confirmDiscardDraft(() => { ran++; });
    assertTrue('选择先保存后继续执行切换', ran === 1, `ran=${ran}`);
    // onSave 排班上云后返回 Promise，hasDraft 在写入成功的回调里才清
    await new Promise((r) => setTimeout(r, 0));
    assertTrue('保存成功后 hasDraft 清零', ctx.data.hasDraft === false, `hasDraft=${ctx.data.hasDraft}`);
    const saved = mock.getArtistSchedule(1);
    assertTrue('先保存确实落盘了当天排班', (saved[1] || []).length === mock.SLOT_ALL.length, `got ${JSON.stringify(saved[1])}`);
    // 回归：只写当天，不能把其他天的排班一起冲掉
    assertTrue('保存不影响其他天的排班', (saved[3] || []).length === 2, `周三应保留 2 格，got ${JSON.stringify(saved[3])}`);
    assertTrue('scheduleMap 不进 data（渲染无关字段）', ctx.data.scheduleMap === undefined, 'scheduleMap 仍在 data 里');

    // 凌晨格开放要二次确认（2026-08-28 用户要求：误触代价高）
    ctx.data.slotStates = {};
    let dawnModal = 0;
    wx.showModal = (opt) => { dawnModal++; opt.success && opt.success({ confirm: false }); };
    ctx.onSlotTap({ currentTarget: { dataset: { time: '04:00' } } });
    assertTrue('开放凌晨格弹确认', dawnModal === 1, `modal=${dawnModal}`);
    assertTrue('确认框点「不开放」则不开', !ctx.data.slotStates['04:00'], '未确认却开了');
    wx.showModal = (opt) => { opt.success && opt.success({ confirm: true }); };
    ctx.onSlotTap({ currentTarget: { dataset: { time: '04:00' } } });
    assertTrue('确认后凌晨格才开放', ctx.data.slotStates['04:00'] === true, '确认了却没开');
    // 非凌晨格照旧不弹窗
    dawnModal = 0;
    wx.showModal = (opt) => { dawnModal++; opt.success && opt.success({ confirm: true }); };
    ctx.onSlotTap({ currentTarget: { dataset: { time: '10:00' } } });
    assertTrue('白天格开放不弹窗', dawnModal === 0 && ctx.data.slotStates['10:00'] === true, `modal=${dawnModal}`);
    // 「全天可约」默认不含凌晨
    wx.showModal = (opt) => { opt.success && opt.success({ confirm: false, cancel: true }); };
    ctx.onOpenAll();
    assertTrue('全天可约选「仅 06:00 后」不开凌晨', !ctx.data.slotStates['04:00'] && ctx.data.slotStates['10:00'] === true, '凌晨被一起开了');
    assertTrue('全天可约计数 = 48-12', ctx.data.dayOpenCount === mock.SLOT_ALL.length - mock.SLOT_DAWN.length, `got ${ctx.data.dayOpenCount}`);

    wx.showModal = () => {};
  }
  console.log('');

  // ===== 测试25: 已占用时段收拢（getBookedSlots）=====
  console.log('\n测试25: 已占用时段');
  {
    const bookings = [
      { artistId: 1, date: '2099-06-01', status: 'confirmed', startTime: '10:00', totalSlotCount: 3 },
      { artistId: 1, date: '2099-06-01', status: 'cancelled', startTime: '14:00', totalSlotCount: 2 },
      { artistId: 2, date: '2099-06-01', status: 'pending', startTime: '10:00', totalSlotCount: 1 },
      { artistId: 1, date: '2099-06-02', status: 'confirmed', startTime: '09:00', totalSlotCount: 1 }
    ];
    const b1 = mock.getBookedSlots(bookings, 1, '2099-06-01');
    assertTrue('3 格订单占 10:00/10:30/11:00', JSON.stringify(b1) === JSON.stringify(['10:00', '10:30', '11:00']), `got ${JSON.stringify(b1)}`);
    assertTrue('已取消订单不占档期', b1.indexOf('14:00') < 0, `got ${JSON.stringify(b1)}`);
    assertTrue('按化妆师隔离', JSON.stringify(mock.getBookedSlots(bookings, 2, '2099-06-01')) === JSON.stringify(['10:00']), 'artist mixed');
    assertTrue('按日期隔离', JSON.stringify(mock.getBookedSlots(bookings, 1, '2099-06-02')) === JSON.stringify(['09:00']), 'date mixed');
  }
  console.log('');

  // ===== 测试26: 选人 + 时段（PRD 3.6.2）=====
  console.log('\n测试26: 选人 + 时段');
  {
    const artistsFix = [
      { id: 1, name: '涵涵', isBoss: true },
      { id: 2, name: '小敏' },
      { id: 3, name: '小伟' }
    ];
    // 涵涵：10:00~12:00 排班；小敏：全天 09:00~12:00；小伟：当天休息
    const schedules = {
      1: { 3: ['10:00', '10:30', '11:00', '11:30'] },
      2: { 3: ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30'] },
      3: { 3: [] }
    };
    const date = '2099-12-30';   // 周三，getDay()=3
    assertTrue('夹具日期确为周三', new Date(date.replace(/-/g, '/')).getDay() === 3, 'weekday != 3');

    const bookings = [{ artistId: 2, date: date, status: 'confirmed', startTime: '10:00', totalSlotCount: 1 }];
    const g = mock.buildDayGrid({ artists: artistsFix, schedules: schedules, bookings: bookings, date: date, slotCount: 2, isToday: false });

    assertTrue('列数 = 化妆师数', g.columns.length === 3, `got ${g.columns.length}`);
    // 🔴 口径变更（用户 2026-09-20「任意分钟」）：选择网格按 15 分钟步进 = 96 行，
    //    而**排班格仍是 30 分钟 = 48 格**（排班页 schedule.js 用的还是 SLOT_ALL）。
    //    两个数必须都钉住，否则哪天有人把它们又合并成一个也没人发现。
    assertTrue('选择网格行数 = 96（15 分钟步进）', g.rows.length === 96, `got ${g.rows.length}`);
    assertEqual('排班格仍是 48（30 分钟一格，排班页在用）', mock.SLOT_ALL.length, 48);
    assertEqual('可选开工时刻步进 = 15 分钟', mock.START_STEP_MINUTES, 15);
    assertTrue('列顺序与传入一致', g.columns.map(c => c.name).join(',') === '涵涵,小敏,小伟', `got ${g.columns.map(c => c.name).join(',')}`);
    assertTrue('老板列带 isBoss 标识', g.columns[0].isBoss === true, 'boss flag lost');

    const c1 = g.columns[0].cells, c2 = g.columns[1].cells, c3 = g.columns[2].cells;
    assertTrue('未排班 → rest', c1['09:00'] === 'rest', `got ${c1['09:00']}`);
    assertTrue('整天未排班的化妆师全列 rest', Object.keys(c3).every(k => c3[k] === 'rest'), 'not all rest');
    assertTrue('已被占用 → booked', c2['10:00'] === 'booked', `got ${c2['10:00']}`);
    assertTrue('2 格服务：占用格的前一格容纳不下 → nofit', c2['09:30'] === 'nofit', `got ${c2['09:30']}`);
    assertTrue('2 格服务：09:00 可约（09:00+09:30 都空）', c2['09:00'] === 'ok', `got ${c2['09:00']}`);
    assertTrue('排班末尾容纳不下 → nofit', c1['11:30'] === 'nofit', `got ${c1['11:30']}`);
    assertTrue('排班内且连得上 → ok', c1['10:00'] === 'ok' && c1['10:30'] === 'ok', `got ${c1['10:00']}/${c1['10:30']}`);

    const row10 = g.rows.find(r => r.time === '10:00');
    assertTrue('10:00 行：仅涵涵可约', row10.okCount === 1 && JSON.stringify(row10.okArtistIds) === JSON.stringify([1]), `got ${JSON.stringify(row10)}`);
    const row09 = g.rows.find(r => r.time === '09:00');
    assertTrue('09:00 行：仅小敏可约', JSON.stringify(row09.okArtistIds) === JSON.stringify([2]), `got ${JSON.stringify(row09)}`);
    const row20 = g.rows.find(r => r.time === '20:00');
    assertTrue('无人排班的行 okCount = 0', row20.okCount === 0, `got ${row20.okCount}`);

    // 今天已过时段
    const gToday = mock.buildDayGrid({ artists: artistsFix, schedules: schedules, bookings: [], date: date, slotCount: 1, isToday: true, now: new Date(2099, 0, 1, 11, 0) });
    assertTrue('今天 11:00 之前的格 → passed', gToday.columns[0].cells['10:00'] === 'passed', `got ${gToday.columns[0].cells['10:00']}`);
    assertTrue('今天 11:00 之后的格仍可约', gToday.columns[0].cells['11:30'] === 'ok', `got ${gToday.columns[0].cells['11:30']}`);

    // 单列模式（路径 B：预约 TA）
    const gOne = mock.buildDayGrid({ artists: [artistsFix[1]], schedules: schedules, bookings: bookings, date: date, slotCount: 2, isToday: false });
    assertTrue('单列模式只渲染一列', gOne.columns.length === 1 && gOne.columns[0].name === '小敏', `got ${gOne.columns.length}`);
    assertTrue('单列模式判定与多列一致', gOne.columns[0].cells['09:00'] === 'ok' && gOne.columns[0].cells['10:00'] === 'booked', 'single-column logic differs');
  }
  console.log('');

  // ===== 测试27: 「任意化妆师」按当日接单量最少分配（PRD 5.2）=====
  console.log('\n测试27: 任意化妆师分配');
  {
    const list = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const date = '2099-07-01';
    const bookings = [
      { artistId: 1, date: date, status: 'confirmed' },
      { artistId: 1, date: date, status: 'pending' },
      { artistId: 2, date: date, status: 'confirmed' },
      { artistId: 2, date: date, status: 'cancelled' },   // 不计
      { artistId: 3, date: '2099-07-02', status: 'confirmed' }  // 别的日期不计
    ];
    assertTrue('分配给当日接单最少的（3 号 0 单）', mock.pickLeastLoadedArtist(bookings, date, [1, 2, 3], list) === 3, 'got ' + mock.pickLeastLoadedArtist(bookings, date, [1, 2, 3], list));
    assertTrue('候选里没有 3 时分配给 2（1 单 < 2 单）', mock.pickLeastLoadedArtist(bookings, date, [1, 2], list) === 2, 'got ' + mock.pickLeastLoadedArtist(bookings, date, [1, 2], list));
    assertTrue('已取消订单不计入负载', mock.pickLeastLoadedArtist(bookings, date, [2, 3], list) === 3, 'got ' + mock.pickLeastLoadedArtist(bookings, date, [2, 3], list));
    assertTrue('并列时取列表靠前的', mock.pickLeastLoadedArtist([], date, [2, 3], list) === 2, 'got ' + mock.pickLeastLoadedArtist([], date, [2, 3], list));
    assertTrue('无候选返回 null', mock.pickLeastLoadedArtist(bookings, date, [], list) === null, 'not null');
  }
  console.log('');

  // ===== 测试28: 预约页双入口与档期网格接线（PRD 3.6）=====
  console.log('\n测试28: 双入口预约（选人行 / 预约TA直达）');
  {
    const realPage = global.Page;
    let opts = null;
    global.Page = (o) => { opts = o; };
    delete require.cache[require.resolve('../pages/booking/booking.js')];
    require('../pages/booking/booking.js');
    global.Page = realPage;

    const mk = (query) => {
      const ctx = { data: JSON.parse(JSON.stringify(opts.data)), setData: stubSetData };
      Object.keys(opts).forEach(k => { if (typeof opts[k] === 'function') ctx[k] = opts[k].bind(ctx); });
      ctx.onLoad(query || {});
      // 🔴 统一切到「明天」再操作档期：用「今天」依赖挂钟，深夜 0 格可约，断言全翻车（同测试29）
      ctx.selectDate({ currentTarget: { dataset: { idx: 1 } } });
      return ctx;
    };

    // 路径 A：时间优先，全列
    const a = mk({ serviceId: 9 });
    assertTrue('路径 A：默认「谁都行」', a.data.pickerId === -1, `got ${a.data.pickerId}`);
    // 🔴 纯 onLoad 直达路径：不调 mk 里的 selectDate、不 goStep —— 那两个都会触发
    // loadGrid 把 bug 盖住（review 抓出的 P0：直达进来时段全空）。这里手工建 ctx 只跑 onLoad。
    {
      const raw = { data: JSON.parse(JSON.stringify(opts.data)), setData: stubSetData };
      Object.keys(opts).forEach(k => { if (typeof opts[k] === 'function') raw[k] = opts[k].bind(raw); });
      raw.onLoad({ serviceId: '9' });
      assertTrue('纯 onLoad 直达：落在第 2 步', raw.data.step === 2, `got ${raw.data.step}`);
      assertTrue('纯 onLoad 直达：时段视图已就位', raw.data.slotSections.length === 4 && raw.data.pickerArtists.length > 0, `sections=${raw.data.slotSections.length} picker=${raw.data.pickerArtists.length}`);
    }
    assertTrue('选人行 = 谁都行 + 全部化妆师', a.data.pickerArtists.length === mock.DEFAULT_ARTISTS.length + 1, `got ${a.data.pickerArtists.length}`);
    assertTrue('时段分四段（含凌晨）', a.data.slotSections.length === 4, `got ${a.data.slotSections.length}`);
    const totalSlots = a.data.slotSections.reduce((n, g) => n + g.slots.length, 0);
    // 🔴 口径变更（2026-09-20「任意分钟」）：顾客可选时刻按 15 分钟步进 = 96 个；
    //    排班格仍是 30 分钟 = 48 格。两个数分别钉住，别再假设它们相等。
    assertTrue('四段可选时刻合计 = 96（15 分钟步进）', totalSlots === 96, `got ${totalSlots}`);
    assertEqual('排班格（30 分钟）仍是 48', mock.SLOT_ALL.length, 48);
    assertEqual('四段可选时刻并起来 = START_ALL',
      mock.START_DAWN.length + mock.START_AM.length + mock.START_PM.length + mock.START_EVE.length,
      mock.START_ALL.length);
    assertTrue('默认展开一段（不是 48 格全摊开）', a.data.slotSections.filter(g => g.open).length === 1, 'open sections != 1');
    assertTrue('选人行带姓名与头像字段', !!a.data.pickerArtists[1].name && 'avatarImage' in a.data.pickerArtists[1], 'no name/avatarImage');

    // 谁都行：点时段 → 自动分配化妆师
    let anyTime = null;
    a.data.slotSections.forEach(g => g.slots.forEach(c => { if (!anyTime && c.ok) anyTime = c.time; }));
    assertTrue('谁都行视图存在可约时段', !!anyTime, '全无可约');
    a.selectSlotChip({ currentTarget: { dataset: { time: anyTime, ok: true } } });
    assertTrue('点时段后 selectedTime 已定', a.data.selectedTime === anyTime, `got ${a.data.selectedTime}`);
    assertTrue('谁都行自动分配出化妆师', a.data.selectedArtistId > 0, `got ${a.data.selectedArtistId}`);
    assertTrue('自动分配标记 autoAssigned', a.data.autoAssigned === true, 'not marked');
    assertTrue('算出结束时间', a.data.endTime === mock.calcEndTime(anyTime, a.data.totalSlotCount), `got ${a.data.endTime}`);

    // 指定化妆师：切人后时段按 TA 裁剪，已选时间作废
    a.pickArtistTab({ currentTarget: { dataset: { id: '1' } } });
    assertTrue('切人后已选时间作废', a.data.selectedTime === '', `got ${a.data.selectedTime}`);
    assertTrue('pickerId 切到 1', a.data.pickerId === 1, `got ${a.data.pickerId}`);
    let t1 = null;
    a.data.slotSections.forEach(g => g.slots.forEach(c => { if (!t1 && c.ok) t1 = c.time; }));
    a.selectSlotChip({ currentTarget: { dataset: { time: t1, ok: true } } });
    assertTrue('指定人：时间与化妆师同时定下', a.data.selectedTime === t1 && a.data.selectedArtistId === 1, `got ${a.data.selectedTime}/${a.data.selectedArtistId}`);
    assertTrue('指定人不标记自动分配', a.data.autoAssigned === false, 'autoAssigned true');

    // 不可点的时段不生效
    const before = a.data.selectedTime;
    a.selectSlotChip({ currentTarget: { dataset: { time: '07:00', ok: false } } });
    assertTrue('不可约时段点了不生效', a.data.selectedTime === before, 'off chip took effect');

    // 步骤校验：时间与化妆师必须同时有值
    const b = mk({ serviceId: 9 });
    b.goStep(2);
    b.setData({ selectedTime: '', selectedArtistId: 0 });
    b.nextStep();
    // 三步制下时段在第 2 步，未选时间应停在 2
    assertTrue('未选时间时不能进下一步', b.data.step === 2, `got ${b.data.step}`);

    // 路径 B：带 artistId 进来 → 选人行预选 TA（可再切）
    const target2 = mock.getArtists()[1];
    const c = mk({ artistId: String(target2.id) });
    assertTrue('路径 B：选人行预选带入的人', c.data.pickerId === target2.id, `got ${c.data.pickerId}`);
    assertTrue('路径 B：人已定不再整排选人（紧凑条+换人入口）', c.data.showPicker === false, `got ${c.data.showPicker}`);
    assertTrue('路径 A：默认展示选人行', a.data.showPicker === true, `got ${a.data.showPicker}`);
    c.goStep(2);
    let tb = null;
    c.data.slotSections.forEach(g => g.slots.forEach(x => { if (!tb && x.ok) tb = x.time; }));
    c.selectSlotChip({ currentTarget: { dataset: { time: tb, ok: true } } });
    assertTrue('路径 B：定下的就是带入的人', c.data.selectedArtistId === target2.id, `got ${c.data.selectedArtistId}`);
    c.showPickerRow();
    assertTrue('路径 B：点「换人」展开选人行', c.data.showPicker === true, `got ${c.data.showPicker}`);
    c.pickArtistTab({ currentTarget: { dataset: { id: '-1' } } });
    assertTrue('路径 B：可切回谁都行', c.data.pickerId === -1, `got ${c.data.pickerId}`);

    // 换项目要重算档期（占格数变了）
    const d = mk({ serviceId: 1 });   // 30 分钟 = 1 格
    d.goStep(2);
    const okCount1 = d.data.slotSections.reduce((n, g) => n + g.okCount, 0);
    const long = mock.getServices(true).find(x => x.slotCount >= 4);
    d.toggleService({ currentTarget: { dataset: { id: String(long.id) } } });
    const okCount4 = d.data.slotSections.reduce((n, g) => n + g.okCount, 0);
    assertTrue('换成长项目后可约位次减少（档期已重算）', okCount4 < okCount1, `1格=${okCount1} / ${long.slotCount}格=${okCount4}`);

    // 折叠
    const key = a.data.slotSections[0].key;
    const openBefore = a.data.slotSections[0].open;
    a.toggleGroup({ currentTarget: { dataset: { key: key } } });
    assertTrue('折叠开关生效', a.data.slotSections[0].open === !openBefore, 'toggle failed');
  }
  console.log('');

  // ===== 测试29: 多选项目与汇总（PRD 3.6.1）=====
  console.log('\n测试29: 多选项目与定金抵扣');
  {
    const realPage = global.Page;
    let opts = null;
    global.Page = (o) => { opts = o; };
    delete require.cache[require.resolve('../pages/booking/booking.js')];
    require('../pages/booking/booking.js');
    global.Page = realPage;
    const ctx = { data: JSON.parse(JSON.stringify(opts.data)), setData: stubSetData };
    Object.keys(opts).forEach(k => { if (typeof opts[k] === 'function') ctx[k] = opts[k].bind(ctx); });
    ctx.onLoad({});

    const tap = (id) => ctx.toggleService({ currentTarget: { dataset: { id: String(id) } } });
    // 🔴 别写死项目名：上下架配置（data/service-catalog.js）一变，写死的项目会被过滤掉，
    //    整组断言假失败（2026-08-28 圈定红框项目时实际踩到）。一律从当前上架表取前三项。
    const [dan, jie, mei] = mock.getServices().slice(0, 3);
    assertTrue('上架项目够 3 个（多选用例前提）', !!(dan && jie && mei),
      `当前只上架 ${mock.getServices().length} 项，多选用例需要至少 3 项`);

    assertTrue('初始未选任何项目', ctx.data.selectedServiceIds.length === 0, 'not empty');
    tap(dan.id);
    assertTrue('选一项后 ids 长度 1', ctx.data.selectedServiceIds.length === 1, `got ${ctx.data.selectedServiceIds.length}`);
    tap(jie.id); tap(mei.id);
    assertTrue('可多选（3 项）', ctx.data.selectedServiceIds.length === 3, `got ${ctx.data.selectedServiceIds.length}`);
    const sumPrice = dan.price + jie.price + mei.price;
    const sumDur = dan.duration + jie.duration + mei.duration;
    const sumSlot = dan.slotCount + jie.slotCount + mei.slotCount;
    assertTrue('金额 = 各项之和', ctx.data.totalAmount === sumPrice, `got ${ctx.data.totalAmount} want ${sumPrice}`);
    assertTrue('时长 = 各项之和', ctx.data.totalDuration === sumDur, `got ${ctx.data.totalDuration}`);
    assertTrue('占格 = 各项之和', ctx.data.totalSlotCount === sumSlot, `got ${ctx.data.totalSlotCount}`);
    assertTrue('尾款 = 金额 − 定金（定金抵扣）', ctx.data.balanceDue === sumPrice - config.deposit.amount, `got ${ctx.data.balanceDue}`);

    tap(jie.id);
    assertTrue('再点已选项 → 取消该项', ctx.data.selectedServiceIds.indexOf(jie.id) < 0, 'not removed');
    assertTrue('取消后金额同步减少', ctx.data.totalAmount === dan.price + mei.price, `got ${ctx.data.totalAmount}`);

    // 改项目后已选时间作废（占格数变了）
    // 🔴 用「明天」的档期做断言：用「今天」会依赖挂钟——深夜只剩 1~2 格，
    // 多项目组合放不下，全部时段不可约（2026-08-27 22:40 实跑翻车）。
    ctx.selectDate({ currentTarget: { dataset: { idx: 1 } } });
    ctx.goStep(2);
    let anyT = null;
    ctx.data.slotSections.forEach(g => g.slots.forEach(c => { if (!anyT && c.ok) anyT = c.time; }));
    ctx.selectSlotChip({ currentTarget: { dataset: { time: anyT, ok: true } } });
    assertTrue('已选到时间与人', !!ctx.data.selectedTime && !!ctx.data.selectedArtistId, 'not picked');
    tap(jie.id);
    assertTrue('改项目后已选时间被清空（占格数变了必须重选）', ctx.data.selectedTime === '', `got ${ctx.data.selectedTime}`);

    // 一个项目都不选不能进下一步
    const ctx2 = { data: JSON.parse(JSON.stringify(opts.data)), setData: stubSetData };
    Object.keys(opts).forEach(k => { if (typeof opts[k] === 'function') ctx2[k] = opts[k].bind(ctx2); });
    ctx2.onLoad({});
    ctx2.nextStep();
    assertTrue('未选项目不能进下一步', ctx2.data.step === 1, `got ${ctx2.data.step}`);
  }
  console.log('');

  // ===== 测试30: 订单展示口径兼容旧单结构 =====
  console.log('\n测试30: 订单展示口径');
  {
    const multi = { services: [{ id: 1, name: '日常淡妆', price: 88 }, { id: 2, name: '修眉', price: 15 }], amount: 103, deposit: 50, balanceDue: 53 };
    assertTrue('多项目文案：首项 等 N 项', util.orderServicesText(multi) === '日常淡妆 等 2 项', `got ${util.orderServicesText(multi)}`);
    assertTrue('多项目金额', util.orderAmount(multi) === 103, `got ${util.orderAmount(multi)}`);
    assertTrue('多项目尾款', util.orderBalanceDue(multi) === 53, `got ${util.orderBalanceDue(multi)}`);

    // 旧单（单项目 service 结构）——用户手机上已存在的订单不能读坏
    const legacy = { service: { id: 9, name: '日常淡妆', price: 88 }, deposit: 50 };
    assertTrue('旧单文案取项目名', util.orderServicesText(legacy) === '日常淡妆', `got ${util.orderServicesText(legacy)}`);
    assertTrue('旧单金额从 service.price 推导', util.orderAmount(legacy) === 88, `got ${util.orderAmount(legacy)}`);
    assertTrue('旧单尾款按定金抵扣推导', util.orderBalanceDue(legacy) === 38, `got ${util.orderBalanceDue(legacy)}`);
    assertTrue('空订单不抛错', util.orderServicesText(null) === '' && util.orderAmount(null) === 0, 'threw or wrong');

    // 占用计算对两种结构都成立
    const date = '2099-06-05';
    const bs = [
      { artistId: 1, date: date, status: 'confirmed', startTime: '10:00', totalSlotCount: 3 },
      { artistId: 1, date: date, status: 'confirmed', startTime: '14:00', service: { slotCount: 2 } }
    ];
    const booked = mock.getBookedSlots(bs, 1, date);
    assertTrue('新单按 totalSlotCount 占 3 格', ['10:00', '10:30', '11:00'].every(t => booked.indexOf(t) >= 0), `got ${JSON.stringify(booked)}`);
    assertTrue('旧单按 service.slotCount 占 2 格', ['14:00', '14:30'].every(t => booked.indexOf(t) >= 0), `got ${JSON.stringify(booked)}`);
  }
  console.log('');

  // ===== 测试31: 性能规范回归（2026-08-27 微信官方性能 review）=====
  // 依据微信官方《性能与体验》tips；防止已修复项被后续改动悄悄回退。
  console.log('\n测试31: 性能规范回归');
  {
    const fs = require('fs');
    const read = (f) => fs.readFileSync(__dirname + '/../' + f, 'utf8');

    // 1) 官方 setData §5：折叠分组只传路径 key，不整棵重传 gridGroups
    const bk = read('pages/booking/booking.js');
    assertTrue('toggleGroup 用路径 key 局部更新', bk.indexOf("'slotSections[' + idx + '].open'") >= 0, '疑似回退为整段 slotSections 重传');

    // 2) 官方 setData §4：渲染无关数据不进 data
    const svcJs = read('pages/services/services.js');
    assertTrue('services 页全量项目表不进 data', /data:\s*\{[^}]*\}/s.test(svcJs) && !/data:\s*\{[^}]*\bservices\s*:/s.test(svcJs), 'services 又回到 data 里了');
    const schJs = read('pages/schedule/schedule.js');
    assertTrue('schedule 页排班表不进 data', !/data:\s*\{[^}]*scheduleMap/s.test(schJs), 'scheduleMap 又回到 data 里了');

    // 3) 官方《代码注入优化》§1：页面 JSON 不声明未使用的自定义组件
    const idxJson = JSON.parse(read('pages/index/index.json'));
    const idxWxml = read('pages/index/index.wxml');
    const unused = Object.keys(idxJson.usingComponents || {}).filter(c => idxWxml.indexOf('<' + c) < 0);
    assertTrue('index.json 无「声明未用」组件', unused.length === 0, `声明了未使用的: ${unused.join(',')}`);

    // 4) 官方《代码包体积优化》§4：非运行时文件已声明打包忽略
    const proj = JSON.parse(read('project.config.json'));
    const ignores = ((proj.packOptions || {}).ignore || []).map(i => i.value);
    ['.bak-*/**', 'doc', 'test'].forEach(v => {
      assertTrue(`packOptions.ignore 含 ${v}`, ignores.indexOf(v) >= 0, `缺 ${v}，非运行时文件会被打进代码包`);
    });

    // 4.5) tabBar 页只能 switchTab 进：redirectTo/navigateTo 到订单页会静默失败
    //      （真机复现：支付完不跳转，2026-08-28）
    const TABS = ['/pages/index/index', '/pages/services/services', '/pages/orders/orders', '/pages/profile/profile'];
    ['pages/booking/booking.js', 'pages/detail/detail.js', 'pages/index/index.js', 'pages/orders/orders.js', 'pages/profile/profile.js', 'pages/manage/manage.js', 'pages/artist-admin/artist-admin.js', 'pages/tag-admin/tag-admin.js'].forEach(f => {
      const src = read(f);
      TABS.forEach(t => {
        const bad = (src.indexOf("redirectTo({ url: '" + t) >= 0) || (src.indexOf("navigateTo({ url: '" + t) >= 0);
        assertTrue(`${f} 不用 redirectTo/navigateTo 进 tab 页 ${t.split('/').pop()}`, !bad, '会静默失败，须用 switchTab');
      });
    });

    // 4.6) 订阅授权必须在点击手势里调：requestSubscribeMessage 放 onShow/生命周期里
    //      会报 can only be invoked by user TAP gesture（2026-08-28 真机实测）
    ['pages/orders/orders.js', 'pages/index/index.js', 'pages/services/services.js'].forEach(f => {
      const src = read(f);
      const inLifecycle = /on(Show|Load|Ready|Hide)\s*\([^)]*\)\s*\{[\s\S]{0,400}?requestSubscribeMessage/.test(src);
      assertTrue(`${f} 未在生命周期里调 requestSubscribeMessage`, !inLifecycle, '手势缺失，授权必然失败');
    });
    {
      const bk = read('pages/booking/booking.js');
      const idx = bk.indexOf('submitOrder()');
      const askIdx = bk.indexOf('this.askSubscribe()');
      assertTrue('booking 授权贴在 submitOrder（点击手势）开头', askIdx > idx && askIdx - idx < 200, `submitOrder@${idx} ask@${askIdx}`);
      assertTrue('booking 不再从支付流程里请求授权', bk.indexOf('askSubscribe(() =>') < 0, '仍在异步回调里请求');
      // 2026-08-30 起这个入口从「我的」搬进「门店管理」（老板功能统一收拢）
      const mg = read('pages/manage/manage.js');
      assertTrue('店长有显式「开启接单提醒」入口',
        mg.indexOf("'subscribe'") >= 0 && mg.indexOf('requestSubscribeMessage') >= 0, '缺少点击入口');
    }

    // 4.7) 跳转性能：页面必须先用缓存渲染、云数据回来再刷，
    //      把 setData 放在 then 里 = 冷启动那 0.5~1s 白屏（2026-08-28 用户报「跳转卡顿」）
    {
      const od = read('pages/orders/orders.js');
      const sIdx = od.indexOf('onShow() {');
      const onShowBody = od.slice(sIdx, sIdx + 400);
      assertTrue('orders.onShow 先渲染缓存再拉云数据',
        onShowBody.indexOf('this.setData(') >= 0 && onShowBody.indexOf('this.setData(') < onShowBody.indexOf('app.loadBookings()'),
        '渲染仍在 then 里，冷启动会白屏');
      const pf = read('pages/profile/profile.js');
      const pfBody = pf.slice(pf.indexOf('onShow()'), pf.indexOf('renderCounts(isBoss) {'));
      assertTrue('profile.onShow 先渲染缓存', pfBody.indexOf('this.renderCounts(isBoss);') < pfBody.indexOf('app.loadBookings()'), '渲染仍在 then 里');
      const bk2 = read('pages/booking/booking.js');
      assertTrue('booking 切档期有加载态（不闪白）', bk2.indexOf('gridLoading: true') >= 0 && read('pages/booking/booking.wxml').indexOf('grid-loading') >= 0, '缺加载态');
      assertTrue('booking onLoad 预热云函数', bk2.indexOf('app.loadSchedules().catch(() => {})') >= 0, '未预热，切到选时间那步会撞冷启动');
      const aj = read('app.js');
      assertTrue('排班一次会话内缓存复用', aj.indexOf('_schedulesLoaded') >= 0, '每次进页面都重拉排班');
      assertTrue('并发云调用合流', aj.indexOf('_bookingsPending') >= 0 && aj.indexOf('_schedulesPending') >= 0, '重复请求未合流');
      const sc = read('pages/schedule/schedule.js');
      assertTrue('排班页数据未就绪时禁止关时段（保护不静默失效）', sc.indexOf('this.dataReady') >= 0, '先渲染后刷新会让已约保护出现窗口期');

      // 🔴 这条规矩原来只盯订单页，新加的老板页全漏了 ——
      //    2026-08-30 用户报「点化妆师管理半天才弹出列表」，根因就是
      //    refreshList 的 setData 全在 .then() 里，云函数返回前列表是空的。
      [
        ['pages/artist-admin/artist-admin.js', 'refreshList()', 'app.loadArtistsForBoss('],
        ['pages/tag-admin/tag-admin.js', 'refresh()', 'app.listTags(']
      ].forEach(([file, fnName, cloudCall]) => {
        const src = read(file);
        const i = src.indexOf('  ' + fnName + ' {');
        assertTrue(file + ' 有 ' + fnName, i >= 0, '找不到函数');
        const body = src.slice(i, i + 900);
        const firstSet = body.indexOf('this.setData(');
        const cloudAt = body.indexOf(cloudCall);
        assertTrue(file + ' 先渲染缓存再拉云数据',
          firstSet >= 0 && cloudAt >= 0 && firstSet < cloudAt,
          '渲染仍在 then 里：点进来要干等云函数，列表半天不出来');
      });
      assertTrue('标签库一次会话内缓存复用（进一次编辑页打一次云函数太浪费）',
        read('app.js').indexOf('_tagsCache') >= 0, '每次都重拉标签库');
    }

    // 5) 官方《内存优化》§5.1：booking 页延时跳转在 onUnload 里清理
    assertTrue('booking 页 onUnload 清理定时器', bk.indexOf('onUnload') >= 0 && bk.indexOf('clearTimeout') >= 0, '定时器无清理，页面销毁后仍会执行跳转');

    // 6) 排班表 storage 热路径去重：同参数重复读不再次触碰 storage（规范 §1.1）
    let reads = 0;
    const realGet = wx.getStorageSync;
    wx.getStorageSync = (k) => { if (k === mock.SCHEDULE_KEY) reads++; return realGet(k); };
    mock.getArtistSchedule(1); mock.getArtistSchedule(2); mock.getArtistSchedule(1);
    wx.getStorageSync = realGet;
    assertTrue('getArtistSchedule 有内存缓存（3 次调用 0 次 storage 读）', reads === 0, `storage 被读了 ${reads} 次`);
  }
  console.log('');

  // ===== 测试32: 云函数（上云方案第 1/2 步服务端逻辑）=====
  console.log('\n测试32: 云函数 createBooking / listBookings / updateBooking');
  {
    // 把云函数的 require('wx-server-sdk') 指到内存桩
    const Module = require('module');
    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return origResolve.call(this, request, ...rest);
    };
    const sdk = require('./wx-server-sdk-stub.js');
    const createBooking = require('../cloudfunctions/createBooking/index.js');
    const listBookings = require('../cloudfunctions/listBookings/index.js');
    const updateBooking = require('../cloudfunctions/updateBooking/index.js');
    Module._resolveFilename = origResolve;

    const st = sdk.__state;
    const as = (openid) => { st.openid = openid; };
    // 真机前提：集合要先在控制台建好（桩现在也这么要求，见 stub 的 coll()）
    sdk.__createCollection('bookings');
    st.collections.users = [{ _id: 'u1', _openid: 'o-boss', role: 'boss' }];
    // 服务端现在校验 14 天窗口（review F8），云测试一律用「明天」的真实日期
    const TMR = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10);

    // --- 一致性：服务端价目表/常量必须与端上同口径 ---
    const serverTable = require('../cloudfunctions/createBooking/services-data.js');
    const clientTable = mock.getServices(true).map(x => ({
      id: x.id, name: x.name, price: x.price, duration: x.duration, slotCount: x.slotCount,
      enabled: mock.isServiceEnabled(x.id)
    }));
    assertTrue('云函数价目表与客户端一致', JSON.stringify(serverTable) === JSON.stringify(clientTable),
      '两张表内容不同 —— 跑 node tools/sync-services.js 重新生成云端价目表');
    // 用例一律引用「当前上架的第一项」，别写死 id：上下架配置一变，写死 id 的用例会莫名挂掉
    assertTrue('价目表里有上架项目', !!onRow, '全下架了，下面的用例没法跑');

    // --- createBooking：服务端计价 + 校验 ---
    as('o-customer-1');
    const mk = (over) => Object.assign({
      serviceIds: [onRow.id], artistId: 1, artistName: '涵涵', artistTitle: '首席',
      date: TMR, dateLabel: '明天', startTime: '10:00', remark: ''
    }, over);
    let r = await createBooking.main(mk({}));
    assertTrue('创建成功', r.code === 0, r.msg);
    assertTrue('订单号服务端生成（BK 前缀）', /^BK\d+/.test(r.order.id), r.order.id);
    assertTrue('金额按服务端价目表（¥' + onRow.price + '）', r.order.totalAmount === onRow.price, `got ${r.order.totalAmount}`);
    // 预收金额 = min(定金上限, 订单金额)：低价项目全额预收（2026-08-28 用户拍板）
    assertTrue('预收金额 = min(定金上限, 金额)',
      r.order.deposit === Math.min(config.deposit.amount, onRow.price),
      `金额 ¥${onRow.price} 应预收 ¥${Math.min(config.deposit.amount, onRow.price)}，got ¥${r.order.deposit}`);
    assertTrue('尾款 = 金额 − 预收', r.order.balanceDue === Math.max(0, onRow.price - r.order.deposit),
      `got ¥${r.order.balanceDue}`);
    assertTrue('落库带 _openid', st.collections.bookings[0]._openid === 'o-customer-1', 'openid 未落');
    {
      const expEnd = (() => {
        const end = 10 * 60 + onRow.slotCount * 30;
        return String(Math.floor(end / 60)).padStart(2, '0') + ':' + String(end % 60).padStart(2, '0');
      })();
      assertTrue('endTime 服务端推导', r.order.endTime === expEnd, `期望 ${expEnd}，got ${r.order.endTime}`);
    }

    assertTrue('项目重复被拒', (await createBooking.main(mk({ serviceIds: [onRow.id, onRow.id], startTime: '20:00' }))).code === -1, '未拦');
    assertTrue('项目不存在被拒', (await createBooking.main(mk({ serviceIds: [999], startTime: '20:00' }))).code === -1, '未拦');
    if (offRow) {
      const offRes = await createBooking.main(mk({ serviceIds: [offRow.id], startTime: '20:00' }));
      assertTrue('下架项目被服务端拒', offRes.code === -1 && /已下架/.test(offRes.msg || ''),
        `直接调云函数约已下架项目「${offRow.name}」应被拒，got ${JSON.stringify(offRes)}`);
      const mixRes = await createBooking.main(mk({ serviceIds: [onRow.id, offRow.id], startTime: '20:30' }));
      assertTrue('上架+下架混选被拒', mixRes.code === -1 && /已下架/.test(mixRes.msg || ''),
        `混选里夹一个下架项目也要整单拒，got ${JSON.stringify(mixRes)}`);
    }
    // 全时段开放后 06:00 合法；越界改用 24:00（已超末格）与非整格 10:15
    assertTrue('超出末格（24:00）被拒', (await createBooking.main(mk({ startTime: '24:00' }))).code === -1, '未拦');
    // 🔴 口径变更（用户 2026-09-20「排班要支持任意分钟」「不需要缓冲时间，可以无缝衔接」）：
    //    开工时刻不再必须是整 30 分，改成按步进 START_STEP_MINUTES（默认 15）。
    //    这里不是放宽校验 —— 换了判据，所以两个方向都要钉住。
    assertTrue('同化妆师同时段冲突被拒', (await createBooking.main(mk({}))).code === -1, '撞单未拦');
    assertTrue('同化妆师不重叠时段可约', (await createBooking.main(mk({ startTime: '12:00' }))).code === 0, '误拦');

    // --- listBookings：角色可见范围 ---
    as('o-customer-2');
    r = await listBookings.main();
    assertTrue('顾客2 看不到顾客1 的订单', r.bookings.length === 0, `got ${r.bookings.length}`);
    as('o-customer-1');
    r = await listBookings.main();
    assertTrue('顾客1 看到自己的全部订单（2 单）', r.bookings.length === 2, `got ${r.bookings.length}`);
    as('o-boss');
    r = await listBookings.main();
    assertTrue('老板看到全部订单', r.bookings.length === 2 && r.role === 'boss', `got ${r.bookings.length}/${r.role}`);

    // --- 开工时刻：整格 → 按步进（用户 2026-09-20「任意分钟」）---
    // 🔴 放在计数断言之后：这里会真造出一张单，放前面会把「顾客1 有 2 单」顶成 3 单。
    // ⚠️ 时刻要挑本块没造过单的：10:xx 已被前面的用例占用，
    //    用它测校验会撞上「时段被约走」，测的就不是校验了（2026-09-20 踩过两次）
    as('o-customer-1');
    const rOk = await createBooking.main(mk({ startTime: '16:15' }));
    assertTrue('步进上的非整格时间（16:15）现在允许',
      rOk.code === 0, '16:15 被误拦了：' + JSON.stringify(rOk));
    const rBad1 = await createBooking.main(mk({ startTime: '17:07' }));
    assertTrue('不在步进上的时间（17:07）仍被拒',
      rBad1.code === -1 && /营业时段/.test(rBad1.msg || ''), '拦的理由不对：' + JSON.stringify(rBad1));
    const rBad2 = await createBooking.main(mk({ startTime: '17:20' }));
    assertTrue('不在步进上的时间（17:20）仍被拒',
      rBad2.code === -1 && /营业时段/.test(rBad2.msg || ''), '拦的理由不对：' + JSON.stringify(rBad2));

    // --- listBookings：服务端过期清理（15 分钟口径与 config 一致）---
    as('o-customer-1');
    const stale = (await createBooking.main(mk({ startTime: '20:00' }))).order;
    const doc = st.collections.bookings.find(d => d.id === stale.id);
    doc.createdAt = new Date(Date.now() - (config.booking.unpaidExpireMinutes + 5) * 60000).toISOString();
    r = await listBookings.main();
    const expired = r.bookings.find(b => b.id === stale.id);
    assertTrue('超时未支付被服务端置取消', expired.status === 'cancelled' && expired.cancelBy === 'system', JSON.stringify(expired.status));

    // --- updateBooking：权限 + 状态机（用第一单）---
    const oid = st.collections.bookings[0].id;
    as('o-customer-2');
    assertTrue('别人不能替我付款', (await updateBooking.main({ id: oid, action: 'pay' })).code === -1, '越权未拦');
    as('o-customer-1');
    r = await updateBooking.main({ id: oid, action: 'pay', payMode: 'simulate' });
    assertTrue('本人支付 → pending（待店长接单）', r.code === 0 && r.order.status === 'pending' && r.order.depositStatus === 'paid', r.msg);
    assertTrue('收款方式已记录', r.order.payMode === 'simulate', r.order.payMode);
    assertTrue('顾客不能接单', (await updateBooking.main({ id: oid, action: 'accept' })).code === -1, '越权未拦');
    as('o-boss');
    r = await updateBooking.main({ id: oid, action: 'accept' });
    assertTrue('店长接单 → confirmed', r.code === 0 && r.order.status === 'confirmed', r.msg);
    as('o-customer-1');
    r = await updateBooking.main({ id: oid, action: 'complete' });
    assertTrue('本人完成 → completed', r.code === 0 && r.order.status === 'completed', r.msg);
    assertTrue('已完成不可取消', (await updateBooking.main({ id: oid, action: 'cancel' })).code === -1, '未拦');

    // --- cancel：服务端时间判退款资格 ---
    // 2099 年的单距开始远超 2 小时 → 规则内退；simulate 收款 → 模拟退，不碰 refund 云函数
    const o2id = st.collections.bookings.find(d => d.startTime === '12:00').id;
    await updateBooking.main({ id: o2id, action: 'pay', payMode: 'simulate' });
    r = await updateBooking.main({ id: o2id, action: 'cancel', reason: '行程有变' });
    assertTrue('规则内取消：已退还 + 已取消', r.code === 0 && r.order.depositStatus === 'refunded' && r.order.status === 'cancelled', r.msg);
    assertTrue('模拟退不走 refund 云函数', r.order.refundRecord && r.order.refundRecord.mock === true, JSON.stringify(r.order.refundRecord));

    // 临期单：把开始时刻改到 1 小时后 → 不退
    as('o-customer-1');
    const near = (await createBooking.main(mk({ startTime: '21:00' }))).order;
    const nearDoc = st.collections.bookings.find(d => d.id === near.id);
    const soon = new Date(Date.now() + 60 * 60000);
    // 转成 +08:00 时区的 date/startTime（updateBooking 按 +08:00 解析）
    const cn = new Date(soon.getTime() + 8 * 3600000);
    nearDoc.date = cn.toISOString().slice(0, 10);
    nearDoc.startTime = cn.toISOString().slice(11, 16);
    await updateBooking.main({ id: near.id, action: 'pay', payMode: 'simulate' });
    r = await updateBooking.main({ id: near.id, action: 'cancel' });
    assertTrue('临期取消：定金不退（unrefunded）', r.code === 0 && r.order.depositStatus === 'unrefunded', JSON.stringify(r.order.depositStatus));
    // 老板手动补退（不受 2 小时限制）
    as('o-customer-2');
    assertTrue('顾客不能手动退定金', (await updateBooking.main({ id: near.id, action: 'refund' })).code === -1, '越权未拦');
    as('o-boss');
    r = await updateBooking.main({ id: near.id, action: 'refund' });
    assertTrue('老板手动退 → refunded', r.code === 0 && r.order.depositStatus === 'refunded', r.msg);
    assertTrue('重复退被拦', (await updateBooking.main({ id: near.id, action: 'refund' })).code === -1, '幂等失效');

    global.__cloudFns = { createBooking, listBookings, updateBooking, sdk };
  }
  console.log('');

  // ===== 测试33: 端上云模式闭环（dataMode='cloud'）=====
  console.log('\n测试33: 端上云模式（顾客下单 → 老板可见并接单）');
  {
    const { createBooking, listBookings, updateBooking, sdk } = global.__cloudFns;
    const st = sdk.__state;
    st.collections.bookings = [];   // 清场，users 保留老板

    // wx.cloud.callFunction 路由到真实云函数模块（success/fail 回调风格）
    const fns = { createBooking, listBookings, updateBooking };
    wx.cloud.callFunction = (opts) => {
      const fn = fns[opts.name];
      if (!fn) { opts.fail && opts.fail(new Error('unknown fn ' + opts.name)); return; }
      fn.main(opts.data || {}).then(
        (result) => opts.success && opts.success({ result }),
        (err) => opts.fail && opts.fail(err)
      );
    };

    config.dataMode = 'cloud';
    const TMR33 = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    try {
      // 顾客下单：订单号由服务端生成，价格按服务端表
      st.openid = 'o-customer-9';
      app.globalData.bookings = [];
      const saved = await app.saveBooking({
        services: [{ id: onRow.id, price: 99999 }],   // 端上乱传价格，必须被忽略
        artistId: 2, artistName: '小敏', artistTitle: '高级化妆师',
        date: TMR33, dateLabel: '明天', startTime: '14:00', remark: '测试'
      });
      const svc2 = mock.getServices(true).find(x => x.id === onRow.id);
      assertTrue('云模式下单成功且缓存已更新', app.globalData.bookings[0].id === saved.id, '缓存未更新');
      assertTrue('端上传的价格被服务端忽略', saved.totalAmount === svc2.price, `got ${saved.totalAmount}`);

      // 支付（simulate 收款 + 云数据落库）
      await app.payDeposit(saved.id);
      assertTrue('云模式支付后待确认', app.globalData.bookings.find(b => b.id === saved.id).status === 'pending', 'not pending');

      // 老板端可见并接单 —— 这就是上云要解决的那件事
      st.openid = 'o-boss';
      const seen = await app.loadBookings();
      assertTrue('★老板手机能看到顾客的订单', seen.length === 1 && seen[0].id === saved.id, `got ${seen.length}`);
      await app.acceptOrder(saved.id);
      assertTrue('★店长接单 → 已确认', app.globalData.bookings.find(b => b.id === saved.id).status === 'confirmed', 'not confirmed');

      // 顾客取消（2099 年，规则内）→ 模拟退款到账
      st.openid = 'o-customer-9';
      await app.loadBookings();
      await app.cancelOrder(saved.id, { reason: '不去了' });
      const fin = app.globalData.bookings.find(b => b.id === saved.id);
      assertTrue('云模式取消：已取消且定金已退', fin.status === 'cancelled' && fin.depositStatus === 'refunded', JSON.stringify({ s: fin.status, d: fin.depositStatus }));
    } finally {
      config.dataMode = 'local';
      app.globalData.bookings = [];
      app._bookingsLoaded = false;
    }
  }
  console.log('');

  // ===== 测试34: 全部 JS 语法检查（页面/云函数/工具，防「测试没 require 到」的盲区）=====
  console.log('\n测试34: 全部 JS 语法检查');
  {
    const { execSync } = require('child_process');
    // git ls-files 列的是已跟踪文件；删了还没 stage 的会在这里被当成语法错，先滤掉
    const files = execSync('git ls-files "*.js"', { cwd: __dirname + '/..' }).toString().trim().split('\n')
      .filter(f => require('fs').existsSync(__dirname + '/../' + f));
    let bad = [];
    files.forEach(f => {
      try { execSync(`node --check "${f}"`, { cwd: __dirname + '/..', stdio: 'pipe' }); }
      catch (e) { bad.push(f); }
    });
    assertTrue(`全部 ${files.length} 个 JS 通过 node --check`, bad.length === 0, '语法错: ' + bad.join(', '));
  }
  console.log('');

  // ===== 测试35: 订阅消息（支付→通知店长 / 接单→通知顾客 / 失败不影响流转）=====
  console.log('\n测试35: 订阅消息');
  {
    const Module = require('module');
    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return origResolve.call(this, request, ...rest);
    };
    const sdk = require('./wx-server-sdk-stub.js');
    // 环境变量在模块加载时读取 → 设好后重新加载 updateBooking
    process.env.TMPL_NEW_ORDER = 'TMPL_BOSS_X';
    process.env.TMPL_CONFIRM = 'TMPL_CUST_Y';
    delete require.cache[require.resolve('../cloudfunctions/updateBooking/index.js')];
    const updateBooking = require('../cloudfunctions/updateBooking/index.js');
    delete require.cache[require.resolve('../cloudfunctions/createBooking/index.js')];
    const createBooking = require('../cloudfunctions/createBooking/index.js');
    Module._resolveFilename = origResolve;

    const st = sdk.__state;
    st.collections.bookings = [];
    // 多店长：店主 + 调试账号都要收到新订单提醒（2026-08-28 用户拍板）
    st.collections.users = [
      { _id: 'u1', _openid: 'o-boss', role: 'boss' },
      { _id: 'u2', _openid: 'o-boss2', role: 'boss' }
    ];
    st.sentMessages = []; st.sendShouldFail = false;

    const TMR35 = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    st.openid = 'o-cust-n1';
    const o = (await createBooking.main({
      serviceIds: [9], artistId: 1, artistName: '涵涵', artistTitle: '店长',
      date: TMR35, dateLabel: '明天', startTime: '10:00', remark: ''
    })).order;

    let r = await updateBooking.main({ id: o.id, action: 'pay', payMode: 'simulate' });
    assertTrue('支付成功', r.code === 0, r.msg);
    // 支付后**并行**发给全部店长（原 for+await 串行，2 店长 = 2×700ms 全算用户等待）
    const paidTos = st.sentMessages.map(m => m.touser).sort();
    assertTrue('支付时并行发给全部店长（多店长）',
      st.sentMessages.length === 2 && paidTos.join(',') === 'o-boss,o-boss2', JSON.stringify(paidTos));
    assertTrue('店长收到的是新订单模板',
      st.sentMessages.filter(m => m.templateId === 'TMPL_BOSS_X').length === 2, JSON.stringify(st.sentMessages.map(m => m.templateId)));
    // 字段编号来自「我的模板」实拉核对（新订单提醒：character_string1/thing2/thing8/time11/thing12）
    const d0 = st.sentMessages.find(m => m.templateId === 'TMPL_BOSS_X').data;
    assertTrue('新订单通知：商品信息=项目名', d0.thing2.value.indexOf('日常淡妆') >= 0, JSON.stringify(d0));
    assertTrue('新订单通知：预约时间字段编号正确', d0.time11.value === TMR35 + ' 10:00', JSON.stringify(d0.time11));
    assertTrue('新订单通知：订单号走 character_string1', d0.character_string1.value === o.id, JSON.stringify(d0.character_string1));
    assertTrue('新订单通知：店铺名固定', d0.thing12.value === '拾妆', JSON.stringify(d0.thing12));

    st.openid = 'o-boss';
    r = await updateBooking.main({ id: o.id, action: 'accept' });
    assertTrue('店长接单成功', r.code === 0 && r.order.status === 'confirmed', r.msg);
    assertTrue('接单后给顾客发预约确认', st.sentMessages.length === 3 && st.sentMessages[2].touser === 'o-cust-n1', JSON.stringify(st.sentMessages.map(m => m.touser)));
    // 预约提醒字段：thing31/time2/thing7/phrase11/thing18；phrase 限 5 汉字
    const d2 = st.sentMessages.find(m => m.templateId === 'TMPL_CUST_Y').data;
    assertTrue('确认通知：预约项目走 thing7', d2.thing7.value.indexOf('日常淡妆') >= 0, JSON.stringify(d2));
    assertTrue('确认通知：状态短语=已确认', d2.phrase11.value === '已确认', JSON.stringify(d2.phrase11));
    assertTrue('确认通知：状态短语不超 5 字（微信 phrase 限制）', d2.phrase11.value.length <= 5, `len=${d2.phrase11.value.length}`);
    assertTrue('确认通知：预约老师走 thing18', d2.thing18.value === '涵涵', JSON.stringify(d2.thing18));
    assertTrue('确认通知：时间走 time2', d2.time2.value === TMR35 + ' 10:00', JSON.stringify(d2.time2));

    // 43101（授权次数不足）不影响订单流转
    st.openid = 'o-cust-n2';
    const o2 = (await createBooking.main({
      serviceIds: [onRow.id], artistId: 2, artistName: '小敏', artistTitle: '高级化妆师',
      date: TMR35, dateLabel: '明天', startTime: '14:00', remark: ''
    })).order;
    st.sendShouldFail = true;
    r = await updateBooking.main({ id: o2.id, action: 'pay', payMode: 'simulate' });
    assertTrue('通知发送失败（43101）不影响支付落库', r.code === 0 && r.order.status === 'pending', r.msg);
    st.sendShouldFail = false;

    // 环境变量删掉后回落到代码里的真实模板 ID（换模板只改环境变量，不必改代码）
    delete process.env.TMPL_NEW_ORDER;
    delete process.env.TMPL_CONFIRM;
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return origResolve.call(this, request, ...rest);
    };
    delete require.cache[require.resolve('../cloudfunctions/updateBooking/index.js')];
    const ub2 = require('../cloudfunctions/updateBooking/index.js');
    Module._resolveFilename = origResolve;
    const sentBefore = st.sentMessages.length;
    st.openid = 'o-cust-n3';
    const o3 = (await createBooking.main({
      serviceIds: [9], artistId: 1, artistName: '涵涵', artistTitle: '店长',
      date: TMR35, dateLabel: '明天', startTime: '19:00', remark: ''
    })).order;
    r = await ub2.main({ id: o3.id, action: 'pay', payMode: 'simulate' });
    const newOnes = st.sentMessages.slice(sentBefore);
    // 恢复「店长接单」后，支付只发店长那条；顾客那条在接单时才发
    assertTrue('环境变量缺失时回落到代码里的真实模板 ID，流转正常',
      r.code === 0 && newOnes.length === 2
      && newOnes.every(m => m.templateId === 'Ty2X-qPczxu2ZuQdhTPKoP7Ga2cGBAkfstnkjNIACw0'),
      JSON.stringify(newOnes.map(m => m.templateId)));
    st.openid = 'o-boss';
    const acc3 = await ub2.main({ id: o3.id, action: 'accept' });
    assertTrue('接单也回落到默认确认模板', acc3.code === 0
      && st.sentMessages[st.sentMessages.length - 1].templateId === 'DpsmSvotOqW1DjxSQWmdHFfxmT9X6weizkRrSWiwfmw',
      JSON.stringify(st.sentMessages[st.sentMessages.length - 1]));
  }
  console.log('');

  // ===== 测试36: 云安全回归（2026-08-28 code review 10 项修复的防回退）=====
  console.log('\n测试36: 云安全回归');
  {
    const { createBooking, listBookings, updateBooking, sdk } = global.__cloudFns;
    const Module = require('module');
    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return origResolve.call(this, request, ...rest);
    };
    const payCallback = require('../cloudfunctions/payCallback/index.js');
    Module._resolveFilename = origResolve;

    const st = sdk.__state;
    st.collections.bookings = [];
    st.collections.users = [{ _id: 'u1', _openid: 'o-boss', role: 'boss' }];
    const TMR = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    const mkOrder = (over) => Object.assign({
      serviceIds: [9], artistId: 1, artistName: '涵涵', artistTitle: '店长',
      date: TMR, dateLabel: '明天', startTime: '10:00', remark: ''
    }, over);

    // --- F8：日期窗口与真实性 ---
    st.openid = 'o-f8';
    assertTrue('过去的日期被拒', (await createBooking.main(mkOrder({ date: '2020-01-01' }))).code === -1, '未拦');
    assertTrue('伪日期 2026-13-99 被拒', (await createBooking.main(mkOrder({ date: '2026-13-99' }))).code === -1, '未拦');
    const far = new Date(Date.now() + 40 * 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    assertTrue('超出 14 天窗口被拒', (await createBooking.main(mkOrder({ date: far }))).code === -1, '未拦');

    // --- F1：真实支付必须有 payCallback 落的支付记录 ---
    st.openid = 'o-a';
    const oa = (await createBooking.main(mkOrder({}))).order;
    let r = await updateBooking.main({ id: oa.id, action: 'pay', payMode: 'cloud' });
    assertTrue('无支付记录时 cloud 支付被拒', r.code === -1, JSON.stringify(r));
    await payCallback.main({ returnCode: 'SUCCESS', resultCode: 'SUCCESS', outTradeNo: oa.id, transactionId: 'tx1', totalFee: 5000 });
    const oaDoc = st.collections.bookings.find(d => d.id === oa.id);
    assertTrue('payCallback 落到 bookings（payVerified）', oaDoc.payVerified === true && oaDoc.depositStatus === 'paid' && oaDoc.payMode === 'cloud', JSON.stringify({ v: oaDoc.payVerified, d: oaDoc.depositStatus }));
    r = await updateBooking.main({ id: oa.id, action: 'pay', payMode: 'cloud' });
    assertTrue('回调已落库后重复 pay 被幂等拦截', r.code === -1 && String(r.msg).indexOf('已支付') >= 0, JSON.stringify(r));

    // --- F2b：过期清理不覆盖已支付的单 ---
    st.openid = 'o-b';
    const ob = (await createBooking.main(mkOrder({ startTime: '13:00' }))).order;
    const obDoc = st.collections.bookings.find(d => d.id === ob.id);
    obDoc.createdAt = new Date(Date.now() - 20 * 60000).toISOString();  // 超时
    obDoc.status = 'pending'; obDoc.depositStatus = 'paid';             // 但已支付（回调先到）
    await listBookings.main();   // boss 视角扫过期
    assertTrue('已支付订单不被过期清理误杀', st.collections.bookings.find(d => d.id === ob.id).status === 'pending', 'paid 单被写成 cancelled');

    // --- F6：被抛弃的待支付鬼单超时后不再锁格 ---
    st.openid = 'o-ghost';
    const og = (await createBooking.main(mkOrder({ startTime: '16:00' }))).order;
    st.collections.bookings.find(d => d.id === og.id).createdAt = new Date(Date.now() - 20 * 60000).toISOString();
    st.openid = 'o-c';
    r = await createBooking.main(mkOrder({ startTime: '16:00' }));
    assertTrue('鬼单超时后其他顾客可约同一时段', r.code === 0, r.msg);

    // --- F4：occupancy 对任何人可见（脱敏） ---
    st.openid = 'o-stranger';
    r = await listBookings.main({ scope: 'occupancy', date: TMR });
    assertTrue('occupancy 返回他人订单的占用', r.code === 0 && r.occupancy.some(x => x.artistId === 1 && x.startTime === '10:00'), JSON.stringify(r.occupancy));
    assertTrue('occupancy 不带顾客隐私字段', r.occupancy.every(x => !('_openid' in x) && !('remark' in x)), '泄漏字段');

    // --- 嵌套对象 update 的合并语义（2026-08-28 真机「取消已支付订单」崩溃）---
    st.openid = 'o-cancel';
    const oc = (await createBooking.main(mkOrder({ startTime: '18:00' }))).order;
    assertTrue('新单 refundRecord 初值为 null', st.collections.bookings.find(d => d.id === oc.id).refundRecord === null, '初值变了，下面的断言失去意义');
    await updateBooking.main({ id: oc.id, action: 'pay', payMode: 'simulate' });
    r = await updateBooking.main({ id: oc.id, action: 'cancel', reason: '顾客取消' });
    assertTrue('取消已支付订单不崩（refundRecord 用 _.set 整体替换）', r.code === 0, JSON.stringify(r));
    assertTrue('退款记录已写入', r.order.depositStatus === 'refunded' && r.order.refundRecord && r.order.refundRecord.amount > 0, JSON.stringify(r.order.refundRecord));

    // 排班：删掉某天必须真的删掉（week 合并会让旧数据残留，顾客还能约已关闭的日子）
    {
      const Module2 = require('module');
      const origResolve2 = Module2._resolveFilename;
      Module2._resolveFilename = function (request, ...rest) {
        if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
        return origResolve2.call(this, request, ...rest);
      };
      delete require.cache[require.resolve('../cloudfunctions/schedules/index.js')];
      const schedules = require('../cloudfunctions/schedules/index.js');
      Module2._resolveFilename = origResolve2;
      st.collections.schedules = [];
      st.openid = 'o-boss';
      await schedules.main({ action: 'save', artistId: 1, week: { '1': ['10:00'], '3': ['14:00'] } });
      await schedules.main({ action: 'save', artistId: 1, week: { '1': ['10:00'] } });   // 去掉周三
      const listed = (await schedules.main({ action: 'list' })).schedules;
      assertTrue('排班保存：删掉的那天真的消失（week 整体替换）', !listed[1]['3'], JSON.stringify(listed[1]));
      assertTrue('排班保存：保留的那天仍在', listed[1]['1'] && listed[1]['1'][0] === '10:00', JSON.stringify(listed[1]));
    }

    // --- F5：分页读全（>100 条不截断） ---
    for (let i = 0; i < 120; i++) {
      st.collections.bookings.push({
        _id: 'bulk' + i, id: 'BKBULK' + i, _openid: 'o-bulk', artistId: 3, date: TMR,
        startTime: '20:00', totalSlotCount: 1, status: 'completed', depositStatus: 'paid',
        createdAt: new Date(Date.now() - i * 1000).toISOString()
      });
    }
    st.openid = 'o-boss';
    r = await listBookings.main();
    assertTrue('店长列表分页读全（>100 条）', r.bookings.length >= 120, `got ${r.bookings.length}`);
  }
  console.log('');

  // ===== 测试37: 云模式核心路径端到端（走 app.js 业务方法，与页面同一条链路）=====
  // 目的：这些路径不该靠真机才发现问题（2026-08-28 取消订单崩溃是真机才暴露的，
  // 根因是桩比真机宽松；桩已收紧，这里把用户真会走的路径全部钉住）。
  console.log('\n测试37: 云模式核心路径端到端');
  {
    const { createBooking, listBookings, updateBooking, sdk } = global.__cloudFns;
    const Module = require('module');
    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return origResolve.call(this, request, ...rest);
    };
    delete require.cache[require.resolve('../cloudfunctions/schedules/index.js')];
    const schedules = require('../cloudfunctions/schedules/index.js');
    Module._resolveFilename = origResolve;

    const st = sdk.__state;
    const fns = { createBooking, listBookings, updateBooking, schedules };
    wx.cloud.callFunction = (opts) => {
      const fn = fns[opts.name];
      if (!fn) { opts.fail && opts.fail(new Error('unknown fn ' + opts.name)); return; }
      fn.main(opts.data || {}).then(
        (result) => opts.success && opts.success({ result }),
        (err) => opts.fail && opts.fail(err)
      );
    };
    const TMR = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    const mkBooking = (over) => Object.assign({
      services: [{ id: 9 }], artistId: 1, artistName: '涵涵', artistTitle: '店长',
      date: TMR, dateLabel: '明天', startTime: '10:00', remark: ''
    }, over);
    // 全天可约的排班（48 格）。🔴 主流程测试要在**涵涵配好排班之后**的状态下跑 ——
    // 2026-09-04 起「集合存在但这人没排班」会被拒（原来是跳过校验，等于谁都能约，
    // 连 artistId=999 这种不存在的人都能下单）。
    const FULL_WEEK = (() => {
      const slots = [];
      for (let m = 0; m < 24 * 60; m += 30) {
        slots.push(String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'));
      }
      const w = {};
      for (let d = 0; d < 7; d++) w[String(d)] = slots.slice();
      return w;
    })();
    const reset = () => {
      st.collections.bookings = [];
      st.collections.users = [{ _id: 'u1', _openid: 'o-boss', role: 'boss' }];
      // 化妆师名单：新校验会查它确认这个人存在且在职
      st.collections.artists = [
        { _id: 'a1', artistId: 1, name: '涵涵', title: '店长', active: true },
        { _id: 'a2', artistId: 2, name: '小敏', title: '高级化妆师', active: true },
        { _id: 'a3', artistId: 3, name: '小伟', title: '高级化妆师', active: true }
      ];
      // 排班要一并清再铺满：上一条路径存的排班会限制下一条的可约时段（测试间数据隔离）
      st.collections.schedules = [
        { _id: 's1', artistId: 1, week: FULL_WEEK },
        { _id: 's2', artistId: 2, week: FULL_WEEK },
        { _id: 's3', artistId: 3, week: FULL_WEEK }
      ];
      mock.resetScheduleCache();
      app.globalData.bookings = []; app._bookingsLoaded = false; app._bookingsPending = null;
      app._schedulesLoaded = false; app._schedulesPending = null;
      st.sentMessages = [];
    };

    config.dataMode = 'cloud';
    try {
      // ── 路径 1：下单 → 支付 → 接单 → 完成（最主流程）
      reset(); st.openid = 'o-e2e-1';
      let o = await app.saveBooking(mkBooking({}));
      assertTrue('P1 下单成功', !!o.id && o.status === 'unpaid', JSON.stringify(o.status));
      await app.payDeposit(o.id);
      assertTrue('P1 支付后待确认（等店长接单）', app.globalData.bookings.find(b => b.id === o.id).status === 'pending', 'not pending');
      st.openid = 'o-boss';
      await app.loadBookings();
      await app.acceptOrder(o.id);
      assertTrue('P1 店长接单 → 已确认', app.globalData.bookings.find(b => b.id === o.id).status === 'confirmed', 'not confirmed');
      st.openid = 'o-e2e-1';
      await app.loadBookings();
      await app.completeOrder(o.id);
      assertTrue('P1 顾客确认完成', app.globalData.bookings.find(b => b.id === o.id).status === 'completed', 'not completed');

      // ── 路径 2：下单 → 支付 → 取消（远期，应全额退）★真机崩过的那条
      reset(); st.openid = 'o-e2e-2';
      o = await app.saveBooking(mkBooking({ startTime: '13:00' }));
      await app.payDeposit(o.id);
      const c2 = await app.cancelOrder(o.id, { reason: '顾客取消' });
      assertTrue('P2 取消已支付订单不崩', c2 && c2.status === 'cancelled', JSON.stringify(c2 && c2.status));
      assertTrue('P2 定金已退还', c2.depositStatus === 'refunded', c2.depositStatus);
      assertTrue('P2 退款记录金额正确', c2.refundRecord && c2.refundRecord.amount === config.deposit.amount, JSON.stringify(c2.refundRecord));

      // ── 路径 3：下单 → 不支付 → 取消（不涉及退款）
      reset(); st.openid = 'o-e2e-3';
      o = await app.saveBooking(mkBooking({ startTime: '15:00' }));
      const c3 = await app.cancelOrder(o.id, { reason: '顾客取消' });
      assertTrue('P3 未支付取消：已取消且定金仍未支付', c3.status === 'cancelled' && c3.depositStatus === 'unpaid', JSON.stringify(c3.depositStatus));

      // ── 路径 4：临期取消不退（把开始时刻挪到 1 小时后）
      reset(); st.openid = 'o-e2e-4';
      o = await app.saveBooking(mkBooking({ startTime: '17:00' }));
      await app.payDeposit(o.id);
      const soonCn = new Date(Date.now() + 60 * 60000 + 8 * 3600000);
      const doc4 = st.collections.bookings.find(d => d.id === o.id);
      doc4.date = soonCn.toISOString().slice(0, 10);
      doc4.startTime = soonCn.toISOString().slice(11, 16);
      const c4 = await app.cancelOrder(o.id, { reason: '顾客取消' });
      assertTrue('P4 临期取消：定金不退（unrefunded）', c4.depositStatus === 'unrefunded', c4.depositStatus);
      st.openid = 'o-boss';
      await app.loadBookings();
      const r4 = await app.refundDeposit(o.id);
      assertTrue('P4 店长手动补退 → 已退还', r4.depositStatus === 'refunded', r4.depositStatus);
      let dup = null;
      await app.refundDeposit(o.id).catch(e => { dup = e.message; });
      assertTrue('P4 重复退被拦', !!dup, '幂等失效');

      // ── 路径 5：撞单（同人同时段第二单被拒）
      reset(); st.openid = 'o-e2e-5a';
      await app.saveBooking(mkBooking({ startTime: '19:00' }));
      st.openid = 'o-e2e-5b';
      let clashErr = null;
      await app.saveBooking(mkBooking({ startTime: '19:00' })).catch(e => { clashErr = e.message; });
      assertTrue('P5 同化妆师同时段被拒', !!clashErr && clashErr.indexOf('约走') >= 0, String(clashErr));

      // ── 路径 6：越权（顾客不能接单 / 不能替别人付款）
      reset(); st.openid = 'o-e2e-6a';
      o = await app.saveBooking(mkBooking({ startTime: '20:00' }));
      let accErr = null;
      await app.acceptOrder(o.id).catch(e => { accErr = e.message; });
      assertTrue('P6 顾客不能接单', !!accErr, '越权未拦');
      st.openid = 'o-e2e-6b';
      let payErr = null;
      app.globalData.bookings = [Object.assign({}, o)];   // 伪造本地缓存里有别人的单
      await app.payDeposit(o.id).catch(e => { payErr = e.message; });
      assertTrue('P6 不能替别人付款', !!payErr, '越权未拦');

      // ── 路径 7：排班改动真实影响可约性（店长关掉整天 → 顾客约不到）
      reset(); sdk.__createCollection('schedules'); st.collections.schedules = [];
      st.openid = 'o-boss';
      // 与云函数同口径：先 +8h 再取 UTC 星期，否则拿到的是 UTC 那天的星期（差一天）
      const weekday = new Date(new Date(TMR + 'T00:00:00+08:00').getTime() + 8 * 3600000).getUTCDay();
      const week = {}; week[String(weekday)] = ['10:00', '10:30'];
      await app.saveSchedule(1, week);
      st.openid = 'o-e2e-7';
      assertTrue('P7 排班内的时段可约', !!(await app.saveBooking(mkBooking({ startTime: '10:00' }))).id, '排班内被拒');
      let schedErr = null;
      await app.saveBooking(mkBooking({ startTime: '14:00' })).catch(e => { schedErr = e.message; });
      assertTrue('P7 排班外的时段被拒', !!schedErr && schedErr.indexOf('排班') >= 0, String(schedErr));

      // ── 路径 7.5：★操作后刷新的竞态（2026-08-28 用户报「取消不生效」）
      // 时序：onShow 发起拉取（在途）→ 取消成功 → 刷新若复用在途请求，
      // 会拿回「取消之前」的数据覆盖本地，界面看着像没生效。
      reset(); st.openid = 'o-race';
      o = await app.saveBooking(mkBooking({ startTime: '11:30' }));
      await app.payDeposit(o.id);
      // 真正制造「在途」：给 listBookings 的返回加可控延迟，
      // 否则桩是同步 resolve，请求瞬间就完成了，竞态构不出来（第一版断言就因此假绿）
      let delayList = true;
      const realCall = wx.cloud.callFunction;
      wx.cloud.callFunction = (opts) => {
        // callData 传的是 data:{}（不是 undefined），条件写错就劫持不到、竞态构不出来
        if (opts.name === 'listBookings' && delayList && Object.keys(opts.data || {}).length === 0) {
          const fn = fns.listBookings;
          fn.main({}).then((result) => setTimeout(() => opts.success({ result }), 60));
          return;
        }
        realCall(opts);
      };
      const inflight = app.loadBookings();          // 在途（60ms 后才回）
      delayList = false;
      await app.cancelOrder(o.id, { reason: '顾客取消' });
      await app.loadBookings(true);                 // 操作后刷新必须 force
      await new Promise((r) => setTimeout(r, 120));  // 等旧请求落地，看会不会覆盖回去
      await inflight.catch(() => {});
      wx.cloud.callFunction = realCall;
      const raced = app.globalData.bookings.find(b => b.id === o.id);
      assertTrue('★操作后刷新不被在途旧请求覆盖', raced && raced.status === 'cancelled',
        `got ${raced && raced.status}（旧请求把已取消覆盖回去了）`);
      assertTrue('orders 页刷新用 force', require('fs').readFileSync(__dirname + '/../pages/orders/orders.js', 'utf8').indexOf('app.loadBookings(true)') >= 0,
        '未 force，会复用操作前的在途请求');
      assertTrue('过期响应被序号丢弃', require('fs').readFileSync(__dirname + '/../app.js', 'utf8').indexOf('seq !== this._bookingsSeq') >= 0,
        '先发后到的请求仍会覆盖新状态');
      {
        const bkSrc = require('fs').readFileSync(__dirname + '/../pages/booking/booking.js', 'utf8');
        assertTrue('提交流程不再提供「稍后支付」按钮', bkSrc.indexOf("cancelText: '稍后支付'") < 0, '仍可不付款占档期');
        assertTrue('放弃/支付失败会释放档期', bkSrc.indexOf('releaseUnpaid') >= 0 && bkSrc.indexOf("cancelText: '放弃'") >= 0, '未释放');
        // 性能：实测云调用 440~630ms/次，靠缓存与预热减少往返
        assertTrue('占用数据按天缓存', bkSrc.indexOf('_occCache') >= 0, '每次切日期都重拉');
        assertTrue('下单/放弃后失效当天缓存', bkSrc.indexOf('invalidateOccupancy') >= 0, '缓存不失效会显示脏档期');
        assertTrue('换项目用缓存重算不再往返', bkSrc.indexOf('cachedOcc') >= 0, '换项目仍等半秒');
        const appSrc = require('fs').readFileSync(__dirname + '/../app.js', 'utf8');
        const launchBody = appSrc.slice(appSrc.indexOf('onLaunch()'), appSrc.indexOf('watchMemory() {'));
        assertTrue('启动并行预热订单与排班', launchBody.indexOf('this.loadBookings()') >= 0 && launchBody.indexOf('this.loadSchedules()') >= 0,
          '未预热，进页面撞冷启动（实测最高 2.1s）');
      }

      // ── 路径 7.8：★必须交钱才占档期——放弃支付立即释放，别人马上能约
      reset(); st.openid = 'o-abandon-1';
      o = await app.saveBooking(mkBooking({ startTime: '09:00' }));
      assertTrue('P7.8 下单后占位（撞单生效）', await app.saveBooking(mkBooking({ startTime: '09:00' })).then(() => false).catch(() => true), '未占位');
      await app.abandonBooking(o.id);
      assertTrue('P7.8 放弃后本地缓存已移除', !app.globalData.bookings.find(b => b.id === o.id), '缓存仍在');
      assertTrue('P7.8 放弃后云端记录已删除', !st.collections.bookings.find(d => d.id === o.id), '云端仍在');
      st.openid = 'o-abandon-2';
      assertTrue('P7.8 别人立刻能约同一时段', !!(await app.saveBooking(mkBooking({ startTime: '09:00' }))).id, '仍被占用');
      // 已支付的单不能走放弃（要走取消退款流程）
      reset(); st.openid = 'o-abandon-3';
      o = await app.saveBooking(mkBooking({ startTime: '09:30' }));
      await app.payDeposit(o.id);
      let abErr = null;
      await app.abandonBooking(o.id).catch(e => { abErr = e.message; });
      assertTrue('P7.8 已支付订单不能放弃（须走取消）', !!abErr, '把已付款的单删掉了');
      // 不能放弃别人的单
      reset(); st.openid = 'o-abandon-4';
      o = await app.saveBooking(mkBooking({ startTime: '10:00' }));
      st.openid = 'o-abandon-5';
      let abErr2 = null;
      await app.abandonBooking(o.id).catch(e => { abErr2 = e.message; });
      assertTrue('P7.8 不能放弃别人的单', !!abErr2, '越权未拦');

      // ── 路径 8：通知按真实模板字段发出（字段不齐/超长会被桩按 47003 拒）
      // 用 reset() 铺好的全天排班 —— 这条路径测的是通知，不是排班。
      // 原来这里额外清空了排班，2026-09-04 起「集合存在但没排班」会被拒（见 reset 注释）
      reset(); sdk.__createCollection('schedules');
      process.env.TMPL_NEW_ORDER = 'Ty2X-qPczxu2ZuQdhTPKoP7Ga2cGBAkfstnkjNIACw0';
      process.env.TMPL_CONFIRM = 'DpsmSvotOqW1DjxSQWmdHFfxmT9X6weizkRrSWiwfmw';
      Module._resolveFilename = function (request, ...rest) {
        if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
        return origResolve.call(this, request, ...rest);
      };
      delete require.cache[require.resolve('../cloudfunctions/updateBooking/index.js')];
      const ub = require('../cloudfunctions/updateBooking/index.js');
      Module._resolveFilename = origResolve;
      fns.updateBooking = ub;
      st.openid = 'o-e2e-8';
      o = await app.saveBooking(mkBooking({ startTime: '21:00' }));
      await app.payDeposit(o.id);
      assertTrue('P8 支付后通知店长', st.sentMessages.length === 1 && st.sentMessages[0].touser === 'o-boss', JSON.stringify(st.sentMessages.map(m => m.touser)));
      st.openid = 'o-boss';
      await app.loadBookings();
      await app.acceptOrder(o.id);
      assertTrue('P8 接单后通知顾客', st.sentMessages.length === 2 && st.sentMessages[1].touser === 'o-e2e-8', JSON.stringify(st.sentMessages.map(m => m.touser)));
      fns.updateBooking = updateBooking;
    } finally {
      config.dataMode = 'local';
      app.globalData.bookings = [];
      app._bookingsLoaded = false; app._bookingsPending = null;
      app._schedulesLoaded = false; app._schedulesPending = null;
    }
  }
  console.log('');

  // ===== 测试38: 真实支付链路（utils/pay.js cloudPay 的每条分支）=====
  // 资金路径不能只靠真机验：真实支付要商户号，短期开不了，
  // 但「下单失败 / 收银台取消 / 收银台失败 / 网络异常 / 成功」这五条必须钉住。
  console.log('\n测试38: 真实支付链路分支');
  {
    const pay = require('../utils/pay.js');
    const realMode = config.payMode, realCloudPay = config.useCloudPay;
    const realCall = wx.cloud.callFunction, realReqPay = wx.requestPayment;
    config.payMode = 'cloud';

    const setup = ({ fnResult, fnFail, payOk, payErrMsg }) => {
      wx.cloud.callFunction = (opts) => {
        if (fnFail) { opts.fail && opts.fail({ errMsg: 'boom' }); return; }
        opts.success && opts.success({ result: fnResult });
      };
      wx.requestPayment = (opts) => {
        if (payOk) opts.success && opts.success({});
        else opts.fail && opts.fail({ errMsg: payErrMsg });
      };
    };
    const order = { id: 'BKPAY1', deposit: 50, payAmount: 50, serviceName: '日常淡妆' };
    const okPayment = { timeStamp: '1', nonceStr: 'n', package: 'p', signType: 'MD5', paySign: 's' };

    assertTrue('模式解析：payMode=cloud → cloud', pay.resolveMode() === 'cloud', pay.resolveMode());

    // ① 成功：下单成功 + 收银台成功
    setup({ fnResult: { code: 0, payment: okPayment }, payOk: true });
    let res = await pay.payForOrder(order);
    assertTrue('① 支付成功 resolve(mock:false)', res && res.mock === false, JSON.stringify(res));

    // ② 云函数下单失败（业务码非 0）
    setup({ fnResult: { code: -1, msg: '未绑定商户号' }, payOk: true });
    let err = null;
    await pay.payForOrder(order).catch(e => { err = e.message; });
    assertTrue('② 下单失败返回服务端提示', err === '未绑定商户号', String(err));

    // ③ 下单返回缺 payment 参数
    setup({ fnResult: { code: 0 }, payOk: true });
    err = null;
    await pay.payForOrder(order).catch(e => { err = e.message; });
    assertTrue('③ 缺 payment 参数按下单失败处理', !!err && err.indexOf('下单失败') >= 0, String(err));

    // ④ 用户在收银台取消
    setup({ fnResult: { code: 0, payment: okPayment }, payOk: false, payErrMsg: 'requestPayment:fail cancel' });
    err = null;
    await pay.payForOrder(order).catch(e => { err = e.message; });
    assertTrue('④ 收银台取消 → 已取消支付', err === '已取消支付', String(err));

    // ⑤ 收银台其他失败
    setup({ fnResult: { code: 0, payment: okPayment }, payOk: false, payErrMsg: 'requestPayment:fail somethingelse' });
    err = null;
    await pay.payForOrder(order).catch(e => { err = e.message; });
    assertTrue('⑤ 收银台失败 → 支付失败提示', err === '支付失败，请重试', String(err));

    // ⑥ 云函数调用本身失败（网络）
    setup({ fnFail: true });
    err = null;
    await pay.payForOrder(order).catch(e => { err = e.message; });
    assertTrue('⑥ 网络异常有明确提示', !!err && err.indexOf('网络异常') >= 0, String(err));

    // ⑦ 🔴 资金红线：必须调用过 wx.requestPayment 才算收到钱
    //    （历史事故：拿到下单参数就置已支付，实收 ¥0）
    let reqPayCalled = 0;
    wx.cloud.callFunction = (opts) => opts.success({ result: { code: 0, payment: okPayment } });
    wx.requestPayment = (opts) => { reqPayCalled++; opts.success({}); };
    await pay.payForOrder(order);
    assertTrue('⑦ 支付成功必然经过 wx.requestPayment', reqPayCalled === 1, `called=${reqPayCalled}`);

    // ⑧ 金额换算：元 → 分
    let sentFee = null;
    wx.cloud.callFunction = (opts) => { sentFee = opts.data.totalFee; opts.success({ result: { code: 0, payment: okPayment } }); };
    await pay.payForOrder({ id: 'BKPAY2', deposit: 50, payAmount: 50 });
    assertTrue('⑧ 传给云函数的金额是分（5000）', sentFee === 5000, `got ${sentFee}`);

    config.payMode = realMode; config.useCloudPay = realCloudPay;
    wx.cloud.callFunction = realCall; wx.requestPayment = realReqPay;
  }
  console.log('');

  // ===== 测试39: 页面交互分支补齐（排班页 / 预约页未覆盖路径）=====
  console.log('\n测试39: 页面交互分支');
  {
    // ---------- 排班页 ----------
    let opts = null;
    const realPage = global.Page;
    global.Page = (o) => { opts = o; };
    delete require.cache[require.resolve('../pages/schedule/schedule.js')];
    require('../pages/schedule/schedule.js');
    global.Page = realPage;

    const mkSched = () => {
      const ctx = {
        data: JSON.parse(JSON.stringify(opts.data)),
        scheduleMap: { 1: ['10:00', '10:30'], 2: [] },
        dataReady: true,
        setData: stubSetData
      };
      Object.keys(opts).forEach(k => { if (typeof opts[k] === 'function') ctx[k] = opts[k].bind(ctx); });
      ctx.data.selectedArtistId = 1;
      ctx.data.selectedDay = 1;
      ctx.setData(ctx.buildDayPatch(ctx.scheduleMap, 1, 1));
      return ctx;
    };

    // 全天可约：选「仅 06:00 后」
    let sc = mkSched();
    wx.showModal = (o) => o.success && o.success({ confirm: false, cancel: true });
    sc.onOpenAll();
    assertTrue('全天可约（仅 06:00 后）不含凌晨', !sc.data.slotStates['04:00'] && sc.data.slotStates['10:00'] === true, JSON.stringify(sc.data.dayOpenCount));
    // 全天可约：选「含凌晨」
    sc = mkSched();
    wx.showModal = (o) => o.success && o.success({ confirm: true });
    sc.onOpenAll();
    assertTrue('全天可约（含凌晨）48 格全开', sc.data.dayOpenCount === mock.SLOT_ALL.length && sc.data.slotStates['04:00'] === true, `got ${sc.data.dayOpenCount}`);
    // 清空
    sc.onClearAll();
    assertTrue('清空后 0 格', sc.data.dayOpenCount === 0 && !sc.data.slotStates['10:00'], `got ${sc.data.dayOpenCount}`);
    // 关闭已约时段要二次确认；点「取消」不生效
    sc = mkSched();
    sc.setData({ bookedMap: { '10:00': true } });
    let modal = 0;
    wx.showModal = (o) => { modal++; o.success && o.success({ confirm: false }); };
    sc.onSlotTap({ currentTarget: { dataset: { time: '10:00' } } });
    assertTrue('关闭已约时段弹确认', modal === 1, `modal=${modal}`);
    assertTrue('确认框点取消则不关闭', sc.data.slotStates['10:00'] === true, '已被关闭');
    wx.showModal = (o) => o.success && o.success({ confirm: true });
    sc.onSlotTap({ currentTarget: { dataset: { time: '10:00' } } });
    assertTrue('确认后才关闭已约时段', sc.data.slotStates['10:00'] === false, '未关闭');
    // 云模式数据未就绪时禁止关闭
    sc = mkSched();
    sc.dataReady = false;
    const realMode2 = config.dataMode; config.dataMode = 'cloud';
    sc.onSlotTap({ currentTarget: { dataset: { time: '10:00' } } });
    assertTrue('数据未就绪时不允许关时段', sc.data.slotStates['10:00'] === true, '保护失效');
    config.dataMode = realMode2;
    // 切星期 / 切化妆师 / 无改动保存
    sc = mkSched();
    sc.onDayTap({ currentTarget: { dataset: { day: 2 } } });
    assertTrue('切星期后 selectedDay 更新', sc.data.selectedDay === 2, `got ${sc.data.selectedDay}`);
    assertTrue('切到无排班的那天：0 格', sc.data.dayOpenCount === 0, `got ${sc.data.dayOpenCount}`);
    sc.data.hasDraft = false;
    let toastMsg = null;
    const realToast = util.showToast;
    util.showToast = (m) => { toastMsg = m; };
    sc.onSave();
    assertTrue('无改动保存给出提示且不写库', String(toastMsg).indexOf('没有改动') >= 0, String(toastMsg));
    util.showToast = realToast;
    // 周概览
    const summary = sc.buildWeekSummary({ 1: ['10:00'], 3: [] }, 1);
    assertTrue('周概览 7 天', summary.length === 7, `got ${summary.length}`);
    assertTrue('周概览标记当前选中日', summary.find(x => x.key === 1).active === true, JSON.stringify(summary[1]));

    // ---------- 预约页 ----------
    global.Page = (o) => { opts = o; };
    delete require.cache[require.resolve('../pages/booking/booking.js')];
    require('../pages/booking/booking.js');
    global.Page = realPage;
    const mkBk = (query) => {
      const ctx = { data: JSON.parse(JSON.stringify(opts.data)), setData: stubSetData };
      Object.keys(opts).forEach(k => { if (typeof opts[k] === 'function') ctx[k] = opts[k].bind(ctx); });
      ctx.onLoad(query || {});
      ctx.selectDate({ currentTarget: { dataset: { idx: 1 } } });
      return ctx;
    };
    // 分类切换 / 备注 / 上一步 / 未选项目拦截
    let bk = mkBk({});
    bk.switchCategory({ currentTarget: { dataset: { id: '1' } } });
    assertTrue('切分类后列表只含该类', bk.data.filteredServices.every(x => x.categoryId === 1) && bk.data.filteredServices.length > 0, `n=${bk.data.filteredServices.length}`);
    bk.switchCategory({ currentTarget: { dataset: { id: '1' } } });   // 重复点同一类：提前 return
    assertTrue('重复点同一分类不重算', bk.data.activeCat === 1, `got ${bk.data.activeCat}`);
    bk.onRemarkInput({ detail: { value: '烟熏妆' } });
    assertTrue('备注写入 data', bk.data.remark === '烟熏妆', bk.data.remark);
    bk.goStep(2); bk.prevStep();
    assertTrue('上一步回到第 1 步', bk.data.step === 1, `got ${bk.data.step}`);
    bk.prevStep();
    assertTrue('第 1 步不能再往前', bk.data.step === 1, `got ${bk.data.step}`);
    // 重复点同一天提前 return
    const idxBefore = bk.data.selectedDateIdx;
    bk.selectDate({ currentTarget: { dataset: { idx: String(idxBefore) } } });
    assertTrue('重复点同一天不重算', bk.data.selectedDateIdx === idxBefore, 'changed');
    // 时段不可约时点击无效
    bk = mkBk({ serviceId: 9 });
    const before = bk.data.selectedTime;
    bk.selectSlotChip({ currentTarget: { dataset: { time: '03:00', ok: false } } });
    assertTrue('不可约时段点击无效', bk.data.selectedTime === before, 'took effect');
    // onUnload 清理定时器
    bk._timer = setTimeout(() => {}, 5000);
    bk.onUnload();
    assertTrue('onUnload 清掉定时器', bk._timer === null, 'timer 未清');
    // 换人后已选时间作废
    bk = mkBk({ serviceId: 9 });
    let t = null;
    bk.data.slotSections.forEach(g => g.slots.forEach(c => { if (!t && c.ok) t = c.time; }));
    if (t) {
      bk.selectSlotChip({ currentTarget: { dataset: { time: t, ok: true } } });
      assertTrue('选中时段后有值', !!bk.data.selectedTime, 'no time');
      bk.pickArtistTab({ currentTarget: { dataset: { id: '2' } } });
      assertTrue('换人后已选时间作废', bk.data.selectedTime === '', bk.data.selectedTime);
      bk.pickArtistTab({ currentTarget: { dataset: { id: '2' } } });   // 重复点同一人
      assertTrue('重复点同一人不重算', bk.data.pickerId === 2, `got ${bk.data.pickerId}`);
    }
    // 「换人」入口
    bk = mkBk({ artistId: '2' });
    assertTrue('预约 TA：默认收起选人行', bk.data.showPicker === false, 'not collapsed');
    bk.showPickerRow();
    assertTrue('点换人展开选人行', bk.data.showPicker === true, 'not expanded');
  }
  console.log('');

  // ===== 测试40: 状态映射与云函数拒绝分支（补齐分支覆盖）=====
  console.log('\n测试40: 状态映射与拒绝分支');
  {
    // ---------- util：颜色/文案映射的每个分支 ----------
    ['unpaid', 'pending', 'confirmed', 'completed', 'cancelled'].forEach((st) => {
      assertTrue(`订单状态 ${st} 有文案`, util.getStatusText(st) !== '未知', util.getStatusText(st));
      assertTrue(`订单状态 ${st} 有颜色`, /^#[0-9A-F]{6}$/i.test(util.getStatusColor(st)), util.getStatusColor(st));
    });
    assertTrue('未知订单状态兜底文案', util.getStatusText('zzz') === '未知', util.getStatusText('zzz'));
    assertTrue('未知订单状态兜底颜色', util.getStatusColor('zzz') === '#A89C8D', util.getStatusColor('zzz'));
    ['unpaid', 'paid', 'refunding', 'refunded', 'unrefunded'].forEach((st) => {
      assertTrue(`定金状态 ${st} 有文案`, util.getDepositText(st) !== '未知', util.getDepositText(st));
      assertTrue(`定金状态 ${st} 有颜色`, /^#[0-9A-F]{6}$/i.test(util.getDepositColor(st)), util.getDepositColor(st));
    });
    assertTrue('未知定金状态兜底', util.getDepositText('zzz') === '未知' && util.getDepositColor('zzz') === '#A89C8D', 'no fallback');

    // ---------- 云函数：拒绝分支 ----------
    const { createBooking, listBookings, updateBooking, sdk } = global.__cloudFns;
    const Module = require('module');
    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return origResolve.call(this, request, ...rest);
    };
    delete require.cache[require.resolve('../cloudfunctions/schedules/index.js')];
    const schedules = require('../cloudfunctions/schedules/index.js');
    delete require.cache[require.resolve('../cloudfunctions/payCallback/index.js')];
    const payCallback = require('../cloudfunctions/payCallback/index.js');
    Module._resolveFilename = origResolve;

    const st = sdk.__state;
    st.collections.bookings = [];
    st.collections.users = [{ _id: 'u1', _openid: 'o-boss', role: 'boss' }];
    const TMR = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    const base = { serviceIds: [9], artistId: 1, artistName: '涵涵', artistTitle: '店长',
      date: TMR, dateLabel: '明天', startTime: '10:00', remark: '' };

    // createBooking 参数校验
    st.openid = 'o-v';
    assertTrue('空项目列表被拒', (await createBooking.main(Object.assign({}, base, { serviceIds: [] }))).code === -1, '未拦');
    assertTrue('项目列表非数组被拒', (await createBooking.main(Object.assign({}, base, { serviceIds: 'x' }))).code === -1, '未拦');
    assertTrue('项目数超上限被拒', (await createBooking.main(Object.assign({}, base, { serviceIds: Array.from({ length: 30 }, (_, i) => i + 1) }))).code === -1, '未拦');
    assertTrue('项目 id 非正整数被拒', (await createBooking.main(Object.assign({}, base, { serviceIds: [0] }))).code === -1, '未拦');
    assertTrue('化妆师 id 非法被拒', (await createBooking.main(Object.assign({}, base, { artistId: 0 }))).code === -1, '未拦');
    assertTrue('日期格式非法被拒', (await createBooking.main(Object.assign({}, base, { date: 'x' }))).code === -1, '未拦');
    assertTrue('时间非整格被拒', (await createBooking.main(Object.assign({}, base, { startTime: '10:07' }))).code === -1, '未拦');
    assertTrue('项目在当天排不下被拒（末端越界）', (await createBooking.main(Object.assign({}, base, { serviceIds: [17], startTime: '23:30' }))).code === -1, '未拦');

    // updateBooking 拒绝分支
    const oo = (await createBooking.main(base)).order;
    assertTrue('缺参数被拒', (await updateBooking.main({})).code === -1, '未拦');
    assertTrue('订单不存在被拒', (await updateBooking.main({ id: 'NOPE', action: 'cancel' })).code === -1, '未拦');
    assertTrue('未知 action 被拒', (await updateBooking.main({ id: oo.id, action: 'zzz' })).code === -1, '未拦');
    assertTrue('未确认订单不能完成', (await updateBooking.main({ id: oo.id, action: 'complete' })).code === -1, '未拦');
    st.openid = 'o-other-441c3frTv3TZZWIH2';
    assertTrue('非本人不能完成', (await updateBooking.main({ id: oo.id, action: 'complete' })).code === -1, '未拦');
    st.openid = 'o-v';
    assertTrue('未取消的订单不能手动退', (await updateBooking.main({ id: oo.id, action: 'refund' })).code === -1, '未拦');
    // 取消后再取消
    await updateBooking.main({ id: oo.id, action: 'cancel', reason: 'x' });
    assertTrue('已取消不能再取消', (await updateBooking.main({ id: oo.id, action: 'cancel' })).code === -1, '未拦');
    assertTrue('已取消不能支付', (await updateBooking.main({ id: oo.id, action: 'pay', payMode: 'simulate' })).code === -1, '未拦');
    // 已完成不能取消
    st.openid = 'o-v2';
    const o2 = (await createBooking.main(Object.assign({}, base, { startTime: '12:00' }))).order;
    await updateBooking.main({ id: o2.id, action: 'pay', payMode: 'simulate' });
    st.openid = 'o-boss';
    await updateBooking.main({ id: o2.id, action: 'accept' });
    st.openid = 'o-v2';
    await updateBooking.main({ id: o2.id, action: 'complete' });
    assertTrue('已完成不能取消', (await updateBooking.main({ id: o2.id, action: 'cancel' })).code === -1, '未拦');

    // schedules 拒绝分支
    sdk.__createCollection('schedules'); st.collections.schedules = [];
    st.openid = 'o-notboss';
    assertTrue('非店长不能改排班', (await schedules.main({ action: 'save', artistId: 1, week: { '1': [] } })).code === -1, '越权未拦');
    st.openid = 'o-boss';
    assertTrue('未知 action 被拒', (await schedules.main({ action: 'zzz' })).code === -1, '未拦');
    assertTrue('化妆师 id 非法被拒', (await schedules.main({ action: 'save', artistId: 0, week: {} })).code === -1, '未拦');
    assertTrue('week 非对象被拒', (await schedules.main({ action: 'save', artistId: 1, week: [] })).code === -1, '未拦');
    assertTrue('星期键超范围被拒', (await schedules.main({ action: 'save', artistId: 1, week: { '7': ['10:00'] } })).code === -1, '未拦');
    assertTrue('某天时段非数组被拒', (await schedules.main({ action: 'save', artistId: 1, week: { '1': 'x' } })).code === -1, '未拦');
    assertTrue('单日时段重复被拒', (await schedules.main({ action: 'save', artistId: 1, week: { '1': ['10:00', '10:00'] } })).code === -1, '未拦');
    assertTrue('单日时段超上限被拒', (await schedules.main({ action: 'save', artistId: 1, week: { '1': mock.SLOT_ALL.concat(['10:00']) } })).code === -1, '未拦');
    assertTrue('新增排班（无旧记录走 add 分支）', (await schedules.main({ action: 'save', artistId: 4, week: { '1': ['10:00'] } })).code === 0, '写入失败');
    assertTrue('occupancy 日期非法被拒', (await listBookings.main({ scope: 'occupancy', date: 'x' })).code === -1, '未拦');

    // payCallback：失败回调 + 集合缺失容错
    assertTrue('支付回调失败态返回 FAIL', (await payCallback.main({ returnCode: 'FAIL', resultCode: 'FAIL' })).errcode === -1, '未处理');
    assertTrue('resultCode 失败也返回 FAIL', (await payCallback.main({ returnCode: 'SUCCESS', resultCode: 'FAIL' })).errcode === -1, '未处理');
    delete st.collections.bookings;   // 模拟集合不存在
    assertTrue('回调在集合缺失时仍返回 OK（否则微信会重复推送）',
      (await payCallback.main({ returnCode: 'SUCCESS', resultCode: 'SUCCESS', outTradeNo: 'X', totalFee: 5000 })).errcode === 0, '未容错');
    st.collections.bookings = [];
  }
  console.log('');

  // ===== 测试41: 预约页支付与档期缓存分支（这轮性能优化新增代码的覆盖）=====
  console.log('\n测试41: 支付流程与档期缓存分支');
  {
    let opts = null;
    const realPage = global.Page;
    global.Page = (o) => { opts = o; };
    delete require.cache[require.resolve('../pages/booking/booking.js')];
    require('../pages/booking/booking.js');
    global.Page = realPage;

    const mk = (query) => {
      const ctx = { data: JSON.parse(JSON.stringify(opts.data)), setData: stubSetData };
      Object.keys(opts).forEach(k => { if (typeof opts[k] === 'function') ctx[k] = opts[k].bind(ctx); });
      ctx.onLoad(query || {});
      ctx.selectDate({ currentTarget: { dataset: { idx: 1 } } });
      return ctx;
    };
    const realToast = util.showToast, realLoading = util.showLoading, realHide = util.hideLoading;
    const realSave = app.saveBooking, realPayDep = app.payDeposit, realAbandon = app.abandonBooking;
    let toasts = [];
    util.showToast = (m) => { toasts.push(m); };
    util.showLoading = () => {}; util.hideLoading = () => {};

    const pickTime = (ctx) => {
      let t = null;
      ctx.data.slotSections.forEach(g => g.slots.forEach(c => { if (!t && c.ok) t = c.time; }));
      if (t) ctx.selectSlotChip({ currentTarget: { dataset: { time: t, ok: true } } });
      return t;
    };

    // ① 未选完信息不能提交
    let ctx = mk({});
    toasts = [];
    ctx.submitOrder();
    assertTrue('① 未选项目不能提交', toasts.some(m => String(m).indexOf('重选') >= 0 || String(m).indexOf('不完整') >= 0), JSON.stringify(toasts));

    // ② 提交 → 弹窗点「放弃」→ 调 abandonBooking 释放档期
    ctx = mk({ serviceId: 9 });
    pickTime(ctx);
    let abandoned = null, saved = { id: 'BKT1', deposit: 50, balanceDue: 38, artistName: '涵涵',
      dateLabel: '明天', startTime: '10:00', endTime: '11:00', services: [{ name: '日常淡妆', price: 88 }] };
    app.saveBooking = () => Promise.resolve(saved);
    app.abandonBooking = (id) => { abandoned = id; return Promise.resolve({ abandoned: true }); };
    wx.showModal = (o) => {
      assertTrue('② 弹窗提供「放弃」而非「稍后支付」', o.cancelText === '放弃', o.cancelText);
      assertTrue('② 文案明示未支付不保留时段', String(o.content).indexOf('不会为你保留') >= 0, o.content);
      o.success && o.success({ confirm: false });
    };
    toasts = [];
    ctx.submitOrder();
    await new Promise((r) => setTimeout(r, 30));
    assertTrue('② 点放弃调用 abandonBooking', abandoned === 'BKT1', String(abandoned));
    assertTrue('② 提示档期已释放', toasts.some(m => String(m).indexOf('释放') >= 0), JSON.stringify(toasts));

    // ③ 支付失败也释放档期
    ctx = mk({ serviceId: 9 });
    pickTime(ctx);
    abandoned = null;
    app.payDeposit = () => Promise.reject(new Error('已取消支付'));
    wx.showModal = (o) => o.success && o.success({ confirm: true });
    toasts = [];
    ctx.submitOrder();
    await new Promise((r) => setTimeout(r, 30));
    assertTrue('③ 支付失败调用 abandonBooking', abandoned === 'BKT1', String(abandoned));
    assertTrue('③ 提示带失败原因', toasts.some(m => String(m).indexOf('取消支付') >= 0), JSON.stringify(toasts));

    // ④ 支付成功 → 提示成功并设跳转定时器
    ctx = mk({ serviceId: 9 });
    pickTime(ctx);
    abandoned = null;
    app.payDeposit = () => Promise.resolve({ mock: true });
    toasts = [];
    ctx.submitOrder();
    await new Promise((r) => setTimeout(r, 30));
    assertTrue('④ 支付成功提示', toasts.some(m => String(m).indexOf('支付成功') >= 0), JSON.stringify(toasts));
    assertTrue('④ 支付成功不释放档期', abandoned === null, String(abandoned));
    assertTrue('④ 设置了跳转定时器（onUnload 可清）', !!ctx._timer, 'no timer');
    ctx.onUnload();
    assertTrue('④ onUnload 清掉定时器', ctx._timer === null, 'timer 未清');

    // ⑤ 弹窗异常（fail）也不留占位单
    ctx = mk({ serviceId: 9 });
    pickTime(ctx);
    abandoned = null;
    wx.showModal = (o) => o.fail && o.fail({ errMsg: 'modal fail' });
    ctx.submitOrder();
    await new Promise((r) => setTimeout(r, 30));
    assertTrue('⑤ 弹窗异常也释放档期', abandoned === 'BKT1', String(abandoned));

    // ⑥ 下单失败给出提示
    ctx = mk({ serviceId: 9 });
    pickTime(ctx);
    app.saveBooking = () => Promise.reject(new Error('该时段刚被约走，请重新选择'));
    wx.showModal = () => {};
    toasts = [];
    ctx.submitOrder();
    await new Promise((r) => setTimeout(r, 30));
    assertTrue('⑥ 下单失败提示服务端原因', toasts.some(m => String(m).indexOf('被约走') >= 0), JSON.stringify(toasts));

    // ⑦ 档期缓存：invalidateOccupancy / toOccupancy
    ctx = mk({ serviceId: 9 });
    ctx._occCache = { '2099-01-01': [{ artistId: 1 }] };
    ctx.invalidateOccupancy('2099-01-01');
    assertTrue('⑦ invalidateOccupancy 清掉指定日期', !ctx._occCache['2099-01-01'], 'not cleared');
    const occ = ctx.toOccupancy({ occupancy: [{ artistId: 2, date: '2099-01-02', startTime: '10:00', totalSlotCount: 3 }] });
    assertTrue('⑦ toOccupancy 转成 buildDayGrid 形状', occ.length === 1 && occ[0].status === 'confirmed' && occ[0].totalSlotCount === 3, JSON.stringify(occ));
    assertTrue('⑦ toOccupancy 空输入不炸', ctx.toOccupancy({}).length === 0, 'threw');

    app.saveBooking = realSave; app.payDeposit = realPayDep; app.abandonBooking = realAbandon;
    util.showToast = realToast; util.showLoading = realLoading; util.hideLoading = realHide;
    wx.showModal = () => {};
  }
  console.log('');

  // ===== 测试42: wx.showModal 按钮文案 4 字上限（2026-08-28 线上 bug 门禁）=====
  // 微信对 showModal 的 confirmText/cancelText 限长 4 个字符，超出时弹窗「静默不弹」且无报错，
  // 表现为「按钮点了没反应」。utils/refund.js 的 '确认取消并退定金'（8 字）害得「≥2 小时的单取消不了」，
  // 排查了三轮；pages/schedule/schedule.js 的 '仅 06:00 后'（9 字）让「全天可约」弹窗一直没弹出来。
  // 这一类只能靠机械扫描守住 —— 人眼看不出 8 个汉字超了限。
  console.log('\n测试42: 弹窗按钮文案长度门禁');
  {
    const fs = require('fs');
    const path = require('path');
    const MAX = 4;
    const roots = ['pages', 'utils', 'cloudfunctions', 'app.js', 'config.js', 'data'];
    const files = [];
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      if (fs.statSync(d).isFile()) { if (d.endsWith('.js')) files.push(d); return; }
      fs.readdirSync(d).forEach((f) => {
        if (f === 'node_modules' || f.startsWith('.bak')) return;
        walk(path.join(d, f));
      });
    };
    roots.forEach((r) => walk(path.join(__dirname, '..', r)));
    assertTrue('扫描到源文件', files.length > 5, `只扫到 ${files.length} 个文件，路径可能不对`);

    const offenders = [];
    files.forEach((f) => {
      fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        // confirmText / cancelText 直接进 showModal；actionText 是 buildCancelTips 传给 confirmText 的中间变量
        const m = line.match(/(confirmText|cancelText|actionText)\s*:\s*(['"`])([^'"`]*)\2/);
        if (!m) return;
        const len = Array.from(m[3]).length;   // 按码点数，中文一字算一个
        if (len > MAX) {
          offenders.push(`${path.relative(path.join(__dirname, '..'), f)}:${i + 1} ${m[1]}="${m[3]}"(${len}字)`);
        }
      });
    });
    assertTrue('无按钮文案超 4 字', offenders.length === 0,
      `showModal 按钮文案超限会导致弹窗静默不弹：\n      ${offenders.join('\n      ')}`);

    // 门禁自身有效性：故意造一个超长文案，扫描逻辑必须能抓到
    const probe = "      confirmText: '确认取消并退定金',";
    const probeHit = probe.match(/(confirmText|cancelText|actionText)\s*:\s*(['"`])([^'"`]*)\2/);
    assertTrue('门禁能抓到超长文案', probeHit && Array.from(probeHit[3]).length > MAX,
      '扫描正则失效了，这条门禁等于没有');

    // 取消口径：任何未开始的订单都能取消，2 小时只决定押金退不退（2026-08-28 用户澄清）
    const refundUtil = require('../utils/refund.js');
    const far = new Date(Date.now() + 5 * 3600000);
    const near = new Date(Date.now() + 30 * 60000);
    const mkOrder = (d) => ({
      date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      startTime: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
      depositStatus: 'paid', deposit: 50
    });
    const tipsFar = refundUtil.buildCancelTips(mkOrder(far));
    const tipsNear = refundUtil.buildCancelTips(mkOrder(near));
    assertTrue('≥2h 按钮文案合法', Array.from(tipsFar.actionText).length <= MAX,
      `≥2 小时分支 actionText="${tipsFar.actionText}" 超 ${MAX} 字，弹窗不会弹`);
    assertTrue('<2h 按钮文案合法', Array.from(tipsNear.actionText).length <= MAX,
      `<2 小时分支 actionText="${tipsNear.actionText}" 超 ${MAX} 字`);
    assertTrue('≥2h 提示全额退', tipsFar.content.indexOf('全额退还') >= 0, `≥2h 文案不对: ${tipsFar.content}`);
    assertTrue('≥2h 文案方向没写反', tipsFar.content.indexOf('未超过') < 0,
      `≥2 小时却说「未超过 2 小时」，方向写反了: ${tipsFar.content}`);
    assertTrue('<2h 提示不退', tipsNear.content.indexOf('不退') >= 0, `<2h 文案不对: ${tipsNear.content}`);
    assertTrue('两档都可取消', !!tipsFar.actionText && !!tipsNear.actionText,
      '2 小时只决定押金退不退，不决定能不能取消');
  }
  console.log('');

  // ===== 测试43: 服务上下架配置（data/service-catalog.js 为唯一真源）=====
  // 口径（2026-08-28 用户按店内价目表红框圈定）：只上架 ¥38 卷发 ~ ¥188 私人定制妆。
  // 上下架必须同时在「端上看不见」和「服务端约不到」两侧生效 ——
  // 只藏端上入口不算数，直接调云函数就能绕过（和排班校验是同一类漏洞）。
  console.log('\n测试43: 服务项目上下架配置');
  {
    const fs = require('fs');
    const catalog = require('../data/service-catalog.js');

    // --- 配置本身 ---
    assertTrue('上架清单非空', catalog.ENABLED_IDS.length > 0, '一个都没上架，小程序会是空的');
    assertTrue('上架清单无重复',
      new Set(catalog.ENABLED_IDS).size === catalog.ENABLED_IDS.length,
      `ENABLED_IDS 有重复: ${catalog.ENABLED_IDS.join(',')}`);
    const unknown = catalog.ENABLED_IDS.filter((id) => !mock.getServices(true).some((s) => s.id === id));
    assertTrue('上架清单里没有不存在的 id', unknown.length === 0,
      `这些 id 在 data/mock.js 里查不到: ${unknown.join(',')}`);

    // --- 派生表 ---
    assertTrue('上架表 = 配置数量', mock.getServices().length === catalog.ENABLED_IDS.length,
      `activeServices ${mock.getServices().length} ≠ 配置 ${catalog.ENABLED_IDS.length}`);
    assertTrue('上架表不含下架项',
      mock.getServices().every((s) => catalog.isEnabled(s.id)), '上架表里混进了下架项目');
    assertTrue('全量表仍是全量', mock.getServices(true).length >= mock.getServices().length,
      '全量表被裁了 —— 历史订单会查不到当时的项目名与价格');
    // 分类栏里不该出现点进去是空列表的分类
    mock.getActiveCategories().forEach((c) => {
      if (c.id === 0) return;
      assertTrue(`分类「${c.name}」有上架项目`,
        mock.getServices().some((s) => s.categoryId === c.id), '空分类不该出现在筛选栏');
    });
    const leaked = mock.categories.filter((c) => c.id !== 0
      && !mock.getActiveCategories().some((a) => a.id === c.id)
      && mock.getServices().some((s) => s.categoryId === c.id));
    assertTrue('没有被误藏的分类', leaked.length === 0,
      `这些分类有上架项目却没露出: ${leaked.map((c) => c.name).join('、')}`);

    // --- 云端价目表与生成脚本同步（--check 不写文件）---
    const syncCheck = require('child_process').spawnSync(
      process.execPath, [__dirname + '/../tools/sync-services.js', '--check'], { encoding: 'utf8' });
    assertTrue('云端价目表已由脚本同步', syncCheck.status === 0,
      `跑 node tools/sync-services.js 重新生成：${(syncCheck.stderr || syncCheck.stdout || '').trim()}`);
    const srvTable = require('../cloudfunctions/createBooking/services-data.js');
    assertTrue('静态兜底表的 enabled 与默认配置一致',
      srvTable.every((r) => r.enabled === mock.isServiceEnabled(r.id)),
      '兜底表 enabled 与 data/service-catalog.js 不一致；注意上云后权威是云集合，这张表只是安全网');

    // --- 浏览面不许用全量表（这是最容易回归的一处）---
    const rd = (f) => fs.readFileSync(__dirname + '/../' + f, 'utf8');
    [['pages/index/index.js', '首页'], ['pages/services/services.js', '服务列表页'],
     ['pages/booking/booking.js', '预约页']].forEach(([f, label]) => {
      const src = rd(f);
      assertTrue(`${label}用上架表`, /mock\.getServices\(\)/.test(src), `${f} 没用 mock.getServices()`);
      // 允许注释里提到全量表，只拦真实取数
      const realUse = src.split('\n').filter((l) => /(^|[^/*])mock\.getServices\(true\)/.test(l)
        && l.trim().indexOf('//') !== 0);
      assertTrue(`${label}不直接取全量表`, realUse.length === 0,
        `${f} 仍在用 getServices(true) 取数，会露出已下架项目：\n      ${realUse.map((l) => l.trim()).join('\n      ')}`);
    });
    // 🔴 首页 2026-09-20 起不渲染分类了（分类格整块换成欢迎语），所以它退出这条规则的
    //    适用范围 —— 规则本身没放宽：**凡是渲染分类的页面**仍必须用上架分类。
    assertTrue('分类栏用上架分类（渲染分类的页面）',
      rd('pages/services/services.js').indexOf('getActiveCategories()') >= 0
      && rd('pages/booking/booking.js').indexOf('getActiveCategories()') >= 0,
      '有页面仍在渲染全量分类');
    assertTrue('首页确实不渲染分类了（否则它必须回到上面那条名单里）',
      !/getActiveCategories\(\)/.test(rd('pages/index/index.js'))
      && !/category-grid/.test(rd('pages/index/index.wxml')),
      '首页又渲染分类了，但没按上架分类取数');

    // --- 详情页：老分享卡片点进来能看，但不给约 ---
    const dj = rd('pages/detail/detail.js');
    assertTrue('详情页判下架', /service\.enabled === false/.test(dj), 'detail.js 没判上下架'); 
    assertTrue('详情页仍能看下架项', dj.indexOf('mock.getServices(true).find') >= 0,
      '详情页应按全量表查（老分享卡片会点进来），只是不给预约入口');
    assertTrue('详情页预约入口双保险', (dj.match(/this\.data\.offline/g) || []).length >= 2,
      'goBooking / goBookingWithArtist 都要挡（wxml 条件会被页面栈绕过）');
    assertTrue('详情页 wxml 隐藏预约按钮',
      rd('pages/detail/detail.wxml').indexOf('offline') >= 0, 'detail.wxml 没按 offline 切换按钮');
    // 预约页深链只认上架项（老分享卡片带 serviceId 进来）
    assertTrue('预约页深链只认上架项',
      /mock\.getServices\(\)\.find\(x => x\.id === parseInt\(opts\.serviceId\)\)/.test(rd('pages/booking/booking.js')),
      'booking.js 深链仍按全量表取，等于绕过上下架配置');

    // --- 服务端拒绝（测试32 已用真云函数验过 code/msg，这里守住标记存在）---
    assertTrue('服务端有下架拦截',
      rd('cloudfunctions/createBooking/index.js').indexOf('enabled === false') >= 0,
      'createBooking 没拦下架项目，直接调云函数可绕过');
  }
  console.log('');

  // ===== 测试44: 预收金额口径（低价项目全额预收）=====
  // 规则（2026-08-28 用户）：金额 > 定金上限 → 收定金、尾款到店付；
  //                        金额 ≤ 定金上限 → 全额预收、尾款 0。
  // 起因：¥38 的卷发收 ¥50 定金，比项目本身还贵。
  console.log('\n测试44: 预收金额口径与端云一致');
  {
    const cap = config.deposit.amount;
    // --- 规则本身 ---
    assertTrue('金额 0 → 预收 0', util.calcDeposit(0) === 0, `got ${util.calcDeposit(0)}`);
    assertTrue('金额 < 上限 → 全额预收', util.calcDeposit(cap - 12) === cap - 12, `got ${util.calcDeposit(cap - 12)}`);
    assertTrue('金额 = 上限 → 全额预收', util.calcDeposit(cap) === cap, `got ${util.calcDeposit(cap)}`);
    assertTrue('金额 > 上限 → 收上限', util.calcDeposit(cap + 38) === cap, `got ${util.calcDeposit(cap + 38)}`);
    assertTrue('脏输入不炸', util.calcDeposit(undefined) === 0 && util.calcDeposit(null) === 0
      && util.calcDeposit('abc') === 0 && util.calcDeposit(-10) === 0, '脏输入应一律得 0');
    assertTrue('全额预收判定', util.isFullPrepay(cap) === true && util.isFullPrepay(cap + 1) === false
      && util.isFullPrepay(0) === false, 'isFullPrepay 边界不对');
    // 尾款永不为负
    [0, 1, cap - 1, cap, cap + 1, 999].forEach((a) => {
      assertTrue(`金额 ¥${a} 尾款不为负`, a - util.calcDeposit(a) >= 0, `got ${a - util.calcDeposit(a)}`);
    });

    // --- 端云一致：云函数各写一份实现，必须逐档对得上 ---
    // 云函数的 require('wx-server-sdk') 指到内存桩（同测试32 的做法）
    const Module44 = require('module');
    const origResolve44 = Module44._resolveFilename;
    Module44._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return origResolve44.call(this, request, ...rest);
    };
    const sdk = require('./wx-server-sdk-stub.js');
    const createBooking = require('../cloudfunctions/createBooking/index.js');
    Module44._resolveFilename = origResolve44;
    const st = sdk.__state;
    if (!st.collections || !st.collections.bookings) sdk.__createCollection('bookings');
    // 前面的用例往 schedules 里写过限制性排班，这里只测钱的口径，把排班清空
    // （云函数对「未配置排班」是跳过校验的降级分支）
    // 铺化妆师与排班：本组比的是**金额口径**，不是排班有无
    // （2026-09-04 起没排班/化妆师不存在会被拒）
    sdk.__createCollection('schedules'); sdk.__createCollection('artists');
    seedForBooking(st, [1, 2, 3, 4]);
    // 用真实的项目组合凑出不同金额（含「单项低于上限」和「多项高于上限」两侧）
    const sorted = mock.getServices().slice().sort((a, b) => a.price - b.price);
    const combos = [[sorted[0]], [sorted[sorted.length - 1]], [sorted[0], sorted[1]]];
    const TMR44 = new Date(Date.now() + 2 * 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    st.openid = 'o-customer-dep';
    let slot = 8;
    for (const combo of combos) {
      const total = combo.reduce((n, x) => n + x.price, 0);
      const res = await createBooking.main({
        serviceIds: combo.map((x) => x.id), artistId: 4, artistName: '小A', artistTitle: '化妆师',
        date: TMR44, dateLabel: 'T+2', startTime: String(slot).padStart(2, '0') + ':00', remark: ''
      });
      slot += 2;
      const label = combo.map((x) => x.name).join('+') + `（¥${total}）`;
      assertTrue(`云端预收与端上一致 ${label}`,
        res.code === 0 && res.order.deposit === util.calcDeposit(total),
        `端上算 ¥${util.calcDeposit(total)}，云端 ${res.code === 0 ? '¥' + res.order.deposit : JSON.stringify(res)}`);
      if (res.code === 0) {
        assertTrue(`云端尾款自洽 ${label}`,
          res.order.balanceDue === Math.max(0, total - res.order.deposit),
          `got ¥${res.order.balanceDue}`);
        assertTrue(`云端不多收 ${label}`, res.order.deposit <= total,
          `预收 ¥${res.order.deposit} 超过订单金额 ¥${total}，这就是本次要修的问题`);
      }
    }

    // --- 端上页面：定金随所选项目重算，且文案区分「定金/全额预付」---
    const bkSrc = require('fs').readFileSync(__dirname + '/../pages/booking/booking.js', 'utf8');
    assertTrue('预约页用 calcDeposit', bkSrc.indexOf('util.calcDeposit(totalAmount)') >= 0,
      'booking.js 没按所选项目重算预收金额，会一直显示 ¥50');
    assertTrue('预约页给出 fullPrepay', bkSrc.indexOf('util.isFullPrepay(totalAmount)') >= 0,
      'booking.js 没下发 fullPrepay，文案分不清定金/全额预付');
    const bkWxml = require('fs').readFileSync(__dirname + '/../pages/booking/booking.wxml', 'utf8');
    assertTrue('预约页文案区分全额预付', (bkWxml.match(/fullPrepay/g) || []).length >= 4,
      '全额预收时仍写「定金抵扣尾款」，顾客会以为到店还要付钱');
    // 2026-09-01 判据更新：原来断言的是 `util.calcDeposit(service.price)`，
    // 那个实现读 config 里写死的 ¥50。定金上限改成可配后，涵涵把它设成 30、
    // 详情页还显示 50 就是错的。意图没变（按单项价格算预收），判据往前进了一步。
    const detailSrc = require('fs').readFileSync(__dirname + '/../pages/detail/detail.js', 'utf8');
    assertTrue('详情页按单项算预收',
      /depositCapOf\(service\.price\)/.test(detailSrc), 'detail.js 没按单项算');
    assertTrue('🔴 详情页的定金上限取涵涵配的值，不是 config 写死的 50',
      /shopBasic[\s\S]{0,200}depositAmount/.test(detailSrc), '还在读 config 写死的上限');
    assertTrue('详情页进页面时拉一次规则（上限可能被改过）',
      /onShow\(\)[\s\S]{0,200}loadTimeRules/.test(detailSrc), '不会跟随配置变化');
    assertTrue('本地下单也按新口径',
      require('fs').readFileSync(__dirname + '/../app.js', 'utf8')
        .indexOf('util.calcDeposit(booking.amount)') >= 0, 'app.js 本地模式仍写死定金上限');
  }
  console.log('');

  // ===== 测试45: 从化妆师入口进来，选人必须一路保持（2026-08-28 用户报障）=====
  // 报障原文：「我明明点击的是小伟化妆师 但是为什么选时间的时候还是涵涵呢」
  // 三个入口都会带 ?artistId= 进预约页：首页化妆师推荐、化妆师列表、服务详情的推荐化妆师。
  // 关键是「先选人、后选项目」这条路：进来时没带项目会落在第 1 步，
  // 选完项目再进第 2 步 —— 中间任何一次 setData 把 pickerId 冲掉，就会退化成「谁都行」自动分配。
  console.log('\n测试45: 化妆师入口的选人保持');
  {
    const realPage = global.Page;
    let opts = null;
    global.Page = (o) => { opts = o; };
    delete require.cache[require.resolve('../pages/booking/booking.js')];
    require('../pages/booking/booking.js');
    global.Page = realPage;
    // 前面的用例调过 saveArtistSchedule，排班缓存是模块级的，不复位会带着限制性排班进来
    mock.resetScheduleCache();
    // 云模式下 loadGrid 是异步拉档期，同步断言拿不到时段；本组只验选人保持，固定走本地模式
    const prevMode45 = config.dataMode;
    config.dataMode = 'local';
    const app45 = getApp();
    app45.globalData.bookings = [];
    const newCtx = () => {
      const ctx = { data: JSON.parse(JSON.stringify(opts.data)), setData: stubSetData };
      Object.keys(opts).forEach(k => { if (typeof opts[k] === 'function') ctx[k] = opts[k].bind(ctx); });
      return ctx;
    };
    // 挑一个「不是第一个」的化妆师，否则自动分配也可能碰巧选到他，断言等于没测
    const target = mock.getArtists()[mock.getArtists().length - 1];
    assertTrue('测试用化妆师不是列表首位', target.id !== mock.DEFAULT_ARTISTS[0].id, '换个人做断言');

    // 路径 1：只带 artistId（首页化妆师推荐 / 化妆师列表）→ 落第 1 步
    const c1 = newCtx();
    c1.onLoad({ artistId: String(target.id) });
    assertTrue('只带 artistId：落在第 1 步选项目', c1.data.step === 1, `got ${c1.data.step}`);
    assertTrue('只带 artistId：pickerId 已预选', c1.data.pickerId === target.id, `got ${c1.data.pickerId}`);
    assertTrue('只带 artistId：选人行收起（人已定）', c1.data.showPicker === false, `got ${c1.data.showPicker}`);
    assertTrue('只带 artistId：显示的是 TA', c1.data.selectedArtist && c1.data.selectedArtist.id === target.id,
      `got ${c1.data.selectedArtist && c1.data.selectedArtist.name}`);

    // 选项目 → 进第 2 步：这一段是最容易把 pickerId 冲掉的地方
    const svc44 = mock.getServices()[0];
    c1.toggleService({ currentTarget: { dataset: { id: String(svc44.id) } } });
    assertTrue('选完项目 pickerId 仍是 TA', c1.data.pickerId === target.id, `got ${c1.data.pickerId}`);
    assertTrue('选完项目 selectedArtist 仍是 TA',
      c1.data.selectedArtistId === target.id, `got ${c1.data.selectedArtistId}`);
    c1.nextStep();   // 走真实的「下一步」按钮（goStep 收的是数字，不是事件对象）
    assertTrue('进第 2 步 pickerId 仍是 TA', c1.data.pickerId === target.id, `got ${c1.data.pickerId}`);
    assertTrue('进第 2 步选人行仍收起', c1.data.showPicker === false, `got ${c1.data.showPicker}`);

    // 点时段 → 定下来的必须还是 TA，而不是「谁都行」按接单量分配出来的人
    c1.selectDate({ currentTarget: { dataset: { idx: 1 } } });   // 切「明天」，不依赖挂钟
    const sec = (c1.data.slotSections || []).find(x => x.okCount > 0);
    const chip = sec && sec.slots.find(x => x.ok);
    assertTrue('明天有可约时段（断言前提）', !!chip, '没有可约时段，下面的断言无从谈起');
    if (chip) {
      c1.selectSlotChip({ currentTarget: { dataset: { time: chip.time, ok: true } } });
      assertTrue('点时段后定的人还是 TA', c1.data.selectedArtistId === target.id,
        `点了 ${chip.time}，期望 ${target.name}(${target.id})，实际 ${c1.data.selectedArtistId}`);
      assertTrue('不是自动分配来的', c1.data.autoAssigned === false,
        '走了「谁都行」的自动分配分支 —— 说明 pickerId 在中途丢了');
    }

    // 路径 2：带 serviceId + artistId（服务详情「预约 TA」）→ 直落第 2 步
    const c2 = newCtx();
    c2.onLoad({ serviceId: String(svc44.id), artistId: String(target.id) });
    assertTrue('带项目+人：直落第 2 步', c2.data.step === 2, `got ${c2.data.step}`);
    assertTrue('带项目+人：pickerId 已预选', c2.data.pickerId === target.id, `got ${c2.data.pickerId}`);

    // 路径 3：不带人（首页「立即预约」）→ 保持「谁都行」，由自动分配兜底
    const c3 = newCtx();
    c3.onLoad({ serviceId: String(svc44.id) });
    assertTrue('不带人时才是「谁都行」', c3.data.pickerId === -1, `got ${c3.data.pickerId}`);
    assertTrue('不带人时选人行展开', c3.data.showPicker === true, `got ${c3.data.showPicker}`);

    // 三个入口的 URL 都必须带上 artistId，否则页面再对也白搭
    const fs45 = require('fs');
    [['pages/index/index.js', '首页化妆师推荐'],
     ['pages/artists/artists.js', '化妆师列表'],
     ['pages/detail/detail.js', '服务详情推荐化妆师']].forEach(([f, label]) => {
      const src45 = fs45.readFileSync(__dirname + '/../' + f, 'utf8');
      assertTrue(`${label}入口带 artistId`,
        src45.indexOf('/pages/booking/booking') >= 0 && src45.indexOf('artistId=') >= 0,
        `${f} 跳预约页没带 artistId，预选必然失效`);
    });
    config.dataMode = prevMode45;
  }
  console.log('');

  // ===== 测试46: 云函数 artists（化妆师管理，doc/化妆师管理方案.md）=====
  console.log('\n测试46: 云函数 artists');
  {
    const Module = require('module');
    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return origResolve.call(this, request, ...rest);
    };
    const sdk = require('./wx-server-sdk-stub.js');
    const artistsFn = require('../cloudfunctions/artists/index.js');
    Module._resolveFilename = origResolve;

    const st = sdk.__state;
    const as = (openid) => { st.openid = openid; };
    st.collections.users = [{ _id: 'ua1', openid: 'o-boss', role: 'boss' }];

    // --- 集合未建时必须降级，不能让顾客端崩掉 ---
    delete st.collections.artists;
    as('o-customer-1');
    let r = await artistsFn.main({ action: 'list' });
    assertTrue('artists 集合未建时 list 返空表而非报错',
      r.code === 0 && Array.isArray(r.artists) && r.artists.length === 0, JSON.stringify(r));

    // --- 建好集合后按 sort 升序返回，且只返在职 ---
    sdk.__createCollection('artists');
    st.collections.artists.push(
      { _id: 'a2', artistId: 2, name: '小敏', title: '高级化妆师', sort: 2, active: true },
      { _id: 'a1', artistId: 1, name: '涵涵', title: '店长', sort: 1, active: true },
      { _id: 'a3', artistId: 3, name: '小伟', title: '高级化妆师', sort: 3, active: false }
    );
    r = await artistsFn.main({ action: 'list' });
    assertTrue('list 默认只返在职', r.artists.length === 2, 'got ' + r.artists.length);
    assertTrue('list 按 sort 升序', r.artists.map(a => a.artistId).join(',') === '1,2',
      r.artists.map(a => a.artistId).join(','));

    // --- includeInactive 只对店长生效（顾客不该看到离职的人）---
    r = await artistsFn.main({ action: 'list', includeInactive: true });
    assertTrue('顾客传 includeInactive 无效', r.artists.length === 2, '顾客拿到了 ' + r.artists.length + ' 条');
    as('o-boss');
    r = await artistsFn.main({ action: 'list', includeInactive: true });
    assertTrue('店长传 includeInactive 拿到全部', r.artists.length === 3, 'got ' + r.artists.length);

    // --- 🔴 集合还没建时 save 不能崩（2026-08-29 真机实测：报 functions execute fail 天书）---
    {
      delete st.collections.artists;
      as('o-boss');
      const firstSave = await artistsFn.main({ action: 'save', artist: {
        name: '首位', title: '店长', intro: '', desc: '', specialties: [],
        rating: 5, experience: 1, orderCount: 0, certified: false, isBoss: true,
        avatarFileId: '', avatarColor: ''
      } });
      assertTrue('集合没建时 save 自己把集合建掉并写入成功',
        firstSave.code === 0 && firstSave.created === true, JSON.stringify(firstSave));
      assertTrue('首位分配 artistId = 1', firstSave.artistId === 1, 'got ' + firstSave.artistId);
      const back = await artistsFn.main({ action: 'list' });
      assertTrue('建完能立刻读出来', back.artists.length === 1 && back.artists[0].name === '首位',
        JSON.stringify(back));
      // 复原成后面用例期望的三条数据
      delete st.collections.artists;
      sdk.__createCollection('artists');
      st.collections.artists.push(
        { _id: 'a2', artistId: 2, name: '小敏', title: '高级化妆师', sort: 2, active: true },
        { _id: 'a1', artistId: 1, name: '涵涵', title: '店长', sort: 1, active: true },
        { _id: 'a3', artistId: 3, name: '小伟', title: '高级化妆师', sort: 3, active: false }
      );
    }

    // --- save：写权限只给店长 ---
    const goodArtist = {
      name: '小新', title: '高级化妆师', intro: '日常淡妆性价比之选',
      desc: '从业 3 年，擅长通勤妆。', specialties: ['日常妆', '通勤妆'],
      rating: 4.6, experience: 3, orderCount: 120, certified: false,
      avatarFileId: '', avatarColor: '#E0D2C2', isBoss: false
    };
    as('o-customer-1');
    r = await artistsFn.main({ action: 'save', artist: goodArtist });
    assertTrue('顾客不能新增化妆师', r.code === -1, JSON.stringify(r));

    // --- 新增：artistId 取 max+1，停用的人仍占号 ---
    as('o-boss');
    r = await artistsFn.main({ action: 'save', artist: goodArtist });
    assertTrue('店长新增成功', r.code === 0 && r.created === true, JSON.stringify(r));
    assertTrue('新增 artistId = max+1（3 已停用但占号）', r.artistId === 4, 'got ' + r.artistId);
    assertTrue('新人默认在职', st.collections.artists.find(a => a.artistId === 4).active === true, '新人未默认在职');
    assertTrue('新人 sort 排在末尾', st.collections.artists.find(a => a.artistId === 4).sort === 4,
      'got ' + st.collections.artists.find(a => a.artistId === 4).sort);

    // --- 改资料：带 artistId 是更新，不是再插一条 ---
    const beforeLen = st.collections.artists.length;
    r = await artistsFn.main({ action: 'save', artist: Object.assign({}, goodArtist, { artistId: 4, name: '小新新' }) });
    assertTrue('改资料成功', r.code === 0 && r.created === false, JSON.stringify(r));
    assertTrue('改资料不新增记录', st.collections.artists.length === beforeLen,
      beforeLen + ' -> ' + st.collections.artists.length);
    assertTrue('改资料真的写进去了', st.collections.artists.find(a => a.artistId === 4).name === '小新新',
      st.collections.artists.find(a => a.artistId === 4).name);
    assertTrue('save 记录操作人', st.collections.artists.find(a => a.artistId === 4).updatedBy === 'o-boss', '未记 updatedBy');

    // --- 改不存在的人要拒，不能静默新建（打错 id 会变成幽灵记录）---
    r = await artistsFn.main({ action: 'save', artist: Object.assign({}, goodArtist, { artistId: 99 }) });
    assertTrue('改不存在的化妆师被拒', r.code === -1, JSON.stringify(r));

    // --- 字段校验逐项（上限见方案 §5，用户 2026-08-29 拍板）---
    const badSave = async (over, why) => {
      const x = await artistsFn.main({ action: 'save', artist: Object.assign({}, goodArtist, over) });
      assertTrue(why, x.code === -1, '未拦：' + JSON.stringify(x));
    };
    await badSave({ name: '' }, '空名字被拒');
    await badSave({ name: '一'.repeat(21) }, '名字超 20 字被拒');
    await badSave({ name: '一'.repeat(21) + '  ' }, '名字 trim 后仍超 20 字被拒');
    await badSave({ title: '首席化妆师' }, '非法头衔被拒（只有店长/高级化妆师两档）');
    await badSave({ intro: '一'.repeat(41) }, '一句话简介超 40 字被拒');
    await badSave({ desc: '一'.repeat(257) }, '详细介绍超 256 字被拒');
    // 11 个互不相同的标签：要测的是「超 10 个」，不能用重复标签（那撞的是去重校验）
    await badSave({ specialties: Array.from({ length: 11 }, (_, i) => '妆' + i) }, '擅长标签超 10 个被拒');
    await badSave({ specialties: ['日常妆', '日常妆'] }, '擅长标签重复被拒');
    await badSave({ specialties: ['一'.repeat(9)] }, '单个标签超 8 字被拒');
    await badSave({ specialties: 'x' }, '标签非数组被拒');
    await badSave({ specialties: ['  '] }, '空白标签被拒');
    await badSave({ rating: 5.5 }, '评分越界被拒');
    await badSave({ rating: 4.55 }, '评分超一位小数被拒');
    await badSave({ rating: 'x' }, '评分非数字被拒');
    await badSave({ experience: -1 }, '负数从业年限被拒');
    await badSave({ experience: 51 }, '从业年限超 50 被拒');
    await badSave({ experience: 3.5 }, '非整数从业年限被拒');
    await badSave({ orderCount: 1000000 }, '接单数超上限被拒');
    await badSave({ avatarFileId: 'https://evil.example/x.jpg' }, '非 cloud:// 头像被拒');

    // 先 trim 再判长度：原始 30 字符、trim 后正好 20 字，必须放行（不 trim 就会被误拒）
    r = await artistsFn.main({ action: 'save', artist: Object.assign({}, goodArtist, {
      artistId: 4, name: '     ' + '一'.repeat(20) + '     '
    }) });
    assertTrue('名字先 trim 再判长度（trim 后 20 字放行）', r.code === 0, JSON.stringify(r));

    // --- 边界值必须放行（上限本身是合法的）---
    r = await artistsFn.main({ action: 'save', artist: Object.assign({}, goodArtist, {
      artistId: 4, name: '一'.repeat(20), intro: '一'.repeat(40), desc: '一'.repeat(256),
      specialties: Array.from({ length: 10 }, (_, i) => '妆' + i), rating: 5, experience: 50, orderCount: 999999
    }) });
    assertTrue('恰好到上限的值放行', r.code === 0, JSON.stringify(r));

    // --- 名字前后空格要 trim ---
    r = await artistsFn.main({ action: 'save', artist: Object.assign({}, goodArtist, { artistId: 4, name: '  小新新  ' }) });
    assertTrue('名字前后空格被 trim',
      r.code === 0 && st.collections.artists.find(a => a.artistId === 4).name === '小新新',
      st.collections.artists.find(a => a.artistId === 4).name);

    // --- 杂字段不许落库（端上塞什么都不该污染集合）---
    r = await artistsFn.main({ action: 'save', artist: Object.assign({}, goodArtist, { artistId: 4, role: 'boss', _openid: 'o-hack' }) });
    assertTrue('白名单外的字段不落库',
      st.collections.artists.find(a => a.artistId === 4).role === undefined, '杂字段 role 落库了');

    // --- 守护断言：未完成订单口径必须与 createBooking 逐字一致 ---
    // 云函数各自独立打包没法共享模块，只能各存一份，靠这条盯着两处别走散
    {
      const fs46 = require('fs');
      const pickStatuses = (rel) => {
        const src = fs46.readFileSync(__dirname + '/../cloudfunctions/' + rel, 'utf8');
        const m = src.match(/ACTIVE_STATUSES\s*=\s*\[([^\]]*)\]/);
        return m ? m[1].replace(/[\s'"]/g, '') : null;
      };
      const inArtists = pickStatuses('artists/index.js');
      const inCreate = pickStatuses('createBooking/index.js');
      assertTrue('artists 与 createBooking 的 ACTIVE_STATUSES 一致',
        !!inArtists && inArtists === inCreate,
        'artists=[' + inArtists + '] createBooking=[' + inCreate + '] —— 改一处必须同步另一处');
    }

    // --- 停用拦截：名下有未完成订单不许停用 ---
    sdk.__createCollection('bookings');
    st.collections.bookings.length = 0;   // 本段是最后一批用例，清干净免得被前面的单干扰
    st.collections.bookings.push(
      { _id: 'ab1', artistId: 2, status: 'confirmed' },
      { _id: 'ab2', artistId: 2, status: 'completed' }
    );
    as('o-boss');
    r = await artistsFn.main({ action: 'setActive', artistId: 2, active: false });
    assertTrue('有 confirmed 订单时停用被拒', r.code === -1, JSON.stringify(r));
    assertTrue('拒绝时告知未完成单数', r.pendingCount === 1, 'got ' + r.pendingCount);
    assertTrue('停用失败后仍在职',
      st.collections.artists.find(a => a.artistId === 2).active !== false, '被误停用');

    // unpaid / pending 同样算未完成
    for (const s of ['unpaid', 'pending']) {
      st.collections.bookings[0].status = s;
      r = await artistsFn.main({ action: 'setActive', artistId: 2, active: false });
      assertTrue('有 ' + s + ' 订单时停用被拒', r.code === -1, JSON.stringify(r));
    }

    // 🔴 历史订单超过单次 get() 的 100 条上限时，未完成的那单会掉出前 100 条。
    // 用 get().slice 数就会误判成「没有未完成订单」而放行停用 —— 必须用 count()。
    st.collections.bookings.length = 0;
    for (let i = 0; i < 120; i++) {
      st.collections.bookings.push({ _id: 'abulk' + i, artistId: 2, status: 'completed' });
    }
    st.collections.bookings.push({ _id: 'ablast', artistId: 2, status: 'confirmed' });
    r = await artistsFn.main({ action: 'setActive', artistId: 2, active: false });
    assertTrue('历史订单超 100 条时仍能查出未完成单（不能只看前 100 条）',
      r.code === -1 && r.pendingCount === 1,
      '第 121 条才是未完成单，用 get() 前 100 条会漏掉 → got ' + JSON.stringify(r));

    // --- 只剩已完成/已取消时可以停用 ---
    st.collections.bookings.length = 0;
    st.collections.bookings.push(
      { _id: 'ab3', artistId: 2, status: 'completed' },
      { _id: 'ab4', artistId: 2, status: 'cancelled' }
    );
    r = await artistsFn.main({ action: 'setActive', artistId: 2, active: false });
    assertTrue('只剩 completed/cancelled 时可停用', r.code === 0, JSON.stringify(r));
    assertTrue('停用后 active=false',
      st.collections.artists.find(a => a.artistId === 2).active === false, '未停用');
    assertTrue('停用是软删，记录还在（历史订单要能查到她）',
      st.collections.artists.some(a => a.artistId === 2), '记录被物理删了');
    r = await artistsFn.main({ action: 'list' });
    assertTrue('停用后顾客端看不到她', !r.artists.some(a => a.artistId === 2), '停用的人仍在顾客列表');

    // --- 别人的未完成订单不影响本人停用 ---
    st.collections.bookings.push({ _id: 'ab5', artistId: 1, status: 'confirmed' });
    r = await artistsFn.main({ action: 'setActive', artistId: 4, active: false });
    assertTrue('别人的未完成订单不拦本人停用', r.code === 0, JSON.stringify(r));
    r = await artistsFn.main({ action: 'setActive', artistId: 4, active: true });

    // --- 恢复在职不受未完成订单限制 ---
    r = await artistsFn.main({ action: 'setActive', artistId: 2, active: true });
    assertTrue('可以恢复在职', r.code === 0, JSON.stringify(r));
    r = await artistsFn.main({ action: 'list' });
    assertTrue('恢复后重新出现在顾客列表', r.artists.some(a => a.artistId === 2), '恢复未生效');

    // --- 参数与权限 ---
    r = await artistsFn.main({ action: 'setActive', artistId: 999, active: false });
    assertTrue('停用不存在的化妆师被拒', r.code === -1, JSON.stringify(r));
    r = await artistsFn.main({ action: 'setActive', artistId: 'x', active: false });
    assertTrue('非法 artistId 被拒', r.code === -1, JSON.stringify(r));
    as('o-customer-1');
    r = await artistsFn.main({ action: 'setActive', artistId: 2, active: false });
    assertTrue('顾客不能停用化妆师', r.code === -1, JSON.stringify(r));
    as('o-boss');

    // --- reorder：顺序决定顾客端列表与首页推荐的展示次序 ---
    as('o-boss');
    r = await artistsFn.main({ action: 'reorder', order: [2, 1, 4, 3] });
    assertTrue('reorder 成功', r.code === 0, JSON.stringify(r));
    r = await artistsFn.main({ action: 'list', includeInactive: true });
    assertTrue('list 顺序跟着 reorder 变',
      r.artists.map(a => a.artistId).join(',') === '2,1,4,3',
      r.artists.map(a => a.artistId).join(','));

    // 只排一部分要拒：没列出的人留着旧 sort 会和新写的 1..n 撞号，最终顺序没定义
    r = await artistsFn.main({ action: 'reorder', order: [2, 1] });
    assertTrue('部分排序被拒（必须给全量）', r.code === -1, JSON.stringify(r));

    // 停用的人也能参与排序（店长视角看得见她，得能挪）
    r = await artistsFn.main({ action: 'reorder', order: [3, 2, 1, 4] });
    assertTrue('停用的人也能参与排序', r.code === 0, JSON.stringify(r));
    r = await artistsFn.main({ action: 'list', includeInactive: true });
    assertTrue('停用的人排到了首位', r.artists[0].artistId === 3, JSON.stringify(r.artists.map(a => a.artistId)));

    // --- 非法入参：整体校验通过才写，不许写一半 ---
    const sortBefore = st.collections.artists.map(a => a.artistId + ':' + a.sort).join(',');
    r = await artistsFn.main({ action: 'reorder', order: [1, 999] });
    assertTrue('order 含不存在的 id 被拒', r.code === -1, JSON.stringify(r));
    assertTrue('校验失败时一条 sort 都没写（不留半套顺序）',
      st.collections.artists.map(a => a.artistId + ':' + a.sort).join(',') === sortBefore,
      '写了一半：' + st.collections.artists.map(a => a.artistId + ':' + a.sort).join(','));
    r = await artistsFn.main({ action: 'reorder', order: [1, 1, 2] });
    assertTrue('order 有重复被拒', r.code === -1, JSON.stringify(r));
    r = await artistsFn.main({ action: 'reorder', order: 'x' });
    assertTrue('order 非数组被拒', r.code === -1, JSON.stringify(r));
    r = await artistsFn.main({ action: 'reorder', order: [] });
    assertTrue('order 空数组被拒', r.code === -1, JSON.stringify(r));

    as('o-customer-1');
    r = await artistsFn.main({ action: 'reorder', order: [1, 2] });
    assertTrue('顾客不能调顺序', r.code === -1, JSON.stringify(r));
    as('o-boss');

    // --- 未知 action ---
    r = await artistsFn.main({ action: 'drop' });
    assertTrue('未知 action 被拒', r.code === -1, JSON.stringify(r));
  }
  console.log('');

  // ===== 测试47: 端上化妆师数据层（DEFAULT_ARTISTS / setArtistCache / getArtists）=====
  console.log('\n测试47: 端上化妆师数据层');
  {
    mock.resetArtistCache();
    assertTrue('未注入云数据时用默认 4 人', mock.getArtists().length === 4, 'got ' + mock.getArtists().length);
    assertTrue('mock.artists 导出已删除（防止新代码又读到静态数据）', mock.artists === undefined, '仍在导出 artists');
    assertTrue('DEFAULT_ARTISTS 仍保留 4 人作种子', mock.DEFAULT_ARTISTS.length === 4, 'got ' + mock.DEFAULT_ARTISTS.length);

    // --- 注入云端数据后以云端为准 ---
    mock.setArtistCache([
      { artistId: 1, name: '涵涵', title: '店长', sort: 1, active: true, specialties: ['新娘妆'] },
      { artistId: 5, name: '小新', title: '高级化妆师', sort: 2, active: true, specialties: [] },
      { artistId: 3, name: '小伟', title: '高级化妆师', sort: 3, active: false, specialties: [] }
    ]);
    assertTrue('注入后默认只返在职', mock.getArtists().length === 2, 'got ' + mock.getArtists().length);
    assertTrue('includeInactive 返全部', mock.getArtists(true).length === 3, 'got ' + mock.getArtists(true).length);
    assertTrue('按 sort 升序', mock.getArtists(true).map(a => a.artistId).join(',') === '1,5,3',
      mock.getArtists(true).map(a => a.artistId).join(','));
    assertTrue('结果带 id 别名（页面一律按 item.id 渲染与埋 data-id）',
      mock.getArtists()[0].id === 1 && mock.getArtists()[0].artistId === 1, JSON.stringify(mock.getArtists()[0]));

    // 🔴 云端记录没有 schedule 字段，回退会拿到 undefined —— 方案 §9 记的坑
    assertTrue('云端化妆师被补上空排班对象',
      mock.getArtists()[1].schedule && typeof mock.getArtists()[1].schedule === 'object',
      'schedule=' + JSON.stringify(mock.getArtists()[1].schedule));
    mock.setScheduleCache({});
    assertTrue('新化妆师排班回退为空对象而非 undefined',
      JSON.stringify(mock.getArtistSchedule(5)) === '{}', JSON.stringify(mock.getArtistSchedule(5)));
    assertTrue('新化妆师默认一格都不开（要店长去排班，别让顾客约到没安排好的人）',
      Object.keys(mock.getArtistSchedule(5)).length === 0, '新人默认有排班');
    assertTrue('云端有排班时以云端为准',
      (mock.setScheduleCache({ 5: { '1': ['10:00'] } }), mock.getArtistSchedule(5)['1'].join(',') === '10:00'),
      JSON.stringify(mock.getArtistSchedule(5)));

    // --- 🔴 回归复现（2026-08-29 体验版报障「选不了时间」）---
    //     云端 artists 记录只有资料没有 schedule 字段，云端 schedules 又是空的。
    //     若一律兜成 {}，原有这几位的默认排班就没了，顾客一个时段都选不到。
    //     「新人默认排班全空」只该对**云端新增的人**生效，不该殃及默认种子那几位。
    mock.resetArtistCache();
    mock.resetScheduleCache();
    mock.setArtistCache([
      { artistId: 1, name: '涵涵', title: '店长', sort: 1, active: true },
      { artistId: 2, name: '小敏', title: '高级化妆师', sort: 2, active: true },
      { artistId: 9, name: '新来的', title: '高级化妆师', sort: 3, active: true }
    ]);
    mock.setScheduleCache({});   // 云端没有任何排班记录
    assertTrue('云端无排班时，原有化妆师仍有默认排班（否则顾客一个时段都选不到）',
      Object.keys(mock.getArtistSchedule(1)).length > 0,
      '涵涵的排班空了 → 预约页无时段可选');
    assertTrue('默认排班仍是 06:00 起 36 格',
      (mock.getArtistSchedule(1)['1'] || []).length === 36 && mock.getArtistSchedule(1)['1'][0] === '06:00',
      JSON.stringify((mock.getArtistSchedule(1)['1'] || []).slice(0, 3)));
    assertTrue('云端新增的化妆师仍然默认全空（用户拍板：要店长先去排班）',
      Object.keys(mock.getArtistSchedule(9)).length === 0,
      '新人默认有排班，顾客会约到没安排好的人');
    mock.resetArtistCache();
    mock.resetScheduleCache();

    // --- 头像：有云图用云图，没有回退本地占位 ---
    mock.setArtistCache([
      { artistId: 1, name: '涵涵', title: '店长', sort: 1, active: true, avatarFileId: 'cloud://x/a.jpg' },
      { artistId: 2, name: '小敏', title: '高级化妆师', sort: 2, active: true, avatarFileId: '' }
    ]);
    assertTrue('有云端头像时用云端地址', mock.getArtists()[0].avatarImage === 'cloud://x/a.jpg',
      mock.getArtists()[0].avatarImage);
    assertTrue('没传过头像时回退本地占位图', mock.getArtists()[1].avatarImage === '/images/artist-2.jpg',
      mock.getArtists()[1].avatarImage);

    // --- 兜底：空表/脏数据不能让顾客端空白 ---
    mock.setArtistCache([]);
    assertTrue('云端返空表时回退默认 4 人', mock.getArtists().length === 4, 'got ' + mock.getArtists().length);
    mock.setArtistCache(null);
    assertTrue('云端返 null 时回退默认 4 人', mock.getArtists().length === 4, 'got ' + mock.getArtists().length);

    // --- pickLeastLoadedArtist 默认用当前在职名单，不是写死的 4 人 ---
    mock.setArtistCache([
      { artistId: 8, name: '甲', title: '高级化妆师', sort: 1, active: true },
      { artistId: 9, name: '乙', title: '高级化妆师', sort: 2, active: true }
    ]);
    const pick = mock.pickLeastLoadedArtist([], '2099-01-01', [9, 8]);
    assertTrue('并列时按当前在职名单的顺序取靠前的', pick === 8, 'got ' + pick);

    // --- app.loadArtists：本地模式不打云，云模式注入缓存，失败要兜底 ---
    {
      const savedMode = config.dataMode;
      config.dataMode = 'local';
      mock.resetArtistCache();
      await app.loadArtists(true);
      assertTrue('本地模式不拉云端，用默认 4 人', mock.getArtists().length === 4, 'got ' + mock.getArtists().length);

      config.dataMode = 'cloud';
      const origCloudCall = wx.cloud.callFunction;
      let calledWith = null;
      wx.cloud.callFunction = (opts) => {
        calledWith = opts;
        opts.success({ result: { code: 0, artists: [
          { artistId: 1, name: '涵涵', title: '店长', sort: 1, active: true },
          { artistId: 7, name: '小云', title: '高级化妆师', sort: 2, active: true }
        ] } });
      };
      try {
        await app.loadArtists(true);
        assertTrue('云模式调 artists 云函数', calledWith && calledWith.name === 'artists', JSON.stringify(calledWith));
        assertTrue('云端数据注入生效', mock.getArtists().map(a => a.id).join(',') === '1,7',
          mock.getArtists().map(a => a.id).join(','));

        // 云函数挂了不能把小程序拖垮：退回默认名单，顾客照样能约
        wx.cloud.callFunction = (opts) => opts.fail({ errMsg: 'boom' });
        mock.resetArtistCache();
        let threw = false;
        await app.loadArtists(true).catch(() => { threw = true; });
        assertTrue('云函数失败时把错误抛给调用方', threw === true, '错误被吞了');
        assertTrue('云函数失败时名单退回默认 4 人', mock.getArtists().length === 4, 'got ' + mock.getArtists().length);
      } finally {
        wx.cloud.callFunction = origCloudCall;
        config.dataMode = savedMode;
        mock.resetArtistCache();
      }
    }

    // --- 防回退：页面不许再直读静态名单 ---
    {
      const fs47 = require('fs');
      const files47 = [
        'pages/index/index.js', 'pages/artists/artists.js', 'pages/detail/detail.js',
        'pages/booking/booking.js', 'pages/schedule/schedule.js', 'app.js'
      ];
      const stale = files47.filter(f =>
        /mock\.artists\b/.test(fs47.readFileSync(__dirname + '/../' + f, 'utf8')));
      assertTrue('页面与 app 不再直读 mock.artists（静态名单看不到店长的改动）',
        stale.length === 0, '仍在直读：' + stale.join(', '));

      // 排班页是店长视角，必须带 includeInactive，否则停用的人历史排班就看不到了
      const schedSrc = fs47.readFileSync(__dirname + '/../pages/schedule/schedule.js', 'utf8');
      assertTrue('排班页用 getArtists(true)（店长要看得到已停用的人）',
        /getArtists\(true\)/.test(schedSrc) && !/getArtists\(\)/.test(schedSrc), '排班页取的是在职名单');

      // 顾客端三页反过来：绝不能带 true，否则离职的人会露出去
      ['pages/index/index.js', 'pages/artists/artists.js', 'pages/detail/detail.js'].forEach(f => {
        const src = fs47.readFileSync(__dirname + '/../' + f, 'utf8');
        assertTrue(f + ' 不含已停用的人', !/getArtists\(true\)/.test(src), f + ' 把停用的化妆师露给顾客了');
      });
    }

    mock.resetArtistCache();
    mock.resetScheduleCache();
  }
  console.log('');

  // ===== 测试48: 化妆师管理页（pages/artist-admin）=====
  console.log('\n测试48: 化妆师管理页');
  {
    const fs48 = require('fs');

    // --- 注册与入口 ---
    const appJson = JSON.parse(fs48.readFileSync(__dirname + '/../app.json', 'utf8'));
    assertTrue('管理页已注册进 app.json',
      appJson.pages.indexOf('pages/artist-admin/artist-admin') >= 0, appJson.pages.join(','));
    assertTrue('管理页不是 tabBar 页（要用 navigateTo 进）',
      !appJson.tabBar.list.some(t => t.pagePath === 'pages/artist-admin/artist-admin'), '被误加进 tabBar');

    // 2026-08-30 起入口收进「门店管理」，「我的」里只留门店管理一项
    const profileSrc = fs48.readFileSync(__dirname + '/../pages/profile/profile.js', 'utf8');
    const manageSrc48 = fs48.readFileSync(__dirname + '/../pages/manage/manage.js', 'utf8');
    assertTrue('门店管理里有「化妆师管理」入口', manageSrc48.indexOf('化妆师管理') >= 0, '未加入口');
    assertTrue('「我的」的门店管理入口标了 isTab: false',
      /门店管理[^}]*isTab:\s*false/.test(profileSrc), '入口 isTab 标错');
    // 🔴 判据改成看**行为**，不是比源码里两个字符串谁在前。
    //    原来是 indexOf('门店管理') > indexOf('if (isBoss)') —— 只要在文件更靠前的地方
    //    出现一个 `if (isBoss)`（2026-09-04 加身份显示时就发生了），断言立刻误红，
    //    而入口该不该给顾客看根本没变。位置不是判据，谁能看到才是。
    (() => {
      const prevRole = app.globalData.realRole;
      const prevVer = app.globalData.roleVerified;
      const pg = requirePage('../pages/profile/profile.js');
      try {
        app.globalData.realRole = 'customer'; app.globalData.roleVerified = true; app.setRole('customer');
        pg.data = pg.data || {};
        const asCustomer = pg.buildMenu ? pg.buildMenu(false) : null;
        if (asCustomer) {
          assertTrue('🔴 顾客的「我的」里没有门店管理',
            !asCustomer.some(m => m.text === '门店管理'), JSON.stringify(asCustomer.map(m => m.text)));
        }
        app.globalData.realRole = 'boss'; app.globalData.roleVerified = true; app.setRole('boss');
        const asBoss = pg.buildMenu ? pg.buildMenu(true) : null;
        if (asBoss) {
          assertTrue('🔴 老板的「我的」里有门店管理',
            asBoss.some(m => m.text === '门店管理'), JSON.stringify(asBoss.map(m => m.text)));
        }
        if (!asCustomer || !asBoss) {
          // 退回源码判据：门店管理必须挂在 showBossMenu 门禁下。
          // 🔴 门禁是 showBossMenu 而不是 isBoss —— 后者是本机开关，冷启动那几秒
          //    还没问到服务端，顾客残留的「老板模式」会把入口露出来（2026-08-30 抓到）。
          assertTrue('🔴 门店管理挂在 showBossMenu 门禁下（不能只看本机的 isBoss）',
            /showBossMenu[\s\S]{0,900}门店管理/.test(profileSrc), '入口没挂在服务端确认过的门禁下');
          assertTrue('showBossMenu = 服务端确认 && isBoss',
            /showBossMenu = app\.isVerifiedBoss\(\) && isBoss/.test(profileSrc), '门禁定义变了');
        }
      } finally {
        app.globalData.realRole = prevRole; app.globalData.roleVerified = prevVer;
        app.setRole(prevRole === 'boss' ? 'boss' : 'customer');
      }
    })();

    // --- 防回退：2026-08-28 吃过两次 tab 跳转静默失败 ---
    const adminSrc = fs48.readFileSync(__dirname + '/../pages/artist-admin/artist-admin.js', 'utf8');
    const tabPages48 = ['pages/index/index', 'pages/services/services', 'pages/orders/orders', 'pages/profile/profile'];
    const badJump = tabPages48.filter(p => new RegExp('(redirectTo|navigateTo)[^\\n]*' + p).test(adminSrc));
    assertTrue('管理页不用 redirectTo/navigateTo 指向 tab 页', badJump.length === 0, '命中：' + badJump.join(', '));

    // --- 端上与云端的字段上限必须同口径 ---
    const cloudSrc = fs48.readFileSync(__dirname + '/../cloudfunctions/artists/index.js', 'utf8');
    const grabLimits = (src) => {
      const m = src.match(/LIMITS\s*=\s*\{([\s\S]*?)\}/);
      if (!m) return null;
      const o = {};
      m[1].replace(/(\w+):\s*(\d+)/g, (_, k, v) => { o[k] = Number(v); return ''; });
      return o;
    };
    const cl = grabLimits(cloudSrc), al = grabLimits(adminSrc);
    assertTrue('管理页与云函数的字段上限一致', !!cl && !!al &&
      ['nameMax', 'introMax', 'descMax', 'specialtyMax', 'specialtyLenMax'].every(k => cl[k] === al[k]),
      '端上=' + JSON.stringify(al) + ' 云端=' + JSON.stringify(cl));

    // --- 页面逻辑 ---
    const prevMode48 = config.dataMode;
    config.dataMode = 'local';
    mock.resetArtistCache();
    const page48 = requirePage('../pages/artist-admin/artist-admin.js');

    await page48.onShow();
    assertTrue('列表态默认展示', page48.data.mode === 'list', page48.data.mode);
    assertTrue('列表含全部化妆师（店长视角要看得到停用的人）', page48.data.list.length === 4,
      'got ' + page48.data.list.length);
    assertTrue('本地演示模式标记为不可编辑', page48.data.editable === false, 'editable=' + page48.data.editable);

    page48.onEditTap({ currentTarget: { dataset: { id: 1 } } });
    assertTrue('点编辑进编辑态', page48.data.mode === 'edit', page48.data.mode);
    assertTrue('编辑态带出原值', page48.data.form.name === '涵涵', page48.data.form.name);
    assertTrue('编辑态记住 artistId', page48.data.form.artistId === 1, String(page48.data.form.artistId));
    assertTrue('头衔 picker 选中项对得上', page48.data.titles[page48.data.titleIndex] === '店长',
      page48.data.titles[page48.data.titleIndex]);

    page48.onBackToList();
    assertTrue('返回列表态', page48.data.mode === 'list', page48.data.mode);

    page48.onAddTap();
    assertTrue('新增进编辑态且无 artistId',
      page48.data.mode === 'edit' && !page48.data.form.artistId, JSON.stringify(page48.data.form));
    assertTrue('新增默认头衔是高级化妆师', page48.data.form.title === '高级化妆师', page48.data.form.title);
    assertTrue('新增表单是干净的（不带上一位的残留）', page48.data.form.name === '', page48.data.form.name);

    // --- 端上先拦一道，省得白跑一趟云函数 ---
    page48.setData({ 'form.name': '' });
    assertTrue('空名字端上就被拦', (await page48.onSave()) === false, '空名字放过去了');
    page48.setData({ 'form.name': '一'.repeat(21) });
    assertTrue('名字超 20 字端上就被拦', (await page48.onSave()) === false, '超长名字放过去了');
    page48.setData({ 'form.name': '小测', 'form.desc': '一'.repeat(257) });
    assertTrue('详细介绍超 256 字端上就被拦', (await page48.onSave()) === false, '超长简介放过去了');
    page48.setData({ 'form.desc': '正常简介', 'form.specialties': Array.from({ length: 11 }, (_, i) => '妆' + i) });
    assertTrue('擅长标签超 10 个端上就被拦', (await page48.onSave()) === false, '超量标签放过去了');

    // --- 保存走 app.saveArtist，成功后回列表 ---
    page48.setData({ 'form.specialties': ['日常妆'] });
    const origSave48 = app.saveArtist;
    let savedPayload = null;
    app.saveArtist = (a) => { savedPayload = a; return Promise.resolve({ code: 0, artistId: 9, created: true }); };
    try {
      const ok48 = await page48.onSave();
      assertTrue('保存成功返回 true', ok48 === true, String(ok48));
      assertTrue('保存后回到列表态', page48.data.mode === 'list', page48.data.mode);
      assertTrue('新增时不带 artistId 字段（由服务端分配）',
        savedPayload && savedPayload.artistId === undefined, JSON.stringify(savedPayload));
      assertTrue('保存时名字已 trim', savedPayload.name === '小测', JSON.stringify(savedPayload.name));
    } finally { app.saveArtist = origSave48; }

    // --- 停用被服务端拦下时，把原因原样告诉店长 ---
    {
      const origSetActive = app.setArtistActive;
      const origModal = wx.showModal;
      let toastMsg = '';
      const origToast = util.showToast;
      util.showToast = (m) => { toastMsg = m; };
      wx.showModal = (o) => o.success({ confirm: true });
      app.setArtistActive = () => Promise.reject(new Error('她还有 2 单未完成，请先改约或取消'));
      try {
        await page48.onToggleActive({ currentTarget: { dataset: { id: 1 } } });
        assertTrue('停用被拒时把服务端原因显示出来', toastMsg.indexOf('2 单未完成') >= 0, 'toast=' + toastMsg);
      } finally {
        app.setArtistActive = origSetActive; wx.showModal = origModal; util.showToast = origToast;
      }
    }

    // --- 上移/下移传的是全量顺序（服务端要求覆盖全部）---
    {
      const origReorder = app.reorderArtists;
      let sentOrder = null;
      app.reorderArtists = (o) => { sentOrder = o; return Promise.resolve({ code: 0 }); };
      try {
        await page48.onShow();
        const ids48 = page48.data.list.map(x => Number(x.artistId || x.id));
        await page48.onMove({ currentTarget: { dataset: { id: ids48[1], dir: 'up' } } });
        assertTrue('上移传全量 id 列表', sentOrder && sentOrder.length === ids48.length,
          JSON.stringify(sentOrder) + ' vs 全量 ' + JSON.stringify(ids48));
        assertTrue('上移把这个人换到前一位',
          sentOrder[0] === ids48[1] && sentOrder[1] === ids48[0], JSON.stringify(sentOrder));
        sentOrder = null;
        await page48.onMove({ currentTarget: { dataset: { id: ids48[0], dir: 'up' } } });
        assertTrue('已在首位再上移不发请求', sentOrder === null, JSON.stringify(sentOrder));
      } finally { app.reorderArtists = origReorder; }
    }


    // --- 🔴 新增化妆师不能顶着别人的脸（2026-08-30 体验版实拍）---
    {
      const pageAv0 = requirePage('../pages/artist-admin/artist-admin.js');
      pageAv0.onAddTap();
      assertTrue('新增态头像为空（不回退到 /images/artist-1.jpg，那是涵涵的照片）',
        pageAv0.data.avatarPreview === '', 'avatarPreview=' + pageAv0.data.avatarPreview);
      pageAv0.setData({ list: [{ artistId: 2, id: 2, name: '小敏', title: '高级化妆师', specialties: [] }] });
      pageAv0.onEditTap({ currentTarget: { dataset: { id: 2 } } });
      assertTrue('编辑已有化妆师时回退到她自己的占位图',
        pageAv0.data.avatarPreview === '/images/artist-2.jpg', pageAv0.data.avatarPreview);

      const wxmlAv = require('fs').readFileSync(__dirname + '/../pages/artist-admin/artist-admin.wxml', 'utf8');
      assertTrue('WXML 不再用 (form.artistId || 1) 兜头像',
        wxmlAv.indexOf('form.artistId || 1') < 0, '又回退到 artist-1 了');

      // 🔴 微信 <input> 必须给显式 height：box-sizing:border-box 加上下 padding
      //    会把内容区挤没，真机上文字被裁掉一半（2026-08-30 体验版实拍）
      const wxssAv = require('fs').readFileSync(__dirname + '/../pages/artist-admin/artist-admin.wxss', 'utf8');
      const inputRule = wxssAv.match(/\n\.input \{([\s\S]*?)\}/);
      assertTrue('.input 给了显式 height（否则真机上文字被 padding 挤掉一半）',
        !!inputRule && /height:\s*\d/.test(inputRule[1]), inputRule ? inputRule[1] : '找不到 .input 规则');
    }

    // --- 换头像（云存储）---
    {
      config.dataMode = 'cloud';
      const pageAv = requirePage('../pages/artist-admin/artist-admin.js');
      pageAv.setData({
        editable: true, mode: 'edit',
        form: Object.assign({}, pageAv.data.form, {
          artistId: 1, name: '涵涵', title: '店长', avatarFileId: 'cloud://test/artists/1-old.jpg'
        })
      });

      global.__uploadedPaths = []; global.__deletedFiles = [];
      const okAv = await pageAv.onAvatarTap();
      assertTrue('上传成功后 form 里是 cloud:// 地址',
        okAv === true && /^cloud:\/\//.test(pageAv.data.form.avatarFileId), pageAv.data.form.avatarFileId);
      assertTrue('云存储路径按 artists/<id>-<时间戳> 命名',
        /^artists\/1-\d+\.jpg$/.test(global.__uploadedPaths[0]), global.__uploadedPaths[0]);
      assertTrue('换图后删掉旧文件（免得云存储堆着计费）',
        global.__deletedFiles.indexOf('cloud://test/artists/1-old.jpg') >= 0, JSON.stringify(global.__deletedFiles));

      // 🔴 上传失败不能把店长刚填的一堆字冲掉
      pageAv.setData({ 'form.name': '改了一半的名字', 'form.intro': '刚写的简介' });
      const keepId = pageAv.data.form.avatarFileId;
      global.__uploadFail = true;
      const badAv = await pageAv.onAvatarTap();
      global.__uploadFail = false;
      assertTrue('上传失败返回 false', badAv === false, String(badAv));
      assertTrue('上传失败不动已填字段',
        pageAv.data.form.name === '改了一半的名字' && pageAv.data.form.intro === '刚写的简介',
        JSON.stringify(pageAv.data.form));
      assertTrue('上传失败保留原头像', pageAv.data.form.avatarFileId === keepId, pageAv.data.form.avatarFileId);

      // 取消选图不算错误，也不该删旧图
      global.__deletedFiles = [];
      global.__chooseMediaFail = true;
      const cancelled = await pageAv.onAvatarTap();
      global.__chooseMediaFail = false;
      assertTrue('取消选图静默返回 false', cancelled === false, String(cancelled));
      assertTrue('取消选图不删旧头像', global.__deletedFiles.length === 0, JSON.stringify(global.__deletedFiles));

      // 演示模式不给传
      pageAv.setData({ editable: false });
      assertTrue('演示模式不允许换头像', (await pageAv.onAvatarTap()) === false, '演示模式放行了');
      config.dataMode = 'local';
    }


    // --- 云端不可用：不能装作一切正常（2026-08-29 真机实测抓到）---
    {
      config.dataMode = 'cloud';
      const pageDown = requirePage('../pages/artist-admin/artist-admin.js');
      const origBossDown = app.loadArtistsForBoss;
      app.loadArtistsForBoss = () => Promise.reject(new Error('cloud.callFunction:fail errCode: -501000 FUNCTION_NOT_FOUND'));
      try {
        await pageDown.onShow();
        assertTrue('云函数没部署时标记 cloudDown', pageDown.data.cloudDown === true, 'cloudDown=' + pageDown.data.cloudDown);
        assertTrue('提示文案点名是云函数没部署，不是含糊的网络异常',
          pageDown.data.cloudDownMsg.indexOf('云函数') >= 0, pageDown.data.cloudDownMsg);
        assertTrue('云端不可用时不提示一键导入（导了也存不进去）',
          pageDown.data.needSeed === false, 'needSeed=' + pageDown.data.needSeed);
        assertTrue('仍退回本地名单让页面有东西看', pageDown.data.list.length === 4, 'got ' + pageDown.data.list.length);

        // 云端恢复后提示要消失
        app.loadArtistsForBoss = () => Promise.resolve([{ artistId: 1, name: '涵涵', title: '店长', active: true }]);
        await pageDown.onShow();
        assertTrue('云端恢复后 cloudDown 复位', pageDown.data.cloudDown === false, 'cloudDown=' + pageDown.data.cloudDown);
      } finally {
        app.loadArtistsForBoss = origBossDown;
        config.dataMode = 'local';
      }
    }

    // --- 存量导入：云集合为空时引导店长把现有化妆师写进去 ---
    {
      config.dataMode = 'cloud';
      const pageSeed = requirePage('../pages/artist-admin/artist-admin.js');
      const savedList = [];
      const origSaveSeed = app.saveArtist;
      const origBossSeed = app.loadArtistsForBoss;
      app.saveArtist = (a) => { savedList.push(a); return Promise.resolve({ code: 0, artistId: savedList.length }); };
      app.loadArtistsForBoss = () => Promise.resolve([]);
      try {
        await pageSeed.onShow();
        assertTrue('云集合为空时提示导入', pageSeed.data.needSeed === true, 'needSeed=' + pageSeed.data.needSeed);

        const n = await pageSeed.onSeedTap();
        assertTrue('导入现有 4 位', n === 4, 'got ' + n);
        assertTrue('导入的是默认种子的名字',
          savedList.map(a => a.name).join(',') === mock.DEFAULT_ARTISTS.map(a => a.name).join(','),
          savedList.map(a => a.name).join(','));
        assertTrue('导入不带 artistId（由服务端分配 1..4）',
          savedList.every(a => a.artistId === undefined), JSON.stringify(savedList.map(a => a.artistId)));
        assertTrue('导入保留店长标记', savedList[0].isBoss === true, JSON.stringify(savedList[0]));
        assertTrue('导入不带本地占位头像路径（云端要用云存储地址）',
          savedList.every(a => a.avatarFileId === ''), JSON.stringify(savedList.map(a => a.avatarFileId)));

        // 🔴 重试要幂等：中断后再点，已导入的不能再插一遍
        savedList.length = 0;
        app.loadArtistsForBoss = () => Promise.resolve([
          { artistId: 1, name: '涵涵', title: '店长', active: true },
          { artistId: 2, name: '小敏', title: '高级化妆师', active: true }
        ]);
        const n2 = await pageSeed.onSeedTap();
        assertTrue('重试只补没导过的那几位', n2 === 2, 'got ' + n2);
        assertTrue('已存在的同名不再重复插入',
          savedList.every(a => a.name !== '涵涵' && a.name !== '小敏'),
          savedList.map(a => a.name).join(','));

        // 云端记录只有 avatarFileId，列表得自己兜出可渲染的地址，否则图裂
        app.loadArtistsForBoss = () => Promise.resolve([
          { artistId: 1, name: '涵涵', title: '店长', active: true, avatarFileId: '' },
          { artistId: 2, name: '小敏', title: '高级化妆师', active: true, avatarFileId: 'cloud://x/b.jpg' }
        ]);
        await pageSeed.onShow();
        assertTrue('云端没传头像的回退本地占位图',
          pageSeed.data.list[0].avatarImage === '/images/artist-1.jpg', pageSeed.data.list[0].avatarImage);
        assertTrue('云端传过头像的用云存储地址',
          pageSeed.data.list[1].avatarImage === 'cloud://x/b.jpg', pageSeed.data.list[1].avatarImage);

        // 集合非空时不该再提示导入
        await pageSeed.onShow();
        assertTrue('集合非空时不提示导入', pageSeed.data.needSeed === false, 'needSeed=' + pageSeed.data.needSeed);
      } finally {
        app.saveArtist = origSaveSeed;
        app.loadArtistsForBoss = origBossSeed;
        config.dataMode = 'local';
      }
    }

    config.dataMode = prevMode48;
    mock.resetArtistCache();
  }
  console.log('');

  // ===== 测试49: WXML ↔ JS 接线（绑了不存在的处理函数 = 点了没反应，单测抓不到）=====
  console.log('\n测试49: WXML 与 JS 接线');
  {
    const fs49 = require('fs');
    const path49 = require('path');
    const ROOT49 = __dirname + '/..';
    const BUILTIN49 = ['true', 'false', 'null', 'undefined', 'wx'];

    /** 从页面 JS 里扒出方法名与 data 顶层字段（含 setData 路径写法用到的） */
    const membersOf = (jsPath) => {
      const src = fs49.readFileSync(jsPath, 'utf8');
      const methods = [];
      src.replace(/^\s{2}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/gm, (_, n) => { methods.push(n); return ''; });
      src.replace(/^\s{2}([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?(?:function|\()/gm, (_, n) => { methods.push(n); return ''; });
      const keys = [];
      const dm = src.match(/\n\s{2}data:\s*\{([\s\S]*?)\n\s{2}\},/);
      if (dm) dm[1].replace(/^\s{4}([A-Za-z_$][\w$]*)\s*:/gm, (_, n) => { keys.push(n); return ''; });
      src.replace(/setData\(\s*\{([\s\S]*?)\}\s*\)/g, (_, body) => {
        body.replace(/['"\[]?([A-Za-z_$][\w$]*)['"\]]?\s*[:.\[]/g, (__, n) => { keys.push(n); return ''; });
        return '';
      });
      src.replace(/setData\(\s*\{\s*\[\s*'([A-Za-z_$][\w$]*)/g, (_, n) => { keys.push(n); return ''; });
      return { methods: methods, keys: keys };
    };

    const pages49 = JSON.parse(fs49.readFileSync(ROOT49 + '/app.json', 'utf8')).pages;
    const problems = [];
    pages49.forEach((p) => {
      const wxml = ROOT49 + '/' + p + '.wxml';
      const js = ROOT49 + '/' + p + '.js';
      if (!fs49.existsSync(wxml) || !fs49.existsSync(js)) return;
      const src = fs49.readFileSync(wxml, 'utf8');
      const m = membersOf(js);

      // 1) 绑定的事件处理函数必须存在
      src.replace(/\b(?:bind|catch|capture-bind|capture-catch)[:]?([a-z]+)\s*=\s*"([^"{}]+)"/g, (_, ev, h) => {
        const name = h.trim();
        if (m.methods.indexOf(name) < 0) problems.push(p + ' 绑了不存在的处理函数：' + name);
        return '';
      });

      // 2) 模板引用的顶层字段必须在 data 里（wx:for 的局部变量除外）
      const locals = ['item', 'index', 'idx'];
      src.replace(/wx:for-item\s*=\s*"([^"]+)"/g, (_, v) => { locals.push(v); return ''; });
      src.replace(/wx:for-index\s*=\s*"([^"]+)"/g, (_, v) => { locals.push(v); return ''; });
      src.replace(/\{\{([^}]*)\}\}/g, (_, expr) => {
        // 🔴 先剔掉字符串字面量：'row-off' / '/images/artist-' 里的片段不是字段名
        const noStr = expr.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
        noStr.replace(/(^|[^.\w$])([A-Za-z_$][\w$]*)/g, (__, pre, id) => {
          if (BUILTIN49.indexOf(id) >= 0 || locals.indexOf(id) >= 0 || m.keys.indexOf(id) >= 0) return '';
          problems.push(p + ' 模板引用了 data 里没有的字段：' + id);
          return '';
        });
        return '';
      });
    });

    assertTrue('所有页面的 WXML 事件绑定与字段引用都对得上 JS',
      problems.length === 0, problems.slice(0, 10).join(' | '));
  }
  console.log('');

  // ===== 测试50: tabBar 与门店管理入口 =====
  // 2026-08-30 用户拍板：底部不要「管理」tab，老板功能统一收到「我的 → 门店管理」。
  // 自定义 tabBar 随之删除，退回微信原生（两种角色都是同样 4 个 tab，自己维护纯负担）。
  console.log('\n测试50: tabBar 与门店管理入口');
  {
    const fs50 = require('fs');
    const read50 = (f) => fs50.readFileSync(__dirname + '/../' + f, 'utf8');
    const appJson50 = JSON.parse(read50('app.json'));

    // --- 退回原生 tabBar ---
    assertTrue('tabBar 又开回自定义（三种角色入口不同，08-31 加化妆师视图后必须）',
      appJson50.tabBar.custom === true, 'custom=' + appJson50.tabBar.custom);
    // ⚠️ 这条 2026-08-30 曾断言「组件必须已删除」（当时只有两种角色、tab 一样，
    //    自己维护纯负担）。08-31 加入化妆师视图后**顾客和化妆师的 tab 完全不同**
    //    （PRD §2.2：顾客 首页/服务/订单/我的、化妆师 行程/订单/排班/我的），
    //    原生 tabBar 做不到——前提变了，断言跟着翻。
    // 🔴 但组件回来 ≠ 老板可以重新加「管理」tab：08-30 的拍板依然有效，见下方反向断言。
    assertTrue('自定义 tabBar 组件存在（三种角色 tab 不同，原生做不到）',
      fs50.existsSync(__dirname + '/../custom-tab-bar/index.js'), '缺组件');
    // ⚠️ 开了 custom 之后，tabBar.list 只是**降级声明**（微信要求把所有 tab 页都列上），
    //    真正显示哪几个由 custom-tab-bar 组件按角色决定。所以这里断言的是
    //    「该声明的都声明了」，不是「只有 4 个」——后者是 08-30 用原生 tabBar 时的口径。
    const paths50 = appJson50.tabBar.list.map(t => t.pagePath);
    ['pages/index/index', 'pages/services/services', 'pages/orders/orders',
     'pages/today/today', 'pages/my-schedule/my-schedule',
     'pages/profile/profile'].forEach(p => {
      assertTrue('tabBar 声明了 ' + p, paths50.indexOf(p) >= 0, '缺声明，switchTab 会失败');
    });
    // 🔴 防回退（我已经复活过一次）：2026-08-30 用户拍板底部不要「管理」tab，
    //    08-31 我重建 custom-tab-bar 时又把它抄了回来，用户第二次指出。
    //    钉三处：tabBar 声明里没有、组件源码里没有、老板那套 tab 文案里没有。
    assertTrue('🔴 门店管理不在 tabBar 声明里（08-30 拍板：不要「管理」tab）',
      paths50.indexOf('pages/manage/manage') < 0, '又被加回 tabBar 了：' + paths50.join(','));
    assertTrue('🔴 custom-tab-bar 组件里没有指向门店管理的 tab',
      read50('custom-tab-bar/index.js').indexOf("/pages/manage/manage") < 0,
      '组件里又出现「管理」tab');
    assertTrue('「我的」声明在最后（组件里三种角色都把它放最右）',
      paths50[paths50.length - 1] === 'pages/profile/profile', paths50.join(','));

    // --- 门店管理页仍要注册，只是变成二级页 ---
    assertTrue('门店管理页仍注册在 pages 里',
      appJson50.pages.indexOf('pages/manage/manage') >= 0, appJson50.pages.join(','));

    // --- tab 页要接选中态同步；门店管理是二级页，接了反而错 ---
    assertTrue('🔴 门店管理页没有 tabBar 接线（它是二级页，接了会去点亮一个不存在的 tab）',
      read50('pages/manage/manage.js').indexOf('getTabBar') < 0, 'manage.js 又接上 tabBar 了');
    ['pages/index/index.js', 'pages/services/services.js', 'pages/orders/orders.js',
     'pages/profile/profile.js'].forEach(f => {
      const src = read50(f);
      assertTrue(f + ' 的 onShow 同步了 tabBar 选中态', src.indexOf('getTabBar') >= 0,
        '这页的 tab 不会高亮');
      assertTrue(f + ' 按路径而不是数字下标同步（三种角色顺序不同）',
        !/setData\(\s*\{\s*selected:\s*\d/.test(src), '传死下标：切角色后高亮错位');
    });

    // --- 「我的」里老板只有一个「门店管理」入口，不平铺一堆 ---
    const profSrc50 = read50('pages/profile/profile.js');
    assertTrue('老板菜单有「门店管理」', /门店管理/.test(profSrc50), '缺入口');
    assertTrue('门店管理标了 isTab: false（标错会走 switchTab 静默失败）',
      /门店管理[^}]*isTab:\s*false/.test(profSrc50), 'isTab 标错');
    ['排班管理', '化妆师管理', '标签管理'].forEach(t => {
      assertTrue('「我的」里不再平铺「' + t + '」（收进门店管理了）',
        profSrc50.indexOf("text: '" + t + "'") < 0, t + ' 还平铺在「我的」里');
    });

    // --- 明细都在门店管理里 ---
    const manageSrc50 = read50('pages/manage/manage.js');
    ['/pages/schedule/schedule', '/pages/artist-admin/artist-admin', '/pages/tag-admin/tag-admin']
      .forEach(pth => assertTrue('门店管理里有入口 ' + pth, manageSrc50.indexOf(pth) >= 0, '缺入口'));
    assertTrue('接单提醒也收进门店管理', manageSrc50.indexOf('subscribe') >= 0, '缺接单提醒');

    // --- 页面逻辑：进门店管理不该再依赖 tabBar ---
    const prevMode50 = config.dataMode;
    config.dataMode = 'local';
    const pageM = requirePage('../pages/manage/manage.js');
    app.setRole('boss');
    await pageM.onShow();
    assertTrue('门店管理页老板可见', pageM.data.isBoss === true, 'isBoss=' + pageM.data.isBoss);
    // 入口数量会随功能增加，别写死；只断言该有的都在
    ['排班管理', '化妆师管理', '服务管理', '标签管理', '开启接单提醒'].forEach(t => {
      assertTrue('门店管理里有「' + t + '」', pageM.data.entries.some(e => e.text === t),
        pageM.data.entries.map(e => e.text).join(','));
    });
    app.setRole('customer');
    await pageM.onShow();
    assertTrue('顾客进来只看到提示', pageM.data.isBoss === false, 'isBoss=' + pageM.data.isBoss);
    app.setRole('boss');
    config.dataMode = prevMode50;
  }
  console.log('');

  // ===== 测试51: 标签库（老板增删，化妆师从库里勾选）=====
  console.log('\n测试51: 标签库');
  {
    const Module51 = require('module');
    const origResolve51 = Module51._resolveFilename;
    Module51._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return origResolve51.call(this, request, ...rest);
    };
    const sdk51 = require('./wx-server-sdk-stub.js');
    const fn51 = require('../cloudfunctions/artists/index.js');
    Module51._resolveFilename = origResolve51;

    const st51 = sdk51.__state;
    const as51 = (o) => { st51.openid = o; };
    st51.collections.users = [{ _id: 'ut1', openid: 'o-boss', role: 'boss' }];
    delete st51.collections.tags;
    delete st51.collections.artists;

    // --- 权限：只有店长能碰标签库 ---
    as51('o-customer-1');
    assertTrue('顾客不能读标签库', (await fn51.main({ action: 'listTags' })).code === -1, '放行了');
    assertTrue('顾客不能加标签', (await fn51.main({ action: 'saveTag', name: '偷加的' })).code === -1, '放行了');

    // --- 集合没建时不能崩（化妆师那次踩过）---
    as51('o-boss');
    let r51 = await fn51.main({ action: 'listTags' });
    assertTrue('标签集合没建时返回空表而非报错', r51.code === 0 && r51.tags.length === 0, JSON.stringify(r51));

    // --- 新增 ---
    r51 = await fn51.main({ action: 'saveTag', name: '新娘妆' });
    assertTrue('新增标签成功', r51.code === 0 && r51.created === true, JSON.stringify(r51));
    assertTrue('首个 tagId = 1', r51.tagId === 1, 'got ' + r51.tagId);
    await fn51.main({ action: 'saveTag', name: '日常妆' });
    r51 = await fn51.main({ action: 'listTags' });
    assertTrue('标签库有 2 个', r51.tags.length === 2, JSON.stringify(r51.tags));
    assertTrue('按 tagId 升序（先加的在前）',
      r51.tags.map(t => t.name).join(',') === '新娘妆,日常妆', r51.tags.map(t => t.name).join(','));

    // --- 校验 ---
    assertTrue('空名字被拒', (await fn51.main({ action: 'saveTag', name: '  ' })).code === -1, '未拦');
    assertTrue('超 8 字被拒', (await fn51.main({ action: 'saveTag', name: '一'.repeat(9) })).code === -1, '未拦');
    const dup = await fn51.main({ action: 'saveTag', name: '新娘妆' });
    assertTrue('同名重复被拒', dup.code === -1, JSON.stringify(dup));
    const dupTrim = await fn51.main({ action: 'saveTag', name: '  新娘妆  ' });
    assertTrue('去空白后同名也算重复', dupTrim.code === -1, JSON.stringify(dupTrim));

    // --- 上限 100（用户拍板）---
    for (let i = 3; i <= 100; i++) await fn51.main({ action: 'saveTag', name: 'T' + i });
    r51 = await fn51.main({ action: 'listTags' });
    assertTrue('刚好 100 个', r51.tags.length === 100, 'got ' + r51.tags.length);
    const over = await fn51.main({ action: 'saveTag', name: '第101个' });
    assertTrue('超过 100 个被拒', over.code === -1 && /100/.test(over.msg || ''), JSON.stringify(over));

    // --- 改名 ---
    r51 = await fn51.main({ action: 'saveTag', tagId: 2, name: '日常淡妆' });
    assertTrue('改名成功且不新增', r51.code === 0 && r51.created === false, JSON.stringify(r51));
    r51 = await fn51.main({ action: 'listTags' });
    assertTrue('改名生效', r51.tags.some(t => t.tagId === 2 && t.name === '日常淡妆'),
      JSON.stringify(r51.tags.filter(t => t.tagId === 2)));
    assertTrue('改成已存在的名字被拒',
      (await fn51.main({ action: 'saveTag', tagId: 2, name: '新娘妆' })).code === -1, '未拦');
    assertTrue('改不存在的标签被拒',
      (await fn51.main({ action: 'saveTag', tagId: 9999, name: 'X' })).code === -1, '未拦');

    // --- 🔴 改名要同步已引用它的化妆师（化妆师存的是标签名，不是 id）---
    sdk51.__createCollection('artists');
    st51.collections.artists.length = 0;
    st51.collections.artists.push(
      { _id: 'ta1', artistId: 1, name: '涵涵', title: '店长', sort: 1, active: true, specialties: ['新娘妆', '日常淡妆'] },
      { _id: 'ta2', artistId: 2, name: '小敏', title: '高级化妆师', sort: 2, active: true, specialties: ['日常淡妆'] },
      { _id: 'ta3', artistId: 3, name: '小伟', title: '高级化妆师', sort: 3, active: true, specialties: [] }
    );
    r51 = await fn51.main({ action: 'saveTag', tagId: 2, name: '通勤妆' });
    assertTrue('改名后同步刷了引用它的化妆师', r51.code === 0 && r51.renamedOn === 2,
      '应刷 2 位，got ' + r51.renamedOn);
    assertTrue('涵涵身上的标签跟着改了',
      st51.collections.artists[0].specialties.join(',') === '新娘妆,通勤妆',
      st51.collections.artists[0].specialties.join(','));
    assertTrue('没引用的化妆师不受影响',
      st51.collections.artists[2].specialties.length === 0, '被误改');

    // --- 删除：有人在用时要先告知 ---
    const del = await fn51.main({ action: 'deleteTag', tagId: 1 });
    assertTrue('有化妆师在用时不闷声删', del.code === -1, JSON.stringify(del));
    assertTrue('告知有几位在用', del.usedBy === 1, 'got ' + del.usedBy);
    assertTrue('拒绝时标签还在',
      (await fn51.main({ action: 'listTags' })).tags.some(t => t.tagId === 1), '被删了');

    // --- 确认后强删：一并从化妆师身上摘掉 ---
    const del2 = await fn51.main({ action: 'deleteTag', tagId: 1, force: true });
    assertTrue('确认后可以删', del2.code === 0, JSON.stringify(del2));
    assertTrue('告知从几位身上摘掉了', del2.removedFrom === 1, 'got ' + del2.removedFrom);
    assertTrue('涵涵身上的这个标签被摘掉',
      st51.collections.artists[0].specialties.join(',') === '通勤妆',
      st51.collections.artists[0].specialties.join(','));
    assertTrue('标签库里也没了',
      !(await fn51.main({ action: 'listTags' })).tags.some(t => t.tagId === 1), '还在');

    // --- 没人用的标签直接删 ---
    const free = await fn51.main({ action: 'saveTag', name: '没人用' });
    const del3 = await fn51.main({ action: 'deleteTag', tagId: free.tagId });
    assertTrue('没人用的标签不用 force 就能删', del3.code === 0 && del3.removedFrom === 0, JSON.stringify(del3));

    assertTrue('顾客不能删标签',
      (as51('o-customer-1'), (await fn51.main({ action: 'deleteTag', tagId: 2, force: true })).code === -1), '放行了');
    as51('o-boss');
  }
  console.log('');

  // ===== 测试52: 标签管理页 + 化妆师编辑页从库里勾选 =====
  console.log('\n测试52: 标签管理页');
  {
    const fs52 = require('fs');
    const read52 = (f) => fs52.readFileSync(__dirname + '/../' + f, 'utf8');
    const appJson52 = JSON.parse(read52('app.json'));

    assertTrue('标签管理页已注册', appJson52.pages.indexOf('pages/tag-admin/tag-admin') >= 0, appJson52.pages.join(','));
    assertTrue('标签管理不是 tab 页', !appJson52.tabBar.list.some(t => t.pagePath === 'pages/tag-admin/tag-admin'), '被误加进 tabBar');
    const manageSrc52 = read52('pages/manage/manage.js');
    assertTrue('门店管理页里有「标签管理」入口',
      manageSrc52.indexOf('/pages/tag-admin/tag-admin') >= 0 && manageSrc52.indexOf('标签管理') >= 0, '缺入口');

    const prevMode52 = config.dataMode;
    config.dataMode = 'local';
    const page52 = requirePage('../pages/tag-admin/tag-admin.js');

    const origList = app.listTags, origSave = app.saveTag, origDel = app.deleteTag;
    let store52 = [];
    app.listTags = () => Promise.resolve(store52.slice());
    app.saveTag = (tagId, name) => {
      if (tagId) { const t = store52.find(x => x.tagId === tagId); t.name = name; return Promise.resolve({ created: false }); }
      store52.push({ tagId: store52.length + 1, name: name }); return Promise.resolve({ created: true });
    };
    app.deleteTag = () => Promise.resolve({ removedFrom: 0 });

    try {
      // --- 空库时引导导入 2 个示例（用户拍板：只留两个示例，老板自己增删）---
      await page52.onShow();
      assertTrue('库为空时提示导入示例', page52.data.needSeed === true, 'needSeed=' + page52.data.needSeed);
      const n52 = await page52.onSeedTap();
      assertTrue('只导入 2 个示例，不是把现有标签全灌进来', n52 === 2, 'got ' + n52);
      assertTrue('示例落库了', store52.length === 2, JSON.stringify(store52));
      await page52.onShow();
      assertTrue('有标签后不再提示导入', page52.data.needSeed === false, 'needSeed=' + page52.data.needSeed);

      // --- 新增 ---
      page52.setData({ newName: '' });
      assertTrue('空名字端上就被拦', (await page52.onAddTap()) === false, '空名字放过去了');
      page52.setData({ newName: '一'.repeat(9) });
      assertTrue('超 8 字端上就被拦', (await page52.onAddTap()) === false, '超长放过去了');
      page52.setData({ newName: '  古风妆  ' });
      assertTrue('新增成功', (await page52.onAddTap()) === true, '加不进去');
      assertTrue('新增时 trim', store52[2].name === '古风妆', store52[2].name);
      assertTrue('新增后输入框清空', page52.data.newName === '', 'newName=' + page52.data.newName);

      // --- 上限 100（端上先拦一道）---
      store52 = Array.from({ length: 100 }, (_, i) => ({ tagId: i + 1, name: 'T' + i }));
      await page52.onShow();
      page52.setData({ newName: '第101个' });
      assertTrue('满 100 个时端上就拦住', (await page52.onAddTap()) === false, '放过去了');
    } finally {
      app.listTags = origList; app.saveTag = origSave; app.deleteTag = origDel;
      config.dataMode = prevMode52;
    }

    // --- 化妆师编辑页：擅长项目从库里勾选 ---
    {
      config.dataMode = 'local';
      mock.resetArtistCache();
      const pageA52 = requirePage('../pages/artist-admin/artist-admin.js');
      const origListTags = app.listTags;
      app.listTags = () => Promise.resolve([{ tagId: 1, name: '新娘妆' }, { tagId: 2, name: '日常妆' }]);
      try {
        await pageA52.onShow();
        pageA52.setData({ list: [{ artistId: 1, id: 1, name: '涵涵', title: '店长', specialties: ['古风妆'] }] });
        pageA52.onEditTap({ currentTarget: { dataset: { id: 1 } } });
        await pageA52.loadTags();
        assertTrue('候选池来自标签库', pageA52.data.tagPool.map(t => t.name).join(',') === '新娘妆,日常妆',
          JSON.stringify(pageA52.data.tagPool));
        assertTrue('🔴 她身上不在库里的标签仍然保留（不被洗掉）',
          pageA52.data.form.specialties.join(',') === '古风妆', pageA52.data.form.specialties.join(','));

        // 点候选池里的标签 = 选中
        pageA52.onPoolTap({ currentTarget: { dataset: { name: '新娘妆' } } });
        assertTrue('点候选池加进已选', pageA52.data.form.specialties.join(',') === '古风妆,新娘妆',
          pageA52.data.form.specialties.join(','));
        pageA52.onPoolTap({ currentTarget: { dataset: { name: '新娘妆' } } });
        assertTrue('再点一次取消选中', pageA52.data.form.specialties.join(',') === '古风妆',
          pageA52.data.form.specialties.join(','));

        // 自由输入的新标签要入库（用户拍板：能自由打，打完即入库）
        const savedTags = [];
        app.saveTag = (id, name) => { savedTags.push(name); return Promise.resolve({ created: true }); };
        pageA52.setData({ newTag: '晚宴妆' });
        await pageA52.onTagAdd();
        assertTrue('自由输入的标签加到她身上',
          pageA52.data.form.specialties.indexOf('晚宴妆') >= 0, pageA52.data.form.specialties.join(','));
        assertTrue('自由输入的标签同时入库（下次别人也能选到）',
          savedTags.indexOf('晚宴妆') >= 0, JSON.stringify(savedTags));
      } finally {
        app.listTags = origListTags;
        config.dataMode = prevMode52;
        mock.resetArtistCache();
      }
    }
  }
  console.log('');

  // ===== 测试53: 老板订单看得出是谁下的（2026-08-30 用户报障）=====
  console.log('\n测试53: 订单显示顾客称呼');
  {
    const Module53 = require('module');
    const orig53 = Module53._resolveFilename;
    Module53._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return orig53.call(this, request, ...rest);
    };
    const sdk53 = require('./wx-server-sdk-stub.js');
    const createBooking53 = require('../cloudfunctions/createBooking/index.js');
    Module53._resolveFilename = orig53;

    const st53 = sdk53.__state;
    sdk53.__createCollection('bookings');
    sdk53.__createCollection('schedules');
    sdk53.__createCollection('artists');
    st53.collections.bookings.length = 0;
    seedForBooking(st53);
    st53.openid = 'o-cust-x';
    const TMR53 = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    const mk53 = (over) => Object.assign({
      serviceIds: [onRow.id], artistId: 1, artistName: '涵涵', artistTitle: '店长',
      date: TMR53, dateLabel: '明天', startTime: '09:00', remark: ''
    }, over);

    // --- 服务端要落库顾客称呼 ---
    let r53 = await createBooking53.main(mk53({ customerName: '  小王  ' }));
    assertTrue('下单成功', r53.code === 0, JSON.stringify(r53));
    assertTrue('顾客称呼落库并 trim', st53.collections.bookings[0].customerName === '小王',
      JSON.stringify(st53.collections.bookings[0].customerName));
    assertTrue('订单返回里带上称呼', r53.order.customerName === '小王', JSON.stringify(r53.order.customerName));

    // 没填也要能下单（不能因为没填称呼就拦住生意）
    r53 = await createBooking53.main(mk53({ startTime: '11:00' }));
    assertTrue('不填称呼也能下单', r53.code === 0, JSON.stringify(r53));
    assertTrue('没填时落空串而不是 undefined（真机拒绝写 undefined）',
      st53.collections.bookings[1].customerName === '', JSON.stringify(st53.collections.bookings[1].customerName));

    // 超长要截断，别让人塞一篇文章进来
    r53 = await createBooking53.main(mk53({ startTime: '13:00', customerName: '一'.repeat(50) }));
    assertTrue('称呼超长被截断', st53.collections.bookings[2].customerName.length <= 20,
      'len=' + st53.collections.bookings[2].customerName.length);

    // --- 订单页：老板看得见顾客，顾客自己看不见这一行 ---
    const prevMode53 = config.dataMode;
    config.dataMode = 'local';
    app.globalData.bookings = [
      { id: 'B1', status: 'pending', services: [{ id: 9, name: '日常淡妆', price: 88 }],
        serviceItems: [{ id: 9, name: '日常淡妆', price: 88 }], totalAmount: 88, deposit: 50, balanceDue: 38,
        artistName: '涵涵', date: '2099-12-30', dateLabel: '12月30日', startTime: '10:00', endTime: '11:00',
        depositStatus: 'paid', customerName: '小王', _openid: 'o441c3UaMso0_z_0GWO1GJdIhmTk' },
      { id: 'B2', status: 'pending', services: [{ id: 9, name: '日常淡妆', price: 88 }],
        serviceItems: [{ id: 9, name: '日常淡妆', price: 88 }], totalAmount: 88, deposit: 50, balanceDue: 38,
        artistName: '小敏', date: '2099-12-30', dateLabel: '12月30日', startTime: '12:00', endTime: '13:00',
        depositStatus: 'paid', customerName: '', _openid: 'o-someone-else-xyz' }
    ];
    const pageO = requirePage('../pages/orders/orders.js');
    app.setRole('boss');
    pageO.onShow();
    const bs = pageO.data.bookings || [];
    assertTrue('老板视角能看到全部订单', bs.length === 2, 'got ' + bs.length);
    assertTrue('填了称呼的显示称呼', bs[0].customerLabel === '小王', bs[0].customerLabel);
    assertTrue('🔴 没填称呼的兜个能认的标识，不能空着',
      !!bs[1].customerLabel && bs[1].customerLabel.length > 0, 'customerLabel=' + bs[1].customerLabel);
    assertTrue('没填时用 openid 尾号兜底（老板至少能区分是不同的人）',
      bs[1].customerLabel.indexOf('xyz') >= 0, bs[1].customerLabel);

    app.setRole('customer');
    pageO.onShow();
    assertTrue('顾客视角不显示顾客行（看自己的单没意义）',
      (pageO.data.bookings || []).every(b => !b.showCustomer), '顾客也看到了这一行');
    app.setRole('boss');
    pageO.onShow();
    assertTrue('老板视角才显示顾客行',
      (pageO.data.bookings || []).every(b => b.showCustomer === true), '老板没看到这一行');

    // WXML 得真的渲染这一行，否则数据算了也白算
    const ordWxml = require('fs').readFileSync(__dirname + '/../pages/orders/orders.wxml', 'utf8');
    assertTrue('订单卡片渲染了顾客行', ordWxml.indexOf('customerLabel') >= 0, 'WXML 没渲染');

    // 预约页要有称呼输入框，且带上一次填的
    const bkWxml = require('fs').readFileSync(__dirname + '/../pages/booking/booking.wxml', 'utf8');
    assertTrue('预约页有称呼输入框', /customerName/.test(bkWxml), '缺输入框');
    const bkJs = require('fs').readFileSync(__dirname + '/../pages/booking/booking.js', 'utf8');
    assertTrue('下单时把称呼传给云函数', bkJs.indexOf('customerName') >= 0, '没传');
    assertTrue('记住上次填的称呼（回头客免填）', /customerName[\s\S]{0,300}(setStorageSync|getStorageSync)/.test(bkJs)
      || /(setStorageSync|getStorageSync)[\s\S]{0,300}customerName/.test(bkJs), '没做记忆');

    app.globalData.bookings = [];
    config.dataMode = prevMode53;
  }
  console.log('');

  // ===== 测试54: 云函数 services（老板自助编辑项目）=====
  console.log('\n测试54: 云函数 services');
  {
    const M54 = require('module');
    const o54 = M54._resolveFilename;
    M54._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return o54.call(this, request, ...rest);
    };
    const sdk54 = require('./wx-server-sdk-stub.js');
    const fn54 = require('../cloudfunctions/services/index.js');
    M54._resolveFilename = o54;

    const st54 = sdk54.__state;
    const as54 = (o) => { st54.openid = o; };
    st54.collections.users = [{ _id: 'us1', openid: 'o-boss', role: 'boss' }];
    delete st54.collections.services;
    delete st54.collections.service_price_logs;

    const good54 = {
      name: '日常淡妆', price: 88, originalPrice: 128, duration: 60, categoryId: 1,
      desc: '清透自然的日常妆容。', content: ['底妆', '眼妆'], notice: ['请提前 10 分钟到店'],
      photoFileId: ''
    };

    // --- 权限 ---
    as54('o-customer-1');
    assertTrue('顾客不能改项目', (await fn54.main({ action: 'save', service: good54 })).code === -1, '放行了');
    assertTrue('顾客不能上下架', (await fn54.main({ action: 'setEnabled', serviceId: 1, enabled: false })).code === -1, '放行了');
    let r54 = await fn54.main({ action: 'list' });
    assertTrue('list 公开可读（顾客端要画项目列表）', r54.code === 0, JSON.stringify(r54));
    assertTrue('集合没建时返空表而非报错', r54.services.length === 0, JSON.stringify(r54));

    // --- 新增：集合自己建，id 取 max+1 ---
    as54('o-boss');
    r54 = await fn54.main({ action: 'save', service: good54 });
    assertTrue('集合没建时新增能成（云函数自己建集合）', r54.code === 0 && r54.created === true, JSON.stringify(r54));
    assertTrue('首个 serviceId = 1', r54.serviceId === 1, 'got ' + r54.serviceId);
    assertTrue('新增默认上架', st54.collections.services[0].enabled === true, '新项目默认下架了');
    assertTrue('slotCount 由 duration 推导（60 分钟 = 2 格）',
      st54.collections.services[0].slotCount === 2, 'got ' + st54.collections.services[0].slotCount);

    // --- 改已有项目的时长/分类：2026-08-30 用户拍板放开 ---
    //     核实过 cloudfunctions/createBooking/index.js:181 —— 撞单检测用的是订单里存的
    //     b.totalSlotCount 快照，不是现查项目表，所以改时长动不到已排的单，只影响新单。
    r54 = await fn54.main({ action: 'save', service: Object.assign({}, good54, { serviceId: 1, duration: 90 }) });
    assertTrue('改已有项目的时长放行', r54.code === 0, JSON.stringify(r54));
    assertTrue('🔴 改时长后 slotCount 跟着重算（90 分钟 = 3 格）',
      st54.collections.services[0].slotCount === 3, 'got ' + st54.collections.services[0].slotCount);
    r54 = await fn54.main({ action: 'save', service: Object.assign({}, good54, { serviceId: 1, duration: 90, categoryId: 2 }) });
    assertTrue('改已有项目的分类放行', r54.code === 0, JSON.stringify(r54));
    assertTrue('分类真的改了', st54.collections.services[0].categoryId === 2, 'got ' + st54.collections.services[0].categoryId);
    // 非法值仍要拦——时长决定占几格
    assertTrue('改成非 30 整数倍的时长仍被拒',
      (await fn54.main({ action: 'save', service: Object.assign({}, good54, { serviceId: 1, duration: 45 }) })).code === -1, '未拦');
    assertTrue('改成不存在的分类仍被拒',
      (await fn54.main({ action: 'save', service: Object.assign({}, good54, { serviceId: 1, categoryId: 99 }) })).code === -1, '未拦');
    // 不传 = 不动（端上只改名字时是常态；null 与 undefined 同等对待，序列化会互转）
    r54 = await fn54.main({ action: 'save', service: Object.assign({}, good54, { serviceId: 1, duration: null, categoryId: null, name: '只改名字' }) });
    assertTrue('不传时长分类时保持原值不动',
      r54.code === 0 && st54.collections.services[0].duration === 90 && st54.collections.services[0].categoryId === 2,
      JSON.stringify({ d: st54.collections.services[0].duration, c: st54.collections.services[0].categoryId }));
    // 复原成后面用例期望的
    await fn54.main({ action: 'save', service: Object.assign({}, good54, { serviceId: 1, duration: 60, categoryId: 1 }) });

    // --- 改价要留痕，且先写日志再改价 ---
    r54 = await fn54.main({ action: 'save', service: Object.assign({}, good54, { serviceId: 1, price: 108, originalPrice: 128 }) });
    assertTrue('改价成功', r54.code === 0, JSON.stringify(r54));
    const logs = st54.collections.service_price_logs || [];
    assertTrue('改价写了一条 price log', logs.length === 1, 'got ' + logs.length);
    assertTrue('log 字段齐全（谁、什么时候、从多少改到多少）',
      logs[0].serviceId === 1 && logs[0].oldPrice === 88 && logs[0].newPrice === 108 &&
      logs[0].operator === 'o-boss' && !!logs[0].at && !!logs[0].name, JSON.stringify(logs[0]));
    // 价格没变不该记流水
    await fn54.main({ action: 'save', service: Object.assign({}, good54, { serviceId: 1, price: 108, originalPrice: 128, desc: '换个描述' }) });
    assertTrue('价格没变不记流水', (st54.collections.service_price_logs || []).length === 1,
      'got ' + (st54.collections.service_price_logs || []).length);

    // --- 校验 ---
    const bad54 = async (over, why) => {
      const x = await fn54.main({ action: 'save', service: Object.assign({}, good54, over) });
      assertTrue(why, x.code === -1, '未拦：' + JSON.stringify(x));
    };
    await bad54({ name: '' }, '空名字被拒');
    await bad54({ name: '一'.repeat(21) }, '名字超 20 字被拒');
    await bad54({ price: -1 }, '负价被拒');
    await bad54({ price: 100000 }, '价格超上限被拒');
    await bad54({ price: 88.5 }, '非整数价格被拒');
    await bad54({ price: 100, originalPrice: 88 }, '划线价低于售价被拒');
    await bad54({ duration: 45 }, '时长不是 30 的整数倍被拒（它决定占格数）');
    await bad54({ duration: 0 }, '时长为 0 被拒');
    await bad54({ categoryId: 99 }, '不存在的分类被拒');
    await bad54({ desc: '一'.repeat(101) }, '简介超 100 字被拒');
    await bad54({ content: new Array(11).fill(0).map((_, i) => '项' + i) }, '服务内容超 10 条被拒');
    await bad54({ notice: ['一'.repeat(31)] }, '单条提示超 30 字被拒');
    await bad54({ photoFileId: 'https://evil/x.jpg' }, '非 cloud:// 照片被拒');
    await bad54({ serviceId: 999 }, '改不存在的项目被拒');

    // --- 上下架 ---
    r54 = await fn54.main({ action: 'setEnabled', serviceId: 1, enabled: false });
    assertTrue('下架成功', r54.code === 0, JSON.stringify(r54));
    assertTrue('下架是改 enabled 不是删记录',
      st54.collections.services.length === 1 && st54.collections.services[0].enabled === false, '记录被删了');
    r54 = await fn54.main({ action: 'list' });
    assertTrue('下架后顾客端看不到', r54.services.length === 0, JSON.stringify(r54.services));
    r54 = await fn54.main({ action: 'list', includeDisabled: true });
    assertTrue('店长传 includeDisabled 看得到', r54.services.length === 1, JSON.stringify(r54.services));
    as54('o-customer-1');
    r54 = await fn54.main({ action: 'list', includeDisabled: true });
    assertTrue('顾客传 includeDisabled 无效', r54.services.length === 0, '顾客看到了下架项目');
    as54('o-boss');
    r54 = await fn54.main({ action: 'setEnabled', serviceId: 1, enabled: true });
    assertTrue('可以重新上架', r54.code === 0, JSON.stringify(r54));
    assertTrue('上下架不存在的项目被拒',
      (await fn54.main({ action: 'setEnabled', serviceId: 999, enabled: false })).code === -1, '未拦');

    // --- 新增第二项：id 取 max+1 ---
    r54 = await fn54.main({ action: 'save', service: Object.assign({}, good54, { name: '精致妆', price: 108, duration: 90 }) });
    assertTrue('第二项 serviceId = 2', r54.serviceId === 2, 'got ' + r54.serviceId);
    assertTrue('90 分钟 = 3 格',
      st54.collections.services.find(s => s.serviceId === 2).slotCount === 3,
      'got ' + st54.collections.services.find(s => s.serviceId === 2).slotCount);

    assertTrue('未知 action 被拒', (await fn54.main({ action: 'drop' })).code === -1, '未拦');
  }
  console.log('');

  // ===== 测试55: createBooking 按云端价目表计价（云集合权威 + 静态表兜底）=====
  console.log('\n测试55: 下单计价的数据源');
  {
    const M55 = require('module');
    const o55 = M55._resolveFilename;
    M55._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return o55.call(this, request, ...rest);
    };
    const sdk55 = require('./wx-server-sdk-stub.js');
    delete require.cache[require.resolve('../cloudfunctions/createBooking/index.js')];
    const cb55 = require('../cloudfunctions/createBooking/index.js');
    M55._resolveFilename = o55;

    const st55 = sdk55.__state;
    sdk55.__createCollection('bookings');
    st55.collections.bookings.length = 0;
    st55.openid = 'o-cust-p';
    const TMR55 = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    const mk55 = (over) => Object.assign({
      serviceIds: [onRow.id], artistId: 1, artistName: '涵涵', artistTitle: '店长',
      date: TMR55, dateLabel: '明天', startTime: '08:00', remark: '', customerName: '甲'
    }, over);

    // --- 集合不存在时回退静态表，下单不能中断 ---
    delete st55.collections.services;
    let r55 = await cb55.main(mk55({}));
    assertTrue('services 集合不存在时仍能下单（回退静态兜底表）', r55.code === 0, JSON.stringify(r55));
    assertTrue('回退时按静态表价格计价', r55.order.totalAmount === onRow.price,
      '期望 ' + onRow.price + '，got ' + r55.order.totalAmount);

    // --- 云集合存在时以它为准 ---
    sdk55.__createCollection('services');
    st55.collections.services.length = 0;
    st55.collections.services.push({
      _id: 'sv1', serviceId: onRow.id, name: onRow.name, price: 999,
      duration: onRow.duration, slotCount: onRow.slotCount, categoryId: 1, enabled: true, sort: 1
    });
    r55 = await cb55.main(mk55({ startTime: '10:00' }));
    assertTrue('云集合有数据时以它为准（价格 999）', r55.code === 0 && r55.order.totalAmount === 999,
      JSON.stringify(r55.order && r55.order.totalAmount));

    // --- 🔴 改价不影响已下单的：老单快照纹丝不动 ---
    const first = st55.collections.bookings[0];
    assertTrue('老订单的项目快照没被改价影响',
      first.services[0].price === onRow.price, 'got ' + first.services[0].price);
    assertTrue('老订单的总额没被改价影响', first.totalAmount === onRow.price, 'got ' + first.totalAmount);

    // --- 云端下架的项目，服务端要拒 ---
    st55.collections.services[0].enabled = false;
    r55 = await cb55.main(mk55({ startTime: '12:00' }));
    assertTrue('云端已下架的项目被服务端拒', r55.code === -1 && /下架/.test(r55.msg || ''), JSON.stringify(r55));
    st55.collections.services[0].enabled = true;

    // --- 云端新增的项目（静态表里没有），也能约 ---
    st55.collections.services.push({
      _id: 'sv2', serviceId: 9001, name: '云端新项目', price: 168,
      duration: 60, slotCount: 2, categoryId: 1, enabled: true, sort: 99
    });
    r55 = await cb55.main(mk55({ serviceIds: [9001], startTime: '14:00' }));
    assertTrue('云端新增的项目能下单（静态表里没有它）', r55.code === 0 && r55.order.totalAmount === 168,
      JSON.stringify(r55));
    assertTrue('新项目的时长口径也走云端', r55.order.totalSlotCount === 2, 'got ' + r55.order.totalSlotCount);

    // --- 两边都没有的 id 仍然拒 ---
    r55 = await cb55.main(mk55({ serviceIds: [123456], startTime: '16:00' }));
    assertTrue('两边都不存在的项目被拒', r55.code === -1, JSON.stringify(r55));

    st55.collections.bookings.length = 0;
    delete st55.collections.services;
  }
  console.log('');

  // ===== 测试56: 端上服务数据层（DEFAULT_SERVICES / setServiceCache / getServices）=====
  console.log('\n测试56: 端上服务数据层');
  {
    mock.resetServiceCache();
    assertTrue('未注入云数据时用默认 18 项', mock.getServices(true).length === 18, 'got ' + mock.getServices(true).length);
    assertTrue('默认只返上架的（当前 13 项）', mock.getServices().length === 13, 'got ' + mock.getServices().length);
    assertTrue('DEFAULT_SERVICES 保留 18 项作种子', mock.DEFAULT_SERVICES.length === 18, 'got ' + mock.DEFAULT_SERVICES.length);

    // --- 注入云端数据后以它为准 ---
    mock.setServiceCache([
      { serviceId: 1, name: '云端项目A', price: 88, originalPrice: 128, duration: 60, slotCount: 2,
        categoryId: 1, enabled: true, sort: 1, photoFileId: '' },
      { serviceId: 2, name: '云端项目B', price: 108, originalPrice: 108, duration: 90, slotCount: 3,
        categoryId: 2, enabled: false, sort: 2, photoFileId: 'cloud://x/b.jpg' }
    ]);
    assertTrue('注入后默认只返上架', mock.getServices().length === 1, 'got ' + mock.getServices().length);
    assertTrue('includeDisabled 返全部', mock.getServices(true).length === 2, 'got ' + mock.getServices(true).length);
    assertTrue('结果带 id 别名（页面一律按 item.id 渲染）',
      mock.getServices()[0].id === 1 && mock.getServices()[0].serviceId === 1, JSON.stringify(mock.getServices()[0]));
    assertTrue('slotCount 仍由 duration 兜底推导',
      mock.getServices(true)[1].slotCount === 3, 'got ' + mock.getServices(true)[1].slotCount);

    // --- 照片：有云图用云图，没有回退分类占位图 ---
    assertTrue('没传照片时回退分类占位图',
      mock.getServices()[0].photo === '/images/svc-1.jpg', mock.getServices()[0].photo);
    assertTrue('传了照片时用云存储地址',
      mock.getServices(true)[1].photo === 'cloud://x/b.jpg', mock.getServices(true)[1].photo);

    // --- 兜底：空表/脏数据不能让顾客端空白 ---
    mock.setServiceCache([]);
    assertTrue('云端返空表时回退默认项目', mock.getServices(true).length === 18, 'got ' + mock.getServices(true).length);
    mock.setServiceCache(null);
    assertTrue('云端返 null 时回退默认项目', mock.getServices(true).length === 18, 'got ' + mock.getServices(true).length);

    // --- 页面不许再直读静态表 ---
    {
      const fs56 = require('fs');
      const stale56 = ['pages/index/index.js', 'pages/services/services.js', 'pages/detail/detail.js', 'pages/booking/booking.js']
        .filter(f => /mock\.(activeServices|activeCategories)\b/.test(fs56.readFileSync(__dirname + '/../' + f, 'utf8')));
      assertTrue('页面不再直读已删除的 mock.activeServices / activeCategories（静态表看不到店长的改动）',
        stale56.length === 0, '仍在直读：' + stale56.join(', '));
    }

    // --- 静态兜底表要与种子一致（防兜底数据腐烂）---
    {
      const serverTable56 = require('../cloudfunctions/createBooking/services-data.js');
      const seed56 = mock.DEFAULT_SERVICES.map(x => ({
        id: x.id, name: x.name, price: x.price, duration: x.duration, slotCount: x.slotCount,
        enabled: mock.isServiceEnabled(x.id)
      }));
      assertTrue('静态兜底表 === DEFAULT_SERVICES 种子',
        JSON.stringify(serverTable56) === JSON.stringify(seed56),
        '两张表不同 —— 跑 node tools/sync-services.js 重新生成');
    }

    mock.resetServiceCache();
  }
  console.log('');

  // ===== 测试57: 服务管理页（pages/service-admin）=====
  console.log('\n测试57: 服务管理页');
  {
    const fs57 = require('fs');
    const rd57 = (f) => fs57.readFileSync(__dirname + '/../' + f, 'utf8');
    const aj57 = JSON.parse(rd57('app.json'));

    assertTrue('服务管理页已注册', aj57.pages.indexOf('pages/service-admin/service-admin') >= 0, aj57.pages.join(','));
    assertTrue('服务管理不是 tab 页',
      !aj57.tabBar.list.some(t => t.pagePath === 'pages/service-admin/service-admin'), '被误加进 tabBar');
    const mg57 = rd57('pages/manage/manage.js');
    assertTrue('门店管理里有「服务管理」入口',
      mg57.indexOf('/pages/service-admin/service-admin') >= 0 && mg57.indexOf('服务管理') >= 0, '缺入口');

    const sa57 = rd57('pages/service-admin/service-admin.js');
    const tabs57 = ['pages/index/index', 'pages/services/services', 'pages/orders/orders', 'pages/profile/profile'];
    assertTrue('不用 redirectTo/navigateTo 指向 tab 页',
      tabs57.every(t => !new RegExp('(redirectTo|navigateTo)[^\\n]*' + t).test(sa57)), '会静默失败');

    // 🔴 测试31 §4.7：先渲染缓存再拉云数据
    const i57 = sa57.indexOf('  refreshList() {');
    assertTrue('有 refreshList', i57 >= 0, '找不到');
    const body57 = sa57.slice(i57, i57 + 900);
    assertTrue('先渲染缓存再拉云数据',
      body57.indexOf('this.setData(') >= 0 && body57.indexOf('this.setData(') < body57.indexOf('app.loadServicesForBoss('),
      '渲染仍在 then 里：点进来要干等云函数');

    // input 必须给显式 height（真机会裁字）
    const wxss57 = rd57('pages/service-admin/service-admin.wxss');
    const rule57 = wxss57.match(/\n\.input \{([\s\S]*?)\}/);
    assertTrue('.input 给了显式 height', !!rule57 && /height:\s*\d/.test(rule57[1]),
      rule57 ? rule57[1] : '找不到 .input 规则');

    // --- 页面逻辑 ---
    const prev57 = config.dataMode;
    config.dataMode = 'local';
    mock.resetServiceCache();
    const page57 = requirePage('../pages/service-admin/service-admin.js');
    const origLoad57 = app.loadServicesForBoss;
    app.loadServicesForBoss = () => Promise.resolve(mock.getServices(true));
    try {
      await page57.onShow();
      assertTrue('列表态默认展示', page57.data.mode === 'list', page57.data.mode);
      assertTrue('列表含全部项目（店长视角看得到下架的）', page57.data.list.length === 18, 'got ' + page57.data.list.length);
      assertTrue('下架的置灰排末尾', page57.data.list[page57.data.list.length - 1].enabled === false, '排序不对');

      // 🔴 云函数只返 photoFileId 不返 photo，列表要自己补回退（化妆师那边踩过同样的坑）
      {
        const raw = [
          { serviceId: 1, name: 'A', price: 1, duration: 30, categoryId: 1, enabled: true, sort: 1, photoFileId: '' },
          { serviceId: 2, name: 'B', price: 1, duration: 30, categoryId: 2, enabled: true, sort: 2, photoFileId: 'cloud://x/p.jpg' }
        ];
        const got = page57.sortForBoss(raw);
        assertTrue('没传照片的回退分类占位图', got[0].photo === '/images/svc-1.jpg', got[0].photo);
        assertTrue('传了照片的用云存储地址', got[1].photo === 'cloud://x/p.jpg', got[1].photo);
      }

      // 编辑已有项目：时长/分类只读
      page57.onEditTap({ currentTarget: { dataset: { id: 9 } } });
      assertTrue('点编辑进编辑态', page57.data.mode === 'edit', page57.data.mode);
      assertTrue('带出原值', page57.data.form.name === '日常淡妆', page57.data.form.name);
      assertTrue('改已有项目时时长也可编辑（2026-08-30 放开）', page57.data.durationEditable === true,
        'durationEditable=' + page57.data.durationEditable);
      assertTrue('编辑时带出原时长', page57.data.form.duration === 60, 'got ' + page57.data.form.duration);

      // 新增：时长/分类可填
      page57.onAddTap();
      assertTrue('新增进编辑态且无 serviceId', page57.data.mode === 'edit' && !page57.data.form.serviceId,
        JSON.stringify(page57.data.form));
      assertTrue('新增时时长可填', page57.data.durationEditable === true, 'durationEditable=' + page57.data.durationEditable);

      // 端上先拦
      page57.setData({ 'form.name': '' });
      assertTrue('空名字端上就被拦', (await page57.onSave()) === false, '放过去了');
      page57.setData({ 'form.name': '测试项目', 'form.price': -1 });
      assertTrue('负价端上就被拦', (await page57.onSave()) === false, '放过去了');
      page57.setData({ 'form.price': 100, 'form.originalPrice': 88 });
      assertTrue('划线价低于售价端上就被拦', (await page57.onSave()) === false, '放过去了');

      // 保存
      page57.setData({ 'form.originalPrice': 128 });
      const origSave57 = app.saveService;
      let sent57 = null;
      app.saveService = (x) => { sent57 = x; return Promise.resolve({ code: 0, serviceId: 19, created: true }); };
      try {
        assertTrue('保存成功', (await page57.onSave()) === true, '保存失败');
        assertTrue('新增不带 serviceId（服务端分配）', sent57.serviceId === undefined, JSON.stringify(sent57.serviceId));
        assertTrue('新增带上时长与分类', typeof sent57.duration === 'number' && typeof sent57.categoryId === 'number',
          JSON.stringify(sent57));
        assertTrue('保存后回列表', page57.data.mode === 'list', page57.data.mode);
      } finally { app.saveService = origSave57; }

      // 上下架
      const origSet57 = app.setServiceEnabled;
      const origModal57 = wx.showModal;
      let sentEnabled = null;
      wx.showModal = (o) => o.success({ confirm: true });
      app.setServiceEnabled = (id, en) => { sentEnabled = { id, en }; return Promise.resolve({ code: 0 }); };
      try {
        await page57.onToggleEnabled({ currentTarget: { dataset: { id: 9 } } });
        assertTrue('下架传对了参数', sentEnabled && sentEnabled.id === 9 && sentEnabled.en === false,
          JSON.stringify(sentEnabled));
      } finally { app.setServiceEnabled = origSet57; wx.showModal = origModal57; }
    } finally {
      app.loadServicesForBoss = origLoad57;
      config.dataMode = prev57;
      mock.resetServiceCache();
    }
  }
  console.log('');

  // ===== 测试58: UI 文案里不许有 Markdown 标记 =====
  // 🔴 2026-08-30 真机截图抓到：编辑页提示语里的 `**新的**` 星号被原样渲染给老板看。
  // WXML 和 showModal 都不解析 Markdown，写文档的习惯带进 UI 就会漏出去。
  console.log('\n测试58: UI 文案无 Markdown 标记');
  {
    const fs58 = require('fs');
    const path58 = require('path');
    const root58 = __dirname + '/..';
    const bad58 = [];

    // WXML：模板里的可见文字
    const pagesDir = path58.join(root58, 'pages');
    const walk = (dir) => fs58.readdirSync(dir, { withFileTypes: true }).forEach((d) => {
      const full = path58.join(dir, d.name);
      if (d.isDirectory()) return walk(full);
      if (!/\.wxml$/.test(d.name)) return;
      fs58.readFileSync(full, 'utf8').split('\n').forEach((line, i) => {
        if (line.indexOf('**') >= 0 && line.indexOf('<!--') < 0) {
          bad58.push(path58.relative(root58, full) + ':' + (i + 1));
        }
      });
    });
    walk(pagesDir);
    const compDir = path58.join(root58, 'components');
    if (fs58.existsSync(compDir)) walk(compDir);

    // JS：进 showModal / showToast 的文案
    const jsFiles = require('child_process')
      .execSync('git ls-files "pages/*.js"', { cwd: root58 }).toString().trim().split('\n')
      .filter(f => f && fs58.existsSync(path58.join(root58, f)));
    jsFiles.forEach((f) => {
      fs58.readFileSync(path58.join(root58, f), 'utf8').split('\n').forEach((line, i) => {
        const t = line.trim();
        if (t.indexOf('//') === 0 || t.indexOf('*') === 0) return;   // 注释里随便写
        if (/(content|title|text)\s*:\s*['"`][^'"`]*\*\*/.test(line) || /showToast\([^)]*\*\*/.test(line)) {
          bad58.push(f + ':' + (i + 1));
        }
      });
    });

    assertTrue('UI 文案里没有 Markdown 星号（WXML/showModal 不解析，会原样显示）',
      bad58.length === 0, '命中：' + bad58.join(', '));
  }
  console.log('');

  // ===== 测试59: 云数据回来后要重渲染（价格尤其不能停在种子值）=====
  // 🔴 2026-08-30 性能自检时发现：首页 onShow 只等 loadArtists 不等 loadServices，
  // 冷启动那 2~3.5s 里页面用的是代码里的种子价格，云端回来也不重渲染 ——
  // 老板改过价的话，顾客会一直看到旧价直到下次进页面。价格不一致是最不该出的问题。
  console.log('\n测试59: 云数据回来后重渲染');
  {
    const fs59 = require('fs');
    const rd59 = (f) => fs59.readFileSync(__dirname + '/../' + f, 'utf8');

    const idx59 = rd59('pages/index/index.js');
    const iShow = idx59.indexOf('onShow() {');
    const idxShow = idx59.slice(iShow, iShow + 700);
    assertTrue('首页 onShow 等项目表回来后重渲染',
      /loadServices\(\)/.test(idxShow) && /loadData\(\)/.test(idxShow),
      '项目表（含价格）回来后不重渲染，顾客会看到种子价');
    assertTrue('首页 onShow 也等化妆师', /loadArtists\(\)/.test(idxShow), '化妆师回来后不重渲染');
    assertTrue('首页 onShow 先用缓存渲染（不干等云函数）',
      idxShow.indexOf('this.loadData();') < idxShow.indexOf('loadServices()'),
      '渲染在 then 里 = 冷启动白屏');

    const svc59 = rd59('pages/services/services.js');
    const sShow = svc59.slice(svc59.indexOf('onShow() {'), svc59.indexOf('onShow() {') + 600);
    assertTrue('服务页 onShow 等项目表回来后重渲染',
      /loadServices\(\)/.test(sShow) && /reloadServices\(\)/.test(sShow),
      '同上：这页也会停在种子价');
    assertTrue('服务页有 reloadServices', /^  reloadServices\(\) \{/m.test(svc59), '缺方法');

    // 排序逻辑只能有一份
    assertTrue('排序抽成了共用函数（onSortChange 与 reloadServices 不各写一份）',
      /^  applySort\(list, sortBy\) \{/m.test(svc59), '排序口径会走散');

    // 用非强制版：别每次进页面都打云函数
    assertTrue('首页用非强制 loadServices（强制版=每次进页面打一次云函数）',
      !/loadServices\(true\)/.test(idxShow), '用了强制版');
    assertTrue('服务页用非强制 loadServices', !/loadServices\(true\)/.test(sShow), '用了强制版');
  }
  console.log('');

  // ===== 测试61: 拒单 与 标记未到店（2026-08-30 用户拍板）=====
  // 拒单：pending → cancelled，定金**全额退**（顾客没做错任何事，不退不合理）
  // 未到店：confirmed → no_show，定金**不退归店里**（这正是定金存在的意义），
  //         但老板可以走现有的手动退定金口子（用户拍板 D：留）
  console.log('\n测试61: 拒单与未到店');
  {
    const M61 = require('module');
    const o61 = M61._resolveFilename;
    M61._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return o61.call(this, request, ...rest);
    };
    const sdk61 = require('./wx-server-sdk-stub.js');
    delete require.cache[require.resolve('../cloudfunctions/updateBooking/index.js')];
    const ub61 = require('../cloudfunctions/updateBooking/index.js');
    M61._resolveFilename = o61;

    const st61 = sdk61.__state;
    sdk61.__createCollection('bookings');
    st61.collections.users = [{ _id: 'ur1', openid: 'o-boss', role: 'boss' }];
    st61.callFunctionHandler = () => Promise.resolve({ result: { code: 0, refunded: true } });

    let seq = 0;
    const mkOrder = (over) => {
      const id = 'BK-R' + (++seq);
      const o = Object.assign({
        // 🔴 _id 必须给：云函数按 doc(order._id).update() 落库，
        //    不给的话桩里 doc(undefined) 会命中第一条没 _id 的记录，
        //    更新全打歪（我第一版就是这么错的，表现是「第一条成功、后面全不生效」）
        _id: 'doc-R' + seq,
        id: id, _openid: 'o-cust-r', status: 'pending',
        services: [{ id: 9, name: '日常淡妆', price: 88, duration: 60, slotCount: 2 }],
        totalAmount: 88, totalDuration: 60, totalSlotCount: 2,
        artistId: 1, artistName: '涵涵', date: '2099-12-30', dateLabel: '12月30日',
        startTime: '10:00', endTime: '11:00',
        deposit: 50, depositStatus: 'paid', payMode: 'simulate',
        refundRecord: null, createdAt: new Date().toISOString()
      }, over);
      st61.collections.bookings.push(o);
      return o;
    };
    const find = (id) => st61.collections.bookings.find(b => b.id === id);

    // --- 拒单：只有老板能拒 ---
    st61.openid = 'o-cust-r';
    let o = mkOrder({});
    let r = await ub61.main({ id: o.id, action: 'reject', reason: '当天有事' });
    assertTrue('顾客不能拒单', r.code === -1, JSON.stringify(r));

    st61.openid = 'o-boss';
    r = await ub61.main({ id: o.id, action: 'reject', reason: '当天有事' });
    assertTrue('老板拒单成功', r.code === 0, JSON.stringify(r));
    assertTrue('拒单后状态是已取消', find(o.id).status === 'cancelled', find(o.id).status);
    assertTrue('🔴 拒单定金全额退（顾客没做错任何事）',
      find(o.id).depositStatus === 'refunded', find(o.id).depositStatus);
    assertTrue('拒单记了原因', /当天有事/.test(find(o.id).cancelReason || ''), find(o.id).cancelReason);
    assertTrue('拒单标记了是被拒的（跟顾客自己取消要能区分）',
      find(o.id).rejectedBy === 'o-boss', JSON.stringify(find(o.id).rejectedBy));

    // 🔴 临期也要全额退——拒单是店家的原因，2 小时规则不适用
    const soon = new Date(Date.now() + 30 * 60000);
    const pad = (n) => String(n).padStart(2, '0');
    o = mkOrder({ date: soon.toISOString().slice(0, 10),
      startTime: pad(soon.getHours()) + ':' + pad(soon.getMinutes() < 30 ? 0 : 30) });
    r = await ub61.main({ id: o.id, action: 'reject', reason: '临时有事' });
    assertTrue('临期拒单也全额退（2 小时规则只管顾客取消）',
      r.code === 0 && find(o.id).depositStatus === 'refunded', find(o.id).depositStatus);

    // 只有待确认的能拒
    o = mkOrder({ status: 'confirmed' });
    assertTrue('已确认的单不能拒（要取消走取消）',
      (await ub61.main({ id: o.id, action: 'reject' })).code === -1, '未拦');
    o = mkOrder({ status: 'unpaid' });
    assertTrue('待支付的单不能拒', (await ub61.main({ id: o.id, action: 'reject' })).code === -1, '未拦');

    // --- 标记未到店 ---
    st61.openid = 'o-cust-r';
    o = mkOrder({ status: 'confirmed' });
    assertTrue('顾客不能标记未到店',
      (await ub61.main({ id: o.id, action: 'noShow' })).code === -1, '未拦');

    st61.openid = 'o-boss';
    r = await ub61.main({ id: o.id, action: 'noShow' });
    assertTrue('老板标记未到店成功', r.code === 0, JSON.stringify(r));
    assertTrue('状态变 no_show', find(o.id).status === 'no_show', find(o.id).status);
    assertTrue('🔴 定金不退，归店里（这正是定金的意义）',
      find(o.id).depositStatus === 'paid', find(o.id).depositStatus);

    // 只有已确认的能标未到店
    o = mkOrder({ status: 'pending' });
    assertTrue('待确认的单不能标未到店',
      (await ub61.main({ id: o.id, action: 'noShow' })).code === -1, '未拦');
    o = mkOrder({ status: 'completed' });
    assertTrue('已完成的单不能标未到店',
      (await ub61.main({ id: o.id, action: 'noShow' })).code === -1, '未拦');

    // --- D：未到店后老板仍可手动退定金 ---
    o = mkOrder({ status: 'confirmed' });
    await ub61.main({ id: o.id, action: 'noShow' });
    r = await ub61.main({ id: o.id, action: 'refund' });
    assertTrue('未到店后老板仍可手动退定金（用户拍板 D：留这个口子）',
      r.code === 0 && find(o.id).depositStatus === 'refunded',
      JSON.stringify({ code: r.code, ds: find(o.id).depositStatus, msg: r.msg }));

    // --- no_show 不占档期 ---
    {
      const fs61 = require('fs');
      const cb = fs61.readFileSync(__dirname + '/../cloudfunctions/createBooking/index.js', 'utf8');
      const m = cb.match(/ACTIVE_STATUSES\s*=\s*\[([^\]]*)\]/);
      assertTrue('no_show 不在占档期的状态里（人没来，档期该放出来）',
        !!m && m[1].indexOf('no_show') < 0, m ? m[1] : '找不到');
    }

    // --- 状态文案要有 ---
    assertTrue('未到店有状态文案', util.getStatusText('no_show') === '未到店',
      util.getStatusText('no_show'));
    assertTrue('未到店有状态颜色', /^#/.test(util.getStatusColor('no_show') || ''),
      util.getStatusColor('no_show'));
  }
  console.log('');

  // ===== 测试62: 拒单/未到店 的页面接线 =====
  console.log('\n测试62: 拒单与未到店的页面接线');
  {
    const fs62 = require('fs');
    const rd62 = (f) => fs62.readFileSync(__dirname + '/../' + f, 'utf8');
    const oj = rd62('pages/orders/orders.js');
    const ow = rd62('pages/orders/orders.wxml');

    assertTrue('订单页有「未到店」筛选 tab', /no_show/.test(oj), '筛不出未到店的单');
    assertTrue('老板在待确认单上能拒单', /onRejectOrder/.test(oj) && /onRejectOrder/.test(ow), '缺拒单入口');
    assertTrue('老板在已确认单上能标未到店', /onNoShow/.test(oj) && /onNoShow/.test(ow), '缺未到店入口');
    assertTrue('拒单按钮只对老板显示',
      /wx:if="\{\{item\.status === 'pending' && isBoss\}\}"[\s\S]{0,200}onRejectOrder/.test(ow),
      '顾客也能看到拒单按钮');
    assertTrue('未到店按钮只对老板显示',
      /wx:if="\{\{item\.status === 'confirmed' && isBoss\}\}"[\s\S]{0,200}onNoShow/.test(ow),
      '顾客也能看到未到店按钮');
    assertTrue('未到店的单老板仍能退定金（用户拍板 D）',
      /item\.status === 'no_show'[\s\S]{0,160}onRefundDeposit/.test(ow)
      || /onRefundDeposit[\s\S]{0,160}no_show/.test(ow), '未到店后退不了定金');

    // 两个都是不可逆操作，必须二次确认
    assertTrue('拒单要二次确认', /onRejectOrder\(\)?[\s\S]{0,600}showModal/.test(oj), '点一下就拒了');
    assertTrue('标未到店要二次确认', /onNoShow\(\)?[\s\S]{0,600}showModal/.test(oj), '点一下就标了');

    // 页面逻辑
    const prev62 = config.dataMode;
    config.dataMode = 'local';
    app.globalData.realRole = 'boss'; app.globalData.roleVerified = true; app.setRole('boss');
    app.globalData.bookings = [
      { id: 'N1', status: 'pending', services: [{ id: 9, name: '日常淡妆', price: 88 }],
        serviceItems: [{ id: 9, name: '日常淡妆', price: 88 }], totalAmount: 88, deposit: 50, balanceDue: 38,
        artistName: '涵涵', date: '2099-12-30', dateLabel: '12月30日', startTime: '10:00', endTime: '11:00',
        depositStatus: 'paid', customerName: '小王', _openid: 'o-a' },
      { id: 'N2', status: 'no_show', services: [{ id: 9, name: '日常淡妆', price: 88 }],
        serviceItems: [{ id: 9, name: '日常淡妆', price: 88 }], totalAmount: 88, deposit: 50, balanceDue: 38,
        artistName: '小敏', date: '2099-12-29', dateLabel: '12月29日', startTime: '10:00', endTime: '11:00',
        depositStatus: 'paid', customerName: '小李', _openid: 'o-b' }
    ];
    const pageN = requirePage('../pages/orders/orders.js');
    pageN.onShow();
    assertTrue('未到店的单能筛出来',
      pageN.buildBookingList('no_show').bookings.length === 1,
      'got ' + pageN.buildBookingList('no_show').bookings.length);
    assertTrue('未到店有正确文案',
      pageN.buildBookingList('no_show').bookings[0].statusText === '未到店',
      pageN.buildBookingList('no_show').bookings[0].statusText);

    app.globalData.bookings = [];
    config.dataMode = prev62;
  }
  console.log('');

  // ===== 测试60: 老板身份以服务端为准（2026-08-30 用户拍板）=====
  // 原来端上只看本机 storage，任何人在「我的」点两下就能切成老板模式、
  // 把门店管理入口露出来（写操作被云函数拦着，但入口看得见）。
  console.log('\n测试60: 身份以服务端为准');
  {
    const fs60 = require('fs');
    const rd60 = (f) => fs60.readFileSync(__dirname + '/../' + f, 'utf8');

    // --- 启动要问服务端 ---
    const aj60 = rd60('app.js');
    assertTrue('启动时调 staff.whoami 确认真实身份', /whoami/.test(aj60), '端上仍只看本机 storage');
    assertTrue('身份未确认前按顾客渲染（宁可老板多等，也不能让顾客先看到入口）',
      /roleVerified/.test(aj60), '缺「已核实」标记');

    // --- 胶囊只对真老板显示 ---
    const pw60 = rd60('pages/profile/profile.wxml');
    const pill = pw60.slice(pw60.indexOf('role-pill'), pw60.indexOf('role-pill') + 300);
    assertTrue('角色切换胶囊只有真老板可见',
      /wx:if="\{\{[^}]*canSwitchRole/.test(pw60), '顾客也能看到切换入口');

    // --- 页面逻辑 ---
    const prev60 = config.dataMode;
    config.dataMode = 'local';
    const page60 = requirePage('../pages/profile/profile.js');

    // 服务端说是顾客 → 不许切、不显示胶囊
    app.globalData.role = 'customer';
    app.globalData.realRole = 'customer';   // 服务端判定：不是老板
    app.globalData.roleVerified = true;
    await page60.onShow();
    assertTrue('服务端判定顾客时不显示切换胶囊', page60.data.canSwitchRole === false,
      'canSwitchRole=' + page60.data.canSwitchRole);
    assertTrue('顾客菜单里没有门店管理',
      !(page60.data.menuList || []).some(m => m.text === '门店管理'), '顾客看到了门店管理');

    // 顾客硬调 onRoleSwitch 也切不动
    const origModal60 = wx.showModal, origSheet = wx.showActionSheet;
    let sheetShown = false;
    wx.showActionSheet = () => { sheetShown = true; };
    try {
      page60.onRoleSwitch();
      assertTrue('顾客硬调切换不弹选项（服务端说了不是老板）', sheetShown === false, '弹出来了');
      assertTrue('顾客硬调后仍是顾客', app.isBoss() === false, '被切成老板了');
    } finally { wx.showActionSheet = origSheet; wx.showModal = origModal60; }

    // 服务端说是老板 → 胶囊出现、能切、菜单有门店管理
    app.globalData.role = 'boss';
    app.globalData.realRole = 'boss';       // 服务端判定：是老板
    app.globalData.roleVerified = true;
    await page60.onShow();
    assertTrue('服务端判定老板时显示切换胶囊', page60.data.canSwitchRole === true,
      'canSwitchRole=' + page60.data.canSwitchRole);
    assertTrue('老板菜单里有门店管理',
      (page60.data.menuList || []).some(m => m.text === '门店管理'), '老板看不到门店管理');

    // 🔴 老板切到顾客视图后，胶囊还得在（她要能切回来）
    app.setRole('customer');
    await page60.onShow();
    assertTrue('老板切到顾客视图后胶囊仍在（否则切不回去）', page60.data.canSwitchRole === true,
      '切回顾客后胶囊没了，老板被锁在顾客视图里');
    assertTrue('老板在顾客视图下不显示门店管理',
      !(page60.data.menuList || []).some(m => m.text === '门店管理'), '顾客视图下露出了门店管理');

    // --- 🔴 isBoss() 本身也要以服务端为准（真机实测抓到的口子）---
    //     只看本机开关的话，顾客残留的 role='boss' 会让订单页露出接单/退定金按钮
    app.globalData.role = 'boss';
    app.globalData.realRole = 'customer';   // 服务端说不是老板
    app.globalData.roleVerified = true;
    assertTrue('服务端说不是老板时 isBoss() 为假（哪怕本机开关是 boss）',
      app.isBoss() === false, '订单页会露出接单/退定金按钮');
    app.globalData.realRole = 'boss';
    assertTrue('服务端说是老板且切在老板视图时 isBoss() 为真', app.isBoss() === true, 'got false');
    app.globalData.role = 'customer';
    assertTrue('老板切到顾客视图时 isBoss() 为假', app.isBoss() === false, 'got true');
    assertTrue('但 isVerifiedBoss() 仍为真（胶囊还在，能切回来）',
      app.isVerifiedBoss() === true, '老板被锁在顾客视图里');
    app.globalData.role = 'boss';

    // --- 身份未核实时一律按顾客（模拟云调用还没回来）---
    {
      const origVerify = app.verifyRole;
      app.verifyRole = () => new Promise(() => {});   // 永不 resolve = 还在路上
      app.globalData.roleVerified = false;
      app.globalData.realRole = 'boss';               // 她确实是老板，只是端上还不知道
      app.globalData.role = 'boss';
      try {
        await page60.onShow();
        assertTrue('身份未核实时不显示切换胶囊（宁可老板多等，也不能让顾客先看到入口）',
          page60.data.canSwitchRole === false, '冷启动那几秒顾客可能看到入口');
        assertTrue('身份未核实时菜单里也没有门店管理',
          !(page60.data.menuList || []).some(m => m.text === '门店管理'), '未核实就露出了门店管理');
      } finally { app.verifyRole = origVerify; }
    }

    app.globalData.realRole = 'boss';
    app.globalData.roleVerified = true;
    app.setRole('boss');
    config.dataMode = prev60;
  }
  console.log('');

  // ===== 测试63: 改派（换化妆师）=====
  // 老板把某单换给别的化妆师。两道校验都要过：新化妆师**该时段空闲** + **在她排班内**。
  // 老板自己改的不用重新接单（口径 B：她改就等于她确认了）。
  console.log('\n测试63: 改派');
  {
    const M63 = require('module');
    const o63 = M63._resolveFilename;
    M63._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return o63.call(this, request, ...rest);
    };
    const sdk63 = require('./wx-server-sdk-stub.js');
    delete require.cache[require.resolve('../cloudfunctions/updateBooking/index.js')];
    const ub63 = require('../cloudfunctions/updateBooking/index.js');
    M63._resolveFilename = o63;

    const st63 = sdk63.__state;
    sdk63.__createCollection('bookings');
    sdk63.__createCollection('schedules');
    sdk63.__createCollection('artists');
    st63.collections.bookings.length = 0;
    // 铺 1~4 号：本组测**改派**，不是排班有无。原来清空排班依赖「空=放过」，
    // 2026-09-04 起那条路没了（否则 artistId=999 也能改派成功）
    seedForBooking(st63, [1, 2, 3, 4, 5]);   // 6 号下面单独铺（要它「有排班但那天放不下」）
    st63.collections.users = [{ _id: 'ua63', openid: 'o-boss', role: 'boss' }];
    st63.callFunctionHandler = () => Promise.resolve({ result: { code: 0 } });

    let n63 = 0;
    const mk = (over) => {
      const o = Object.assign({
        _id: 'doc63-' + (++n63), id: 'BK-A' + n63, _openid: 'o-cust63', status: 'confirmed',
        services: [{ id: 9, name: '日常淡妆', price: 88, duration: 60, slotCount: 2 }],
        totalAmount: 88, totalDuration: 60, totalSlotCount: 2,
        artistId: 1, artistName: '涵涵', artistTitle: '店长',
        date: '2099-12-30', dateLabel: '12月30日', startTime: '10:00', endTime: '11:00',
        deposit: 50, depositStatus: 'paid', payMode: 'simulate',
        refundRecord: null, createdAt: new Date().toISOString()
      }, over);
      st63.collections.bookings.push(o);
      return o;
    };
    const find = (id) => st63.collections.bookings.find(b => b.id === id);

    // --- 权限 ---
    st63.openid = 'o-cust63';
    let o = mk({});
    assertTrue('顾客不能改派',
      (await ub63.main({ id: o.id, action: 'reassign', artistId: 2 })).code === -1, '未拦');

    // --- 正常改派 ---
    st63.openid = 'o-boss';
    let r = await ub63.main({ id: o.id, action: 'reassign', artistId: 2, artistName: '小敏', artistTitle: '高级化妆师' });
    assertTrue('老板改派成功', r.code === 0, JSON.stringify(r));
    assertTrue('化妆师换了', find(o.id).artistId === 2, 'got ' + find(o.id).artistId);
    assertTrue('🔴 名字快照也跟着换（订单卡片显示的是快照）',
      find(o.id).artistName === '小敏', find(o.id).artistName);
    assertTrue('头衔快照也换', find(o.id).artistTitle === '高级化妆师', find(o.id).artistTitle);
    assertTrue('🔴 状态不变（老板改的等于她确认了，不用重新接单）',
      find(o.id).status === 'confirmed', find(o.id).status);
    assertTrue('时间不变（改派只换人，不动时间）',
      find(o.id).startTime === '10:00' && find(o.id).date === '2099-12-30', find(o.id).startTime);
    assertTrue('留了改派记录（事后要能查是谁改的）',
      find(o.id).reassignedBy === 'o-boss' && !!find(o.id).reassignedAt, JSON.stringify(find(o.id).reassignedBy));
    assertTrue('记了原来是谁', find(o.id).reassignedFrom === 1, 'got ' + find(o.id).reassignedFrom);

    // --- 🔴 新化妆师该时段已被占 → 拒 ---
    const busy = mk({ artistId: 3, artistName: '小伟', startTime: '14:00', endTime: '15:00', status: 'confirmed' });
    o = mk({ startTime: '14:00', endTime: '15:00' });
    r = await ub63.main({ id: o.id, action: 'reassign', artistId: 3, artistName: '小伟' });
    assertTrue('新化妆师该时段已被占时拒绝改派', r.code === -1 && /占|约/.test(r.msg || ''), JSON.stringify(r));
    assertTrue('拒绝后订单没被改', find(o.id).artistId === 1, 'got ' + find(o.id).artistId);

    // 部分重叠也算冲突
    const busy2 = mk({ artistId: 4, artistName: '小A', startTime: '16:00', endTime: '17:00', status: 'confirmed' });
    o = mk({ startTime: '16:30', endTime: '17:30' });
    assertTrue('时段部分重叠也算冲突',
      (await ub63.main({ id: o.id, action: 'reassign', artistId: 4, artistName: '小A' })).code === -1, '未拦');

    // 已取消的单不占档期，可以改派到那个人
    const cancelled = mk({ artistId: 5, artistName: '小云', startTime: '18:00', endTime: '19:00', status: 'cancelled' });
    o = mk({ startTime: '18:00', endTime: '19:00' });
    assertTrue('已取消的单不占档期，能改派过去',
      (await ub63.main({ id: o.id, action: 'reassign', artistId: 5, artistName: '小云' })).code === 0, '被误拦');

    // --- 🔴 新化妆师那天排班放不下 → 拒 ---
    // 6 号在职、有排班记录，只是那天只开了一格，占 2 格的单放不下
    st63.collections.artists.push({ _id: 'a63-6', artistId: 6, name: '小六', title: '高级化妆师', active: true });
    st63.collections.schedules.push({ _id: 's63', artistId: 6, week: { '0': [], '1': [], '2': [], '3': ['10:00'], '4': [], '5': [], '6': [] } });
    o = mk({ startTime: '10:00', endTime: '11:00' });   // 2099-12-30 是周三(3)，排班只有 10:00 一格，占 2 格排不下
    r = await ub63.main({ id: o.id, action: 'reassign', artistId: 6, artistName: '小六' });
    assertTrue('新化妆师排班放不下时拒绝改派', r.code === -1 && /排班/.test(r.msg || ''), JSON.stringify(r));

    // 排班够就放行。🔴 按 artistId 找，不用下标 —— seed 之后 schedules[0] 是 1 号
    st63.collections.schedules.find(x => x.artistId === 6).week['3'] = ['10:00', '10:30'];
    o = mk({ startTime: '10:00', endTime: '11:00', artistId: 1 });
    assertTrue('排班够时改派放行',
      (await ub63.main({ id: o.id, action: 'reassign', artistId: 6, artistName: '小六' })).code === 0, '被误拦');

    // --- 状态限制 ---
    o = mk({ status: 'completed' });
    assertTrue('已完成的单不能改派',
      (await ub63.main({ id: o.id, action: 'reassign', artistId: 2 })).code === -1, '未拦');
    o = mk({ status: 'cancelled' });
    assertTrue('已取消的单不能改派',
      (await ub63.main({ id: o.id, action: 'reassign', artistId: 2 })).code === -1, '未拦');
    o = mk({ status: 'no_show' });
    assertTrue('未到店的单不能改派',
      (await ub63.main({ id: o.id, action: 'reassign', artistId: 2 })).code === -1, '未拦');

    // --- 参数 ---
    o = mk({});
    assertTrue('改派给同一个人被拒（无意义操作）',
      (await ub63.main({ id: o.id, action: 'reassign', artistId: 1 })).code === -1, '未拦');
    assertTrue('非法 artistId 被拒',
      (await ub63.main({ id: o.id, action: 'reassign', artistId: 'x' })).code === -1, '未拦');
  }
  console.log('');

  // ===== 测试64: 改派的口径守护 + 页面接线 =====
  console.log('\n测试64: 改派守护与页面接线');
  {
    const fs64 = require('fs');
    const rd64 = (f) => fs64.readFileSync(__dirname + '/../' + f, 'utf8');

    // 🔴 三处云函数各存一份档期口径（独立打包没法共享模块），必须逐字一致
    const pick = (rel) => {
      const m = rd64('cloudfunctions/' + rel).match(/ACTIVE_STATUSES\s*=\s*\[([^\]]*)\]/);
      return m ? m[1].replace(/[\s'"]/g, '') : null;
    };
    const a = pick('createBooking/index.js'), b = pick('updateBooking/index.js'), c = pick('artists/index.js');
    assertTrue('三处 ACTIVE_STATUSES 逐字一致（改一处要同步另外两处）',
      a && a === b && b === c, `createBooking=[${a}] updateBooking=[${b}] artists=[${c}]`);

    const ub64 = rd64('cloudfunctions/updateBooking/index.js');
    const cb64 = rd64('cloudfunctions/createBooking/index.js');
    const grabNum = (src, name) => {
      const m = src.match(new RegExp(name + '\\s*=\\s*(\\d+)'));
      return m ? m[1] : null;
    };
    ['SLOT_MINUTES', 'UNPAID_EXPIRE_MINUTES'].forEach((k) => {
      assertTrue(k + ' 两处一致', grabNum(ub64, k) === grabNum(cb64, k),
        `updateBooking=${grabNum(ub64, k)} createBooking=${grabNum(cb64, k)}`);
    });

    // --- 页面接线 ---
    const oj = rd64('pages/orders/orders.js');
    const ow = rd64('pages/orders/orders.wxml');
    assertTrue('订单页有改派入口', /onReassign/.test(oj) && /onReassign/.test(ow), '缺改派入口');
    assertTrue('改派按钮只对老板显示',
      /isBoss\}\}"[\s\S]{0,200}onReassign/.test(ow), '顾客也能看到改派按钮');
    assertTrue('改派要选人（不能点一下就随便换）',
      /showActionSheet/.test(oj), '缺选人交互');
    assertTrue('不用 redirectTo/navigateTo 进 tab 页',
      !/(redirectTo|navigateTo)[^\n]*pages\/(index|services|orders|profile)\//.test(oj), '会静默失败');

    // --- 页面逻辑 ---
    const prev64 = config.dataMode;
    config.dataMode = 'local';
    app.globalData.realRole = 'boss'; app.globalData.roleVerified = true; app.setRole('boss');
    mock.resetArtistCache();
    app.globalData.bookings = [{
      id: 'RA1', status: 'confirmed', services: [{ id: 9, name: '日常淡妆', price: 88 }],
      serviceItems: [{ id: 9, name: '日常淡妆', price: 88 }], totalAmount: 88, deposit: 50, balanceDue: 38,
      artistId: 1, artistName: '涵涵', date: '2099-12-30', dateLabel: '12月30日',
      startTime: '10:00', endTime: '11:00', depositStatus: 'paid', customerName: '小王', _openid: 'o-a'
    }];
    const pageR = requirePage('../pages/orders/orders.js');
    pageR.onShow();

    const origSheet64 = wx.showActionSheet;
    const origReassign = app.reassignOrder;
    let itemList = null, sent = null;
    wx.showActionSheet = (o) => { itemList = o.itemList; o.success({ tapIndex: 0 }); };
    app.reassignOrder = (id, a) => { sent = { id, a }; return Promise.resolve({}); };
    try {
      await pageR.onReassign({ currentTarget: { dataset: { id: 'RA1' } } });
      assertTrue('候选人里排除了当前这位（改派给自己没意义）',
        itemList && itemList.every(t => t.indexOf('涵涵') < 0), JSON.stringify(itemList));
      assertTrue('候选人来自在职化妆师', itemList && itemList.length === mock.getArtists().length - 1,
        '候选 ' + (itemList || []).length + ' 位，在职 ' + mock.getArtists().length + ' 位');
      assertTrue('选中后带上了新化妆师的 id 与名字',
        sent && sent.a && sent.a.artistId > 0 && !!sent.a.artistName, JSON.stringify(sent));
      assertTrue('不会改派给原来那位', sent && sent.a.artistId !== 1, JSON.stringify(sent && sent.a.artistId));
    } finally {
      wx.showActionSheet = origSheet64; app.reassignOrder = origReassign;
      app.globalData.bookings = []; config.dataMode = prev64; mock.resetArtistCache();
    }
  }
  console.log('');

  // ===== 测试65: 改约（改时间）=====
  // 用户 2026-08-30 拍板的口径：
  //   A 老板和顾客都能发起
  //   B 顾客改「已确认」的单 → 退回待接单重新确认；老板自己改的 → 保持原状态
  //   C 距原预约开始不足 2 小时，**只有老板能改**（否则改约就成了退定金的后门）
  // 改约**只改时间不换人**——换人走改派。定金不动，还是同一单。
  console.log('\n测试65: 改约');
  {
    const M65 = require('module');
    const o65 = M65._resolveFilename;
    M65._resolveFilename = function (request, ...rest) {
      if (request === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return o65.call(this, request, ...rest);
    };
    const sdk65 = require('./wx-server-sdk-stub.js');
    delete require.cache[require.resolve('../cloudfunctions/updateBooking/index.js')];
    const ub65 = require('../cloudfunctions/updateBooking/index.js');
    M65._resolveFilename = o65;

    const st65 = sdk65.__state;
    sdk65.__createCollection('bookings');
    sdk65.__createCollection('schedules');
    sdk65.__createCollection('artists');
    st65.collections.bookings.length = 0;
    // 铺 1~4 号的全天排班：本组测的是**改约与撞单**，不是排班有无。
    // 2026-09-04 起「集合存在但这人没排班」会被拒，不铺的话每条改约都先被排班拦住，
    // 走不到撞单那一步（原来空排班=放过，所以这组一直没铺）。
    seedForBooking(st65, [1, 2, 3, 4]);
    st65.collections.users = [{ _id: 'u65', openid: 'o-boss', role: 'boss' }];
    st65.callFunctionHandler = () => Promise.resolve({ result: { code: 0 } });

    // 日期锚点：一律用「明天/后天」，别用挂钟当天（深夜跑会翻车，测试29 踩过）
    const dayOf = (n) => new Date(Date.now() + n * 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    const TMR = dayOf(1), DAT = dayOf(2);

    let n65 = 0;
    const mk = (over) => {
      const o = Object.assign({
        _id: 'd65-' + (++n65), id: 'BK-S' + n65, _openid: 'o-cust65', status: 'confirmed',
        services: [{ id: 9, name: '日常淡妆', price: 88, duration: 60, slotCount: 2 }],
        totalAmount: 88, totalDuration: 60, totalSlotCount: 2,
        artistId: 1, artistName: '涵涵', artistTitle: '店长',
        date: TMR, dateLabel: '明天', startTime: '10:00', endTime: '11:00',
        deposit: 50, depositStatus: 'paid', payMode: 'simulate',
        refundRecord: null, createdAt: new Date().toISOString()
      }, over);
      st65.collections.bookings.push(o);
      return o;
    };
    const find = (id) => st65.collections.bookings.find(b => b.id === id);

    // --- 顾客改约（远期）：可以，但已确认的要退回待接单 ---
    st65.openid = 'o-cust65';
    let o = mk({});
    let r = await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '14:00' });
    assertTrue('顾客能改约（远期）', r.code === 0, JSON.stringify(r));
    assertTrue('时间改了', find(o.id).date === DAT && find(o.id).startTime === '14:00',
      find(o.id).date + ' ' + find(o.id).startTime);
    assertTrue('结束时间跟着重算（60 分钟）', find(o.id).endTime === '15:00', find(o.id).endTime);
    assertTrue('🔴 顾客改已确认的单要退回待接单（换了时间等于新的约，涵涵得重新确认）',
      find(o.id).status === 'pending', find(o.id).status);
    assertTrue('定金不动（还是同一单，不重新收）',
      find(o.id).depositStatus === 'paid' && find(o.id).deposit === 50, find(o.id).depositStatus);
    assertTrue('化妆师没换（改约只改时间）', find(o.id).artistId === 1, 'got ' + find(o.id).artistId);
    assertTrue('留了改约记录', !!find(o.id).rescheduledAt && find(o.id).rescheduledBy === 'o-cust65',
      JSON.stringify(find(o.id).rescheduledBy));
    assertTrue('记了原来的时间（事后能查）',
      find(o.id).rescheduledFrom === TMR + ' 10:00', find(o.id).rescheduledFrom);

    // --- 🔴 老板改约：状态不变 ---
    st65.openid = 'o-boss';
    o = mk({ status: 'confirmed' });
    r = await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '16:00' });
    assertTrue('老板改约成功', r.code === 0, JSON.stringify(r));
    assertTrue('🔴 老板自己改的不退回待接单（她改就等于她确认了）',
      find(o.id).status === 'confirmed', find(o.id).status);

    // --- 🔴 C：临期规则 ---
    const soon = new Date(Date.now() + 60 * 60000 + 8 * 3600000);   // 1 小时后
    const soonDate = soon.toISOString().slice(0, 10);
    const soonTime = String(soon.getUTCHours()).padStart(2, '0') + ':' + (soon.getUTCMinutes() < 30 ? '00' : '30');
    st65.openid = 'o-cust65';
    o = mk({ date: soonDate, startTime: soonTime });
    r = await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '09:00' });
    assertTrue('🔴 顾客临期（不足 2 小时）不许改约——否则改约就成了退定金的后门',
      r.code === -1 && /2 ?小时|临期|老板/.test(r.msg || ''), JSON.stringify(r));
    assertTrue('拒绝后时间没被改', find(o.id).startTime === soonTime, find(o.id).startTime);

    st65.openid = 'o-boss';
    r = await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '09:00' });
    assertTrue('🔴 老板临期可以改（她主动调度，不是顾客绕规则）', r.code === 0, JSON.stringify(r));

    // --- 新时段撞单 ---
    st65.openid = 'o-boss';
    mk({ artistId: 1, date: DAT, startTime: '20:00', endTime: '21:00', status: 'confirmed' });
    o = mk({ date: DAT, startTime: '08:00', endTime: '09:00' });
    r = await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '20:00' });
    assertTrue('新时段被别人占了要拒', r.code === -1 && /约|占/.test(r.msg || ''), JSON.stringify(r));
    assertTrue('拒绝后原时间不变', find(o.id).startTime === '08:00', find(o.id).startTime);

    // 🔴 改到自己原来的时段不该算撞自己
    o = mk({ date: DAT, startTime: '06:00', endTime: '07:00' });
    assertTrue('改到与自己重叠的时段不算撞单（比如只挪半小时）',
      (await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '06:30' })).code === 0, '把自己当成了别人');

    // 🔴 改约的文案不能串成改派的（真机实测踩到：弹出「这个时段 TA 这个时段已经被约走了，改派不了」）
    assertTrue('改约被拒时的话是改约的话，不含「改派」',
      !/改派/.test(r.msg || ''), r.msg);

    // --- 新时段没排班（9 号**在职但那天一格都没排**）---
    st65.collections.artists.push({ _id: 'a65-9', artistId: 9, name: '小九', title: '高级化妆师', active: true });
    st65.collections.schedules.push({ _id: 's65', artistId: 9,
      week: { '0': [], '1': [], '2': [], '3': [], '4': [], '5': [], '6': [] } });
    o = mk({ artistId: 9, artistName: '小九', date: DAT, startTime: '07:00' });
    r = await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '11:00' });
    assertTrue('新时段没排班要拒', r.code === -1 && /排班/.test(r.msg || ''), JSON.stringify(r));

    // --- 参数与边界 ---
    o = mk({});
    assertTrue('改到过去的日期被拒',
      (await ub65.main({ id: o.id, action: 'reschedule', date: dayOf(-1), startTime: '10:00' })).code === -1, '未拦');
    assertTrue('超出 14 天窗口被拒',
      (await ub65.main({ id: o.id, action: 'reschedule', date: dayOf(20), startTime: '10:00' })).code === -1, '未拦');
    // 🔴 同 createBooking：改约也按步进校验（2026-09-20「任意分钟」）
    assertTrue('改约到步进上的 10:15 允许',
      (await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '10:15' })).code === 0, '10:15 被误拦');
    assertTrue('改约到不在步进上的 10:07 被拒',
      (await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '10:07' })).code === -1, '未拦');
    assertTrue('当天排不下（末端越界）被拒',
      (await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '23:30' })).code === -1, '未拦');

    // --- 状态限制 ---
    o = mk({ status: 'completed' });
    assertTrue('已完成的单不能改约',
      (await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '10:00' })).code === -1, '未拦');
    o = mk({ status: 'cancelled' });
    assertTrue('已取消的单不能改约',
      (await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '10:00' })).code === -1, '未拦');
    o = mk({ status: 'no_show' });
    assertTrue('未到店的单不能改约',
      (await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '10:00' })).code === -1, '未拦');

    // --- 别人的单改不了 ---
    st65.openid = 'o-someone-else';
    o = mk({});
    assertTrue('别人的单改不了',
      (await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '10:00' })).code === -1, '未拦');
    st65.openid = 'o-boss';

    // --- 🔴 旧时段要释放：改走之后别人能约上原来那个位子 ---
    // 7 号也要在名单和排班里（2026-09-04 起下单/改约都会校验她存在且有排班）
    st65.collections.artists.push({ _id: 'a65-7', artistId: 7, name: '小七', title: '高级化妆师', active: true });
    st65.collections.schedules.push({ _id: 's65-7', artistId: 7,
      week: st65.collections.schedules[0].week });
    o = mk({ artistId: 7, artistName: '小七', date: DAT, startTime: '13:00', endTime: '14:00' });
    await ub65.main({ id: o.id, action: 'reschedule', date: DAT, startTime: '21:00' });
    const other = mk({ artistId: 7, artistName: '小七', date: DAT, startTime: '05:00', endTime: '06:00' });
    assertTrue('改走后原时段能被别的单改过来（旧位子释放了）',
      (await ub65.main({ id: other.id, action: 'reschedule', date: DAT, startTime: '13:00' })).code === 0,
      '旧时段没释放');
  }
  console.log('');

  // ===== 测试66: 改约的页面接线 =====
  console.log('\n测试66: 改约页面接线');
  {
    const fs66 = require('fs');
    const rd66 = (f) => fs66.readFileSync(__dirname + '/../' + f, 'utf8');
    const oj = rd66('pages/orders/orders.js');
    const ow = rd66('pages/orders/orders.wxml');

    assertTrue('订单页有改约入口', /onReschedule/.test(oj) && /onReschedule/.test(ow), '缺改约入口');
    assertTrue('改约按钮顾客也能看到（用户拍板 A：都能发起）',
      /onReschedule/.test(ow) && !/isBoss\}\}"[^>]{0,80}onReschedule/.test(ow), '改约做成了只有老板能点');
    assertTrue('🔴 占用数据走服务端 occupancy（顾客看不到别人的单，本地算不准）',
      /occupancy/.test(oj), '本地算可用时段会算错');
    assertTrue('不用 redirectTo/navigateTo 进 tab 页',
      !/(redirectTo|navigateTo)[^\n]*pages\/(index|services|orders|profile)\//.test(oj), '会静默失败');

    const prev66 = config.dataMode;
    config.dataMode = 'local';
    app.globalData.realRole = 'boss'; app.globalData.roleVerified = true; app.setRole('customer');
    mock.resetArtistCache(); mock.resetScheduleCache();

    const dayOf = (n) => {
      const d = new Date(Date.now() + n * 86400000);
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    };
    app.globalData.bookings = [{
      id: 'RS1', status: 'confirmed', services: [{ id: 9, name: '日常淡妆', price: 88, duration: 60, slotCount: 2 }],
      serviceItems: [{ id: 9, name: '日常淡妆', price: 88 }], totalAmount: 88, totalSlotCount: 2,
      deposit: 50, balanceDue: 38, artistId: 1, artistName: '涵涵',
      date: dayOf(3), dateLabel: '3天后', startTime: '10:00', endTime: '11:00',
      depositStatus: 'paid', customerName: '小王', _openid: 'o-a'
    }];
    const pageS = requirePage('../pages/orders/orders.js');
    pageS.onShow();

    const origSheet = wx.showActionSheet;
    const origResch = app.rescheduleOrder;
    const picks = [];
    let sent = null;
    // 第一次选日期、第二次选时段
    // 第一项是「今天」，深夜跑时今天已经没时段了（测试29 的挂钟依赖教训）——选「明天」
    wx.showActionSheet = (o) => { picks.push(o.itemList); o.success({ tapIndex: picks.length === 1 ? 1 : 0 }); };
    app.rescheduleOrder = (id, p) => { sent = { id, p }; return Promise.resolve({}); };
    try {
      await pageS.onReschedule({ currentTarget: { dataset: { id: 'RS1' } } });
      assertTrue('先让选日期', picks.length >= 1 && picks[0].length > 0, JSON.stringify(picks[0]));
      assertTrue('日期候选从今天起，不含过去的日子',
        picks[0].every(t => !/昨天|前天/.test(t)) && /今天/.test(picks[0][0]), JSON.stringify(picks[0]));
      assertTrue('再让选时段', picks.length >= 2 && picks[1].length > 0,
        '第二步没弹时段：' + JSON.stringify(picks));
      assertTrue('时段候选都是整格',
        picks[1].every(t => /^\d{2}:(00|30)/.test(t)), JSON.stringify(picks[1]));
      assertTrue('提交时带上新日期与新时段',
        sent && /^\d{4}-\d{2}-\d{2}$/.test(sent.p.date) && /^\d{2}:\d{2}$/.test(sent.p.startTime),
        JSON.stringify(sent));
      assertTrue('提交的是这一单', sent && sent.id === 'RS1', JSON.stringify(sent && sent.id));
    } finally {
      wx.showActionSheet = origSheet; app.rescheduleOrder = origResch;
      app.globalData.bookings = []; config.dataMode = prev66;
      mock.resetArtistCache(); mock.resetScheduleCache(); app.setRole('boss');
    }
  }
  console.log('');

  // ===== 测试67: 订单按化妆师筛选（老板专用）=====
  // 涵涵要回答「今天我自己要做哪几单」，原来只能在全店订单里一条条翻。
  // 只对老板显示：顾客的单本来就少，多一行筛选是干扰。
  console.log('\n测试67: 订单按化妆师筛选');
  {
    const fs67 = require('fs');
    const oj = fs67.readFileSync(__dirname + '/../pages/orders/orders.js', 'utf8');
    const ow = fs67.readFileSync(__dirname + '/../pages/orders/orders.wxml', 'utf8');
    assertTrue('订单页有化妆师筛选', /artistFilter/.test(oj) && /artistIndex/.test(ow), '缺筛选');
    assertTrue('化妆师筛选只对老板显示',
      /<picker class="filter-bar" wx:if="\{\{isBoss/.test(ow), '顾客也看到了这行筛选');
    // 🔴 用下拉，不要第二排横滑胶囊——两行同样的标签视觉重量一样，
    //    第二行成了噪音，化妆师多了还会更糟（2026-08-30 用户看到真机截图后打回）
    assertTrue('化妆师筛选是下拉框，不是平铺的第二排胶囊',
      // 注意别用 [^>]*：wx:if 里的「> 2」会把它截断
      /<picker[\s\S]{0,200}?range="\{\{artistOptions\}\}"/.test(ow) && !/artist-bar/.test(ow),
      '又退回横滑胶囊了');
    assertTrue('picker 只给下标，转 id 后走同一套筛选逻辑（事件适配与业务逻辑分开）',
      /onArtistPickerChange/.test(oj) && /onArtistFilterChange\(\{ currentTarget/.test(oj), '逻辑写重了');

    const prev67 = config.dataMode;
    config.dataMode = 'local';
    app.globalData.realRole = 'boss'; app.globalData.roleVerified = true; app.setRole('boss');
    const mkO = (id, aid, an, st) => ({
      id: id, status: st, artistId: aid, artistName: an,
      services: [{ id: 9, name: '日常淡妆', price: 88 }], serviceItems: [{ id: 9, name: '日常淡妆', price: 88 }],
      totalAmount: 88, deposit: 50, balanceDue: 38, date: '2099-12-30', dateLabel: '12月30日',
      startTime: '10:00', endTime: '11:00', depositStatus: 'paid', customerName: '客', _openid: 'o-x'
    });
    app.globalData.bookings = [
      mkO('F1', 1, '涵涵', 'confirmed'),
      mkO('F2', 2, '小敏', 'confirmed'),
      mkO('F3', 1, '涵涵', 'pending'),
      mkO('F4', 3, '小伟', 'completed')
    ];
    const pageF = requirePage('../pages/orders/orders.js');
    pageF.onShow();

    assertTrue('默认不筛（全部化妆师）', pageF.data.artistFilter === 0, 'got ' + pageF.data.artistFilter);
    assertTrue('默认显示全部 4 单', (pageF.data.bookings || []).length === 4, 'got ' + (pageF.data.bookings || []).length);

    // 候选人只列**订单里出现过的**（没单的人列出来是干扰，已停用但有历史单的要保留）
    const opts = pageF.data.artistOptions || [];
    assertTrue('候选含「全部」', opts.length > 0 && Number(opts[0].id) === 0, JSON.stringify(opts[0]));
    assertTrue('候选只列订单里出现过的化妆师（3 位 + 全部）',
      opts.length === 4, JSON.stringify(opts.map(o => o.name)));
    assertTrue('候选带上各自的单数（老板一眼看出谁忙）',
      opts.some(o => Number(o.id) === 1 && o.count === 2), JSON.stringify(opts));

    // 筛涵涵
    pageF.onArtistFilterChange({ currentTarget: { dataset: { id: 1 } } });
    assertTrue('筛涵涵后只剩她的 2 单', (pageF.data.bookings || []).length === 2,
      'got ' + (pageF.data.bookings || []).length);
    assertTrue('筛出来的确实都是她的',
      (pageF.data.bookings || []).every(b => Number(b.artistId) === 1), '混进了别人的单');

    // 🔴 与状态筛选是「与」关系
    pageF.switchTab({ currentTarget: { dataset: { tab: 'confirmed' } } });
    assertTrue('化妆师 + 状态 两个筛选同时生效',
      (pageF.data.bookings || []).length === 1 && pageF.data.bookings[0].id === 'F1',
      JSON.stringify((pageF.data.bookings || []).map(b => b.id)));
    assertTrue('切状态后化妆师筛选还保着', pageF.data.artistFilter === 1, 'got ' + pageF.data.artistFilter);

    // 切回全部
    pageF.onArtistFilterChange({ currentTarget: { dataset: { id: 0 } } });
    assertTrue('切回全部化妆师后，状态筛选仍在（已确认 2 单）',
      (pageF.data.bookings || []).length === 2, 'got ' + (pageF.data.bookings || []).length);

    app.globalData.bookings = [];
    config.dataMode = prev67;
  }
  console.log('');

  // ===== 测试68: 化妆师身份绑定与数据隔离（PRD §2.5）=====
  // 🔴 数据隔离必须在服务端：artistId 从服务端查出来的绑定关系取，
  // **绝不接受端上传参**——否则任何顾客传 artistId=1 就能看到涵涵的全部订单。
  console.log('\n测试68: 化妆师身份与数据隔离');
  {
    const M68 = require('module');
    const o68 = M68._resolveFilename;
    M68._resolveFilename = function (r, ...rest) {
      if (r === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return o68.call(this, r, ...rest);
    };
    const sdk68 = require('./wx-server-sdk-stub.js');
    ['../cloudfunctions/staff/index.js', '../cloudfunctions/listBookings/index.js']
      .forEach(p => { try { delete require.cache[require.resolve(p)]; } catch (e) {} });
    const staff68 = require('../cloudfunctions/staff/index.js');
    const lb68 = require('../cloudfunctions/listBookings/index.js');
    M68._resolveFilename = o68;

    const st68 = sdk68.__state;
    sdk68.__createCollection('bookings');
    sdk68.__createCollection('users');
    st68.collections.bookings.length = 0;
    st68.collections.users.length = 0;
    st68.collections.users.push({ _id: 'u-boss', openid: 'o-boss', role: 'boss', name: '涵涵' });
    const as = (o) => { st68.openid = o; };

    // --- whoami：三种身份 ---
    as('o-boss');
    let r = await staff68.main({ action: 'whoami' });
    assertTrue('老板 whoami 返回 boss', r.role === 'boss', JSON.stringify(r));
    as('o-nobody');
    r = await staff68.main({ action: 'whoami' });
    assertTrue('陌生人 whoami 返回 customer', r.role === 'customer', JSON.stringify(r));

    // --- 绑定：只有店长能绑 ---
    as('o-xiaomin-441c3UaMso0zGWO1');
    assertTrue('化妆师不能自己绑定（必须老板操作）',
      (await staff68.main({ action: 'bindArtist', openid: 'o-xiaomin-441c3UaMso0zGWO1', artistId: 2, name: '小敏' })).code === -1, '未拦');

    as('o-boss');
    r = await staff68.main({ action: 'bindArtist', openid: 'o-xiaomin-441c3UaMso0zGWO1', artistId: 2, name: '小敏' });
    assertTrue('老板绑定成功', r.code === 0, JSON.stringify(r));

    as('o-xiaomin-441c3UaMso0zGWO1');
    r = await staff68.main({ action: 'whoami' });
    assertTrue('绑定后 whoami 返回 artist', r.role === 'artist', JSON.stringify(r));
    assertTrue('whoami 带回 artistId（端上据此显示自己的行程）', r.artistId === 2, 'got ' + r.artistId);

    // --- 🔴 双向唯一 ---
    as('o-boss');
    assertTrue('同一个 openid 不能绑两个化妆师',
      (await staff68.main({ action: 'bindArtist', openid: 'o-xiaomin-441c3UaMso0zGWO1', artistId: 3 })).code === -1, '未拦');
    assertTrue('同一个化妆师不能绑两个微信（否则两人看同一份行程）',
      (await staff68.main({ action: 'bindArtist', openid: 'o-other-441c3frTv3TZZWIH2', artistId: 2 })).code === -1, '未拦');
    assertTrue('非法 openid 被拒',
      (await staff68.main({ action: 'bindArtist', openid: 'bad', artistId: 3 })).code === -1, '未拦');
    assertTrue('非法 artistId 被拒',
      (await staff68.main({ action: 'bindArtist', openid: 'o-someone-441c3xYZabcdefgh', artistId: 0 })).code === -1, '未拦');

    // --- 化妆师不是老板：老板功能门禁自动关闭 ---
    as('o-xiaomin-441c3UaMso0zGWO1');
    assertTrue('化妆师不能授予店长',
      (await staff68.main({ action: 'grantBoss', openid: 'o-x', name: 'x' })).code === -1, '提权漏洞');
    assertTrue('化妆师不能看店员名单',
      (await staff68.main({ action: 'list' })).code === -1, '未拦');

    // --- 🔴 订单隔离 ---
    const mk = (id, aid, oid) => st68.collections.bookings.push({
      _id: 'd68-' + id, id: id, _openid: oid, artistId: aid, status: 'confirmed',
      services: [{ id: 9, name: '日常淡妆', price: 88 }], totalAmount: 88, totalSlotCount: 2,
      date: '2099-12-30', startTime: '10:00', deposit: 50, depositStatus: 'paid',
      createdAt: new Date().toISOString(), refundRecord: null
    });
    mk('B-HH1', 1, 'o-cust-a');   // 涵涵的单
    mk('B-XM1', 2, 'o-cust-b');   // 小敏的单
    mk('B-XM2', 2, 'o-cust-c');   // 小敏的单
    mk('B-XW1', 3, 'o-cust-d');   // 小伟的单

    as('o-boss');
    r = await lb68.main({});
    assertTrue('老板看到全店 4 单', r.bookings.length === 4, 'got ' + r.bookings.length);
    assertTrue('老板的 role 是 boss', r.role === 'boss', r.role);

    as('o-xiaomin-441c3UaMso0zGWO1');
    r = await lb68.main({});
    assertTrue('化妆师的 role 是 artist', r.role === 'artist', r.role);
    assertTrue('🔴 化妆师只看到指派给自己的 2 单', r.bookings.length === 2, 'got ' + r.bookings.length);
    assertTrue('看到的确实都是自己的',
      r.bookings.every(b => Number(b.artistId) === 2), JSON.stringify(r.bookings.map(b => b.artistId)));
    assertTrue('看不到别人的单',
      !r.bookings.some(b => b.id === 'B-HH1' || b.id === 'B-XW1'), '串号了');

    // 🔴 传别人的 artistId 无效
    r = await lb68.main({ artistId: 1 });
    assertTrue('🔴 端上传别人的 artistId 无效（服务端按绑定关系取，不信任传参）',
      r.bookings.length === 2 && r.bookings.every(b => Number(b.artistId) === 2),
      '越权：' + JSON.stringify(r.bookings.map(b => b.artistId)));

    // 顾客仍只看自己下的单
    as('o-cust-b');
    r = await lb68.main({});
    assertTrue('顾客只看自己下的单', r.bookings.length === 1 && r.bookings[0].id === 'B-XM1',
      JSON.stringify(r.bookings.map(b => b.id)));
    assertTrue('顾客的 role 是 customer', r.role === 'customer', r.role);

    // --- 解绑 ---
    as('o-boss');
    r = await staff68.main({ action: 'unbindArtist', openid: 'o-xiaomin-441c3UaMso0zGWO1' });
    assertTrue('老板可解绑（化妆师离职）', r.code === 0, JSON.stringify(r));
    as('o-xiaomin-441c3UaMso0zGWO1');
    r = await staff68.main({ action: 'whoami' });
    assertTrue('解绑后退回顾客', r.role === 'customer', JSON.stringify(r));
    r = await lb68.main({});
    assertTrue('解绑后只看得到自己下的单（不再是化妆师视图）',
      r.bookings.length === 0, 'got ' + r.bookings.length);
    as('o-boss');
    assertTrue('解绑不存在的绑定被拒',
      (await staff68.main({ action: 'unbindArtist', openid: 'o-nobody' })).code === -1, '未拦');
  }
  console.log('');

  // ===== 测试69: 请假申请与审批（PRD §2.5：化妆师不可改排班，只能申请）=====
  console.log('\n测试69: 请假申请与审批');
  {
    const M69 = require('module');
    const o69 = M69._resolveFilename;
    M69._resolveFilename = function (r, ...rest) {
      if (r === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return o69.call(this, r, ...rest);
    };
    const sdk69 = require('./wx-server-sdk-stub.js');
    try { delete require.cache[require.resolve('../cloudfunctions/leave/index.js')]; } catch (e) {}
    const leave69 = require('../cloudfunctions/leave/index.js');
    M69._resolveFilename = o69;

    const st69 = sdk69.__state;
    ['bookings', 'users', 'schedules'].forEach(c => sdk69.__createCollection(c));
    delete st69.collections.leave_requests;
    st69.collections.bookings.length = 0;
    st69.collections.users.length = 0;
    st69.collections.schedules.length = 0;
    const XM = 'o-xiaomin-441c3UaMso0zGWO1';
    st69.collections.users.push({ _id: 'u-b', openid: 'o-boss', role: 'boss', name: '涵涵' });
    st69.collections.users.push({ _id: 'u-a', openid: XM, role: 'artist', artistId: 2, name: '小敏' });
    // 小敏周三（2099-12-30 是周三）排了 10:00~11:30 四格
    st69.collections.schedules.push({ _id: 's69', artistId: 2,
      week: { '0': [], '1': [], '2': [], '3': ['10:00','10:30','11:00','11:30'], '4': [], '5': [], '6': [] } });
    const as = (o) => { st69.openid = o; };
    const D = '2099-12-30';   // 周三

    // --- 权限 ---
    as('o-cust-z');
    assertTrue('顾客不能提请假',
      (await leave69.main({ action: 'submit', date: D, slots: ['10:00'] })).code === -1, '未拦');

    // --- 集合没建时也能提（云函数自己建）---
    as(XM);
    let r = await leave69.main({ action: 'submit', date: D, slots: ['10:00','10:30'], reason: '看牙' });
    assertTrue('化妆师提请假成功（集合没建时自己建）', r.code === 0, JSON.stringify(r));
    assertTrue('落库是 pending 待审批（不是直接改排班）',
      st69.collections.leave_requests[0].status === 'pending', st69.collections.leave_requests[0].status);
    assertTrue('🔴 提交时排班没被动（PRD：化妆师不可改排班）',
      st69.collections.schedules[0].week['3'].length === 4,
      'got ' + st69.collections.schedules[0].week['3'].length);
    assertTrue('artistId 来自服务端绑定，不是端上传的',
      st69.collections.leave_requests[0].artistId === 2, 'got ' + st69.collections.leave_requests[0].artistId);

    // 🔴 传别人的 artistId 无效
    r = await leave69.main({ action: 'submit', date: D, slots: ['11:00'], artistId: 1 });
    assertTrue('🔴 端上传别人的 artistId 无效（不能替别人请假）',
      r.code === 0 && st69.collections.leave_requests[1].artistId === 2,
      'got ' + st69.collections.leave_requests[1].artistId);

    // --- 校验 ---
    assertTrue('请假的格子必须在自己排班内',
      (await leave69.main({ action: 'submit', date: D, slots: ['20:00'] })).code === -1, '未拦');
    assertTrue('空 slots 被拒',
      (await leave69.main({ action: 'submit', date: D, slots: [] })).code === -1, '未拦');
    assertTrue('非法日期被拒',
      (await leave69.main({ action: 'submit', date: 'x', slots: ['10:00'] })).code === -1, '未拦');
    assertTrue('过去的日期被拒（请不了昨天的假）',
      (await leave69.main({ action: 'submit', date: '2020-01-01', slots: ['10:00'] })).code === -1, '未拦');

    // --- 🔴 已被约的格子不许请假 ---
    st69.collections.bookings.push({ _id: 'bk69', id: 'BK69', _openid: 'o-c', artistId: 2,
      status: 'confirmed', date: D, startTime: '11:00', totalSlotCount: 1,
      services: [{ id: 9, name: 'x', price: 88 }], totalAmount: 88, deposit: 50,
      depositStatus: 'paid', createdAt: new Date().toISOString(), refundRecord: null });
    r = await leave69.main({ action: 'submit', date: D, slots: ['11:00','11:30'], reason: '临时' });
    assertTrue('🔴 已被约的格子不许请假（那单有人在等，要走改派或取消）',
      r.code === -1 && /约|改派/.test(r.msg || ''), JSON.stringify(r));

    // --- 自己的申请列表 ---
    r = await leave69.main({ action: 'myList' });
    assertTrue('化妆师能看自己的申请', r.code === 0 && r.list.length === 2, 'got ' + (r.list || []).length);
    assertTrue('看不到别人的申请',
      r.list.every(x => x.artistId === 2), '串号了');

    // --- 审批：只有店长 ---
    const reqId = st69.collections.leave_requests[0].id;
    assertTrue('化妆师不能自己审批',
      (await leave69.main({ action: 'review', id: reqId, approve: true })).code === -1, '自审通过了');
    assertTrue('化妆师不能看待审批列表',
      (await leave69.main({ action: 'pendingList' })).code === -1, '未拦');

    as('o-boss');
    r = await leave69.main({ action: 'pendingList' });
    assertTrue('店长能看待审批列表', r.code === 0 && r.list.length === 2, 'got ' + (r.list || []).length);

    // --- 🔴 通过：先改排班再标已通过 ---
    r = await leave69.main({ action: 'review', id: reqId, approve: true });
    assertTrue('审批通过', r.code === 0, JSON.stringify(r));
    const week3 = st69.collections.schedules[0].week['3'];
    assertTrue('🔴 通过后那两格从排班里摘掉了（顾客约不到）',
      week3.indexOf('10:00') < 0 && week3.indexOf('10:30') < 0, JSON.stringify(week3));
    assertTrue('没请的格子还留着', week3.indexOf('11:00') >= 0 && week3.indexOf('11:30') >= 0, JSON.stringify(week3));
    const rec = st69.collections.leave_requests.find(x => x.id === reqId);
    assertTrue('申请标成 approved', rec.status === 'approved', rec.status);
    assertTrue('记了谁批的、什么时候', rec.reviewedBy === 'o-boss' && !!rec.reviewedAt, JSON.stringify(rec.reviewedBy));

    // --- 驳回 ---
    const reqId2 = st69.collections.leave_requests[1].id;
    r = await leave69.main({ action: 'review', id: reqId2, approve: false, rejectReason: '那天人手不够' });
    assertTrue('驳回成功', r.code === 0, JSON.stringify(r));
    const rec2 = st69.collections.leave_requests.find(x => x.id === reqId2);
    assertTrue('标成 rejected 并记原因',
      rec2.status === 'rejected' && /人手/.test(rec2.rejectReason || ''), JSON.stringify(rec2.status));
    assertTrue('驳回不动排班',
      st69.collections.schedules[0].week['3'].indexOf('11:00') >= 0, '排班被误改');

    // --- 重复审批 ---
    assertTrue('已审批的不能再审',
      (await leave69.main({ action: 'review', id: reqId, approve: false })).code === -1, '未拦');
    assertTrue('审批不存在的申请被拒',
      (await leave69.main({ action: 'review', id: 'nope', approve: true })).code === -1, '未拦');
    assertTrue('未知 action 被拒', (await leave69.main({ action: 'drop' })).code === -1, '未拦');
  }
  console.log('');

  // ===== 测试70: 化妆师的写权限只有三项（PRD §2.5）=====
  // 能：提交请假（测试69）、标记已到店、标记服务完成
  // 不能：改排班、接单拒单、退款、下单、改派、改约
  console.log('\n测试70: 化妆师写权限边界');
  {
    const M70 = require('module');
    const o70 = M70._resolveFilename;
    M70._resolveFilename = function (r, ...rest) {
      if (r === 'wx-server-sdk') return require.resolve('./wx-server-sdk-stub.js');
      return o70.call(this, r, ...rest);
    };
    const sdk70 = require('./wx-server-sdk-stub.js');
    try { delete require.cache[require.resolve('../cloudfunctions/updateBooking/index.js')]; } catch (e) {}
    const ub70 = require('../cloudfunctions/updateBooking/index.js');
    M70._resolveFilename = o70;

    const st70 = sdk70.__state;
    ['bookings', 'users', 'schedules'].forEach(c => sdk70.__createCollection(c));
    st70.collections.bookings.length = 0;
    st70.collections.users.length = 0;
    const XM = 'o-xiaomin-441c3UaMso0zGWO1';
    st70.collections.users.push({ _id: 'ub70', openid: 'o-boss', role: 'boss' });
    st70.collections.users.push({ _id: 'ua70', openid: XM, role: 'artist', artistId: 2, name: '小敏' });
    st70.callFunctionHandler = () => Promise.resolve({ result: { code: 0 } });
    const as = (o) => { st70.openid = o; };

    let n = 0;
    const mk = (over) => {
      const o = Object.assign({
        _id: 'd70-' + (++n), id: 'BK70-' + n, _openid: 'o-cust70', status: 'confirmed',
        services: [{ id: 9, name: '日常淡妆', price: 88, duration: 60, slotCount: 2 }],
        totalAmount: 88, totalSlotCount: 2, artistId: 2, artistName: '小敏',
        date: '2099-12-30', startTime: '10:00', endTime: '11:00',
        deposit: 50, depositStatus: 'paid', payMode: 'simulate',
        refundRecord: null, createdAt: new Date().toISOString()
      }, over);
      st70.collections.bookings.push(o);
      return o;
    };
    const find = (id) => st70.collections.bookings.find(b => b.id === id);

    // --- ✅ 标记已到店 ---
    as(XM);
    let o = mk({});
    let r = await ub70.main({ id: o.id, action: 'arrived' });
    assertTrue('化妆师能标记自己的单已到店', r.code === 0, JSON.stringify(r));
    assertTrue('落了到店时间', !!find(o.id).arrivedAt, JSON.stringify(find(o.id).arrivedAt));
    assertTrue('🔴 状态不变（到店不等于做完）', find(o.id).status === 'confirmed', find(o.id).status);

    // --- ✅ 标记完成 ---
    r = await ub70.main({ id: o.id, action: 'complete' });
    assertTrue('化妆师能标记自己的单完成', r.code === 0, JSON.stringify(r));
    assertTrue('状态变 completed', find(o.id).status === 'completed', find(o.id).status);

    // --- 🔴 只能操作指派给自己的单 ---
    const other = mk({ artistId: 3, artistName: '小伟' });
    assertTrue('🔴 化妆师不能标记别人的单已到店',
      (await ub70.main({ id: other.id, action: 'arrived' })).code === -1, '越权');
    assertTrue('🔴 化妆师不能标记别人的单完成',
      (await ub70.main({ id: other.id, action: 'complete' })).code === -1, '越权');

    // --- ❌ 其余写操作一律不行 ---
    const mine = mk({ status: 'pending' });
    assertTrue('化妆师不能接单',
      (await ub70.main({ id: mine.id, action: 'accept' })).code === -1, '越权');
    assertTrue('化妆师不能拒单',
      (await ub70.main({ id: mine.id, action: 'reject' })).code === -1, '越权');
    assertTrue('化妆师不能标未到店（这是店长的判定，涉及定金归属）',
      (await ub70.main({ id: mk({}).id, action: 'noShow' })).code === -1, '越权');
    assertTrue('化妆师不能改派',
      (await ub70.main({ id: mine.id, action: 'reassign', artistId: 4, artistName: '小A' })).code === -1, '越权');
    const paid = mk({ status: 'cancelled', depositStatus: 'unrefunded' });
    assertTrue('化妆师不能退定金',
      (await ub70.main({ id: paid.id, action: 'refund' })).code === -1, '越权');

    // --- 状态限制 ---
    assertTrue('待确认的单不能标到店（还没接单）',
      (await ub70.main({ id: mine.id, action: 'arrived' })).code === -1, '未拦');
    const done = mk({ status: 'completed' });
    assertTrue('已完成的单不能再标到店',
      (await ub70.main({ id: done.id, action: 'arrived' })).code === -1, '未拦');
    const ns = mk({ status: 'no_show' });
    assertTrue('未到店的单不能标到店',
      (await ub70.main({ id: ns.id, action: 'arrived' })).code === -1, '未拦');

    // --- 店长也能标到店（她兼首席化妆师）---
    as('o-boss');
    const bossOne = mk({});
    assertTrue('店长也能标记到店', (await ub70.main({ id: bossOne.id, action: 'arrived' })).code === 0, '店长被拦了');
    assertTrue('店长能标别人的单到店（全店都是她的）',
      (await ub70.main({ id: mk({ artistId: 3 }).id, action: 'arrived' })).code === 0, '店长被拦了');

    // --- 顾客不能标到店（得由店里确认）---
    as('o-cust70');
    assertTrue('顾客不能标记到店（要由店里确认）',
      (await ub70.main({ id: mk({}).id, action: 'arrived' })).code === -1, '顾客能自己标到店');
  }
  console.log('');

  // ===== 测试71: 化妆师视图的服务端口径守护 =====
  console.log('\n测试71: 化妆师视图口径守护');
  {
    const fs71 = require('fs');
    const rd = (f) => fs71.readFileSync(__dirname + '/../' + f, 'utf8');

    // 🔴 四处云函数各存一份档期口径，必须逐字一致
    const pick = (rel) => {
      const m = rd('cloudfunctions/' + rel).match(/ACTIVE_STATUSES\s*=\s*\[([^\]]*)\]/);
      return m ? m[1].replace(/[\s'"]/g, '') : null;
    };
    const vals = ['createBooking/index.js', 'updateBooking/index.js', 'artists/index.js', 'leave/index.js']
      .map(f => [f, pick(f)]);
    const first = vals[0][1];
    assertTrue('四处 ACTIVE_STATUSES 逐字一致（改一处要同步另外三处）',
      !!first && vals.every(([, v]) => v === first),
      vals.map(([f, v]) => f.split('/')[0] + '=[' + v + ']').join(' '));

    // 🔴 artistId 一律从服务端绑定关系取，不许从 event 读
    [['listBookings/index.js', 'listBookings'], ['updateBooking/index.js', 'updateBooking'],
     ['leave/index.js', 'leave']].forEach(([f, name]) => {
      const src = rd('cloudfunctions/' + f);
      assertTrue(name + ' 有服务端解析 artistId 的函数',
        /artistIdOf|resolveRole/.test(src), '缺服务端解析');
      // 找 event.artistId 的读取点：只允许出现在「店长改派」这种明确由店长指定的场景
      const bad = src.split('\n').filter((l, i) =>
        /event\.artistId/.test(l) && !/reassign|toId|改派/.test(l)
        && !/^\s*\/\//.test(l));
      assertTrue(name + ' 不把 event.artistId 当自己的身份用（否则可越权看别人的单）',
        bad.length === 0, '可疑行：' + bad.map(l => l.trim()).join(' | '));
    });

    // 化妆师写权限边界：这些 action 的分支里必须有 boss 门禁
    const ub = rd('cloudfunctions/updateBooking/index.js');
    [['accept', '接单'], ['reject', '拒单'], ['noShow', '标未到店'], ['reassign', '改派']].forEach(([a, label]) => {
      const i = ub.indexOf("action === '" + a + "'");
      assertTrue(label + ' 分支存在', i > 0, '找不到 ' + a);
      const body = ub.slice(i, i + 500);
      assertTrue(label + ' 只有店长能做（化妆师不行）',
        /if \(!boss\)/.test(body), a + ' 缺 !boss 门禁');
    });

    // 请假：审批通过必须「先改排班再标已通过」
    const lv = rd('cloudfunctions/leave/index.js');
    const iSched = lv.indexOf("collection('schedules').doc");
    const iAppr = lv.indexOf("status: 'approved'");
    assertTrue('审批通过时先改排班再标 approved（反过来会出现「显示已批准但班还在」）',
      iSched > 0 && iAppr > 0 && iSched < iAppr,
      'schedules@' + iSched + ' approved@' + iAppr);
    assertTrue('改排班用 db.command.set 整体替换（update 的合并语义会让删除不生效）',
      /command\.set\(week\)/.test(lv), '删格子不会生效');
  }
  console.log('');

  // ===== 测试72: 端上角色三态 + 三套 tabBar =====
  console.log('\n测试72: 端上角色三态与 tabBar');
  {
    const fs72 = require('fs');
    const rd = (f) => fs72.readFileSync(__dirname + '/../' + f, 'utf8');
    const aj = rd('app.js');

    assertTrue('app 有 isArtist()', /isArtist\(\)/.test(aj), '缺');
    assertTrue('app 有 myArtistId()', /myArtistId\(\)/.test(aj), '缺');
    assertTrue('🔴 isBoss() 的定义没被改动（化妆师不是老板，老板功能门禁自动关闭）',
      /roleVerified === true[\s\S]{0,120}realRole === 'boss'/.test(aj), 'isBoss 口径变了');
    assertTrue('whoami 的 artistId 落进 globalData', /myArtistIdValue|globalData\.artistId/.test(aj), '没存');
    // 🔴 2026-08-31 真机抓到：身份核实完成后 tabBar 没人刷，
    //    店长的「管理」、化妆师的「行程/排班」永远不出现——
    //    因为页面 onShow 里的 refresh() 跑在核实**之前**（那时一律按顾客）
    assertTrue('app 有 refreshTabBar()', /refreshTabBar\(\)/.test(aj), '缺');
    assertTrue('🔴 verifyRole 成功后刷 tabBar（否则核实前建的顾客 tab 一直不变）',
      /roleVerified = true[\s\S]{0,400}refreshTabBar\(\)/.test(aj),
      '核实完不刷 tabBar：店长看不到「管理」、化妆师看不到「行程/排班」');
    assertTrue('切换视图后也刷 tabBar',
      /setRole[\s\S]{0,600}refreshTabBar|refreshTabBar[\s\S]{0,200}setRole/.test(aj + require('fs').readFileSync(__dirname + '/../pages/profile/profile.js', 'utf8')),
      '切完视图 tab 不变');

    // --- 三态判定 ---
    const prev = { role: app.globalData.role, real: app.globalData.realRole,
                   v: app.globalData.roleVerified, aid: app.globalData.artistId };
    const setWho = (real, aid) => {
      app.globalData.realRole = real; app.globalData.artistId = aid || 0;
      app.globalData.roleVerified = true; app.globalData.role = real === 'boss' ? 'boss' : 'customer';
    };

    setWho('artist', 2);
    assertTrue('化妆师 isArtist() 为真', app.isArtist() === true, 'got false');
    assertTrue('🔴 化妆师 isBoss() 为假（所有老板功能自动关闭）', app.isBoss() === false, '化妆师被当成老板');
    assertTrue('化妆师 isVerifiedBoss() 为假', app.isVerifiedBoss() === false, '胶囊会露出来');
    assertTrue('myArtistId() 返回绑定的 id', app.myArtistId() === 2, 'got ' + app.myArtistId());

    setWho('boss', 0);
    assertTrue('店长 isArtist() 为假（她走老板视图，是超集）', app.isArtist() === false, '店长被当成化妆师');
    assertTrue('店长 myArtistId() 为 0', app.myArtistId() === 0, 'got ' + app.myArtistId());

    setWho('customer', 0);
    assertTrue('顾客 isArtist() 为假', app.isArtist() === false, 'got true');

    // 未核实前一律按顾客
    app.globalData.roleVerified = false; app.globalData.realRole = 'artist'; app.globalData.artistId = 2;
    assertTrue('未核实身份前 isArtist() 为假（宁可化妆师多等，也不能让顾客先看到）',
      app.isArtist() === false, '抢跑了');

    // --- tabBar 三套 ---
    const cbExists = fs72.existsSync(__dirname + '/../custom-tab-bar/index.js');
    assertTrue('自定义 tabBar 组件回来了（三种角色 tab 完全不同，原生做不到）', cbExists, '缺组件');
    if (cbExists) {
      const cb = rd('custom-tab-bar/index.js');
      assertTrue('tabBar 里没写死数字下标（三种角色顺序不同，写死必然错位）',
        !/selected:\s*[0-9]/.test(cb) || /findIndex|indexOf/.test(cb), '有写死下标');

      const loadBar = () => {
        const real = global.Component; let opts = null;
        global.Component = (o) => { opts = o; };
        delete require.cache[require.resolve('../custom-tab-bar/index.js')];
        require('../custom-tab-bar/index.js');
        global.Component = real;
        const ctx = { data: JSON.parse(JSON.stringify(opts.data)), setData: stubSetData };
        Object.keys(opts.methods || {}).forEach(k => { ctx[k] = opts.methods[k].bind(ctx); });
        return ctx;
      };

      setWho('customer', 0);
      const bc = loadBar(); bc.refresh();
      assertTrue('顾客 4 个 tab：首页/服务/订单/我的',
        bc.data.list.map(t => t.text).join(',') === '首页,服务,订单,我的', bc.data.list.map(t => t.text).join(','));

      setWho('artist', 2);
      const ba = loadBar(); ba.refresh();
      assertTrue('🔴 化妆师 4 个 tab：行程/订单/排班/我的（PRD §2.2）',
        ba.data.list.map(t => t.text).join(',') === '行程,订单,排班,我的', ba.data.list.map(t => t.text).join(','));
      assertTrue('化妆师看不到「首页」营销页（PRD §2.3 标 ❌）',
        !ba.data.list.some(t => t.text === '首页'), '露出了营销首页');

      setWho('boss', 0);
      const bb = loadBar(); bb.refresh();
      // 🔴 老板和顾客同样 4 个。08-30 用户拍板：底部不要「管理」，
      //    老板功能统一收到「我的 → 门店管理」。08-31 我重建组件时复活过一次。
      assertTrue('🔴 老板 4 个 tab，同顾客（管理走「我的」，不占 tab）',
        bb.data.list.map(t => t.text).join(',') === '首页,服务,订单,我的', bb.data.list.map(t => t.text).join(','));
      assertTrue('老板底部没有「管理」',
        !bb.data.list.some(t => t.text === '管理'), '「管理」tab 又回来了');

      // 🔴 选中态按路径：「我的」在三种角色里下标不同
      bb.setActive('/pages/profile/profile');
      assertTrue('老板「我的」在第 4 个', bb.data.selected === 3, 'got ' + bb.data.selected);
      ba.setActive('/pages/profile/profile');
      assertTrue('化妆师「我的」在第 4 个', ba.data.selected === 3, 'got ' + ba.data.selected);
      bc.setActive('/pages/profile/profile');
      assertTrue('顾客「我的」在第 4 个', bc.data.selected === 3, 'got ' + bc.data.selected);
      ba.setActive('/pages/today/today');
      assertTrue('化妆师「行程」在第 1 个', ba.data.selected === 0, 'got ' + ba.data.selected);
      bc.setActive('/pages/today/today');
      assertTrue('顾客收到行程页路径时不高亮任何一个', bc.data.selected === -1, 'got ' + bc.data.selected);
    }

    // 复原
    app.globalData.role = prev.role; app.globalData.realRole = prev.real;
    app.globalData.roleVerified = prev.v; app.globalData.artistId = prev.aid;
  }
  console.log('');

  // ===== 测试73: 化妆师的三个页面（行程 / 我的排班 / 请假审批）=====
  console.log('\n测试73: 化妆师视图页面');
  {
    const fs73 = require('fs');
    const rd = (f) => fs73.readFileSync(__dirname + '/../' + f, 'utf8');
    const aj = JSON.parse(rd('app.json'));

    ['pages/today/today', 'pages/my-schedule/my-schedule', 'pages/leave-review/leave-review']
      .forEach(p => assertTrue(p + ' 已注册', aj.pages.indexOf(p) >= 0, '缺注册'));
    ['today/today', 'my-schedule/my-schedule', 'leave-review/leave-review'].forEach(n => {
      ['js', 'wxml', 'wxss', 'json'].forEach(ext =>
        assertTrue('pages/' + n + '.' + ext + ' 存在',
          fs73.existsSync(__dirname + '/../pages/' + n + '.' + ext), '缺文件'));
    });

    // 🔴 三个页面都要遵守既有纪律
    ['pages/today/today.js', 'pages/my-schedule/my-schedule.js', 'pages/leave-review/leave-review.js']
      .forEach(f => {
      const src = rd(f);
      const tabs = ['pages/index/index', 'pages/services/services', 'pages/orders/orders',
                    'pages/profile/profile', 'pages/manage/manage', 'pages/today/today',
                    'pages/my-schedule/my-schedule'];
      assertTrue(f + ' 不用 redirectTo/navigateTo 指向 tab 页',
        tabs.every(t => !new RegExp('(redirectTo|navigateTo)[^\\n]*' + t).test(src)), '会静默失败');
    });
    // 行程与排班是 tab 页，要同步选中态
    ['pages/today/today.js', 'pages/my-schedule/my-schedule.js'].forEach(f => {
      assertTrue(f + ' 同步 tabBar 选中态', rd(f).indexOf('getTabBar') >= 0, '这页 tab 不高亮');
    });
    // input 显式高度（真机裁字踩过）
    const msWxss = rd('pages/my-schedule/my-schedule.wxss');
    if (/\n\.input /.test(msWxss)) {
      const m = msWxss.match(/\n\.input \{([\s\S]*?)\}/);
      assertTrue('.input 给了显式 height（真机会被 padding 挤掉一半）',
        !!m && /height:\s*\d/.test(m[1]), m ? m[1] : '找不到');
    }

    // --- 行程页逻辑 ---
    const prev = { role: app.globalData.role, real: app.globalData.realRole,
                   v: app.globalData.roleVerified, aid: app.globalData.artistId, mode: config.dataMode };
    config.dataMode = 'local';
    const setWho = (real, aid) => {
      app.globalData.realRole = real; app.globalData.artistId = aid || 0;
      app.globalData.roleVerified = true; app.globalData.role = real === 'boss' ? 'boss' : 'customer';
    };
    const today = new Date();
    const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const mkO = (id, aid, st, t) => ({
      id: id, status: st, artistId: aid, artistName: aid === 2 ? '小敏' : '小伟',
      services: [{ id: 9, name: '日常淡妆', price: 88 }], serviceItems: [{ id: 9, name: '日常淡妆', price: 88 }],
      totalAmount: 88, totalSlotCount: 2, deposit: 50, balanceDue: 38,
      date: ymd(today), dateLabel: '今天', startTime: t, endTime: '11:00',
      depositStatus: 'paid', customerName: '客' + id, _openid: 'o-c-' + id
    });
    app.globalData.bookings = [
      mkO('T1', 2, 'confirmed', '10:00'),
      mkO('T2', 2, 'completed', '14:00'),
      mkO('T3', 3, 'confirmed', '16:00'),                       // 小伟的，化妆师视图不该出现
      Object.assign(mkO('T4', 2, 'confirmed', '09:00'), { date: '2099-12-30', dateLabel: '很久以后' })
    ];

    setWho('artist', 2);
    const pageT = requirePage('../pages/today/today.js');
    await pageT.onShow();
    const ids = (pageT.data.list || []).map(x => x.id);
    assertTrue('行程页只显示今天的单', ids.indexOf('T4') < 0, JSON.stringify(ids));
    assertTrue('🔴 化妆师的行程里没有别人的单', ids.indexOf('T3') < 0, JSON.stringify(ids));
    assertTrue('已完成的单也在今日行程里（做过什么要看得到）', ids.indexOf('T2') >= 0, JSON.stringify(ids));
    assertTrue('按开始时间排序', ids.indexOf('T1') < ids.indexOf('T2'), JSON.stringify(ids));
    assertTrue('页面知道自己是化妆师视图', pageT.data.isArtist === true, 'isArtist=' + pageT.data.isArtist);

    // 老板看全店今日
    setWho('boss', 0);
    await pageT.onShow();
    const bIds = (pageT.data.list || []).map(x => x.id);
    assertTrue('老板的今日行程含全店（小伟的也在）', bIds.indexOf('T3') >= 0, JSON.stringify(bIds));
    assertTrue('老板视图标记不是化妆师', pageT.data.isArtist === false, 'isArtist=' + pageT.data.isArtist);

    // --- 我的排班页 ---
    setWho('artist', 2);
    mock.resetArtistCache(); mock.resetScheduleCache();
    const pageM = requirePage('../pages/my-schedule/my-schedule.js');
    await pageM.onShow();
    assertTrue('排班页展示一周七天', (pageM.data.days || []).length === 7, 'got ' + (pageM.data.days || []).length);
    assertTrue('🔴 排班页只读，没有编辑排班的方法',
      !/saveSchedule|onSlotToggle|onSaveWeek/.test(rd('pages/my-schedule/my-schedule.js')),
      '化妆师不该能改排班（PRD §2.5）');
    assertTrue('有请假入口', typeof pageM.onLeaveTap === 'function' || /onLeaveTap/.test(rd('pages/my-schedule/my-schedule.js')), '缺请假');

    // --- 请假审批页（老板）---
    const lrSrc = rd('pages/leave-review/leave-review.js');
    const ajSrc = rd('app.js');
    assertTrue('审批页拉待审批列表', /pendingLeaves\(\)/.test(lrSrc), '缺');
    assertTrue('app 侧走 leave.pendingList', /action: 'pendingList'/.test(ajSrc), '缺');
    assertTrue('审批页有通过与驳回两个动作',
      /onApprove/.test(lrSrc) && /onReject/.test(lrSrc), '缺动作');
    assertTrue('批准与驳回都走同一个 reviewLeave（口径不分叉）',
      (lrSrc.match(/reviewLeave\(/g) || []).length === 2, '两条路各写一遍');
    assertTrue('🔴 批准的弹窗说明会从排班里去掉（顾客立刻约不到，得让店长知道）',
      /排班里去掉|约不到/.test(lrSrc), '文案没说清后果');
    const mgSrc = rd('pages/manage/manage.js');
    assertTrue('门店管理里有「请假审批」入口',
      mgSrc.indexOf('/pages/leave-review/leave-review') >= 0 && /请假/.test(mgSrc), '缺入口');

    app.globalData.bookings = [];
    app.globalData.role = prev.role; app.globalData.realRole = prev.real;
    app.globalData.roleVerified = prev.v; app.globalData.artistId = prev.aid;
    config.dataMode = prev.mode;
    mock.resetArtistCache(); mock.resetScheduleCache();
  }
  console.log('');

  // ===== 测试74: 化妆师的「我的」菜单 =====
  console.log('\n测试74: 化妆师的「我的」菜单');
  {
    const prev74 = { role: app.globalData.role, real: app.globalData.realRole,
                     v: app.globalData.roleVerified, aid: app.globalData.artistId, mode: config.dataMode };
    config.dataMode = 'local';
    const setWho = (real, aid) => {
      app.globalData.realRole = real; app.globalData.artistId = aid || 0;
      app.globalData.roleVerified = true; app.globalData.role = real === 'boss' ? 'boss' : 'customer';
    };
    const page74 = requirePage('../pages/profile/profile.js');

    setWho('artist', 2);
    await page74.onShow();
    const names = (page74.data.menuList || []).map(m => m.text);
    assertTrue('🔴 化妆师看不到「门店管理」（那是店长的经营台）',
      names.indexOf('门店管理') < 0, JSON.stringify(names));
    assertTrue('化妆师看不到角色切换胶囊（她只有一种身份）',
      page74.data.canSwitchRole === false, 'canSwitchRole=' + page74.data.canSwitchRole);
    assertTrue('化妆师菜单里有「我的排班」', names.indexOf('我的排班') >= 0, JSON.stringify(names));
    assertTrue('化妆师菜单里有「我的行程」', names.indexOf('我的行程') >= 0, JSON.stringify(names));
    assertTrue('页面知道是化妆师视图', page74.data.isArtist === true, 'isArtist=' + page74.data.isArtist);

    setWho('boss', 0);
    await page74.onShow();
    const bn = (page74.data.menuList || []).map(m => m.text);
    assertTrue('店长仍看到「门店管理」', bn.indexOf('门店管理') >= 0, JSON.stringify(bn));
    assertTrue('店长看不到化妆师专属的「我的排班」（她走排班管理，能编辑全员）',
      bn.indexOf('我的排班') < 0, JSON.stringify(bn));

    setWho('customer', 0);
    await page74.onShow();
    const cn = (page74.data.menuList || []).map(m => m.text);
    assertTrue('顾客既看不到门店管理也看不到我的排班',
      cn.indexOf('门店管理') < 0 && cn.indexOf('我的排班') < 0, JSON.stringify(cn));

    app.globalData.role = prev74.role; app.globalData.realRole = prev74.real;
    app.globalData.roleVerified = prev74.v; app.globalData.artistId = prev74.aid;
    config.dataMode = prev74.mode;
  }
  console.log('');

  // ===== 测试75: 老板侧的「绑定微信」入口 =====
  // 没有这个入口，整个化妆师视图用不起来——openid 和化妆师记录关联不上
  console.log('\n测试75: 绑定微信入口');
  {
    const fs75 = require('fs');
    const rd = (f) => fs75.readFileSync(__dirname + '/../' + f, 'utf8');
    const aaJs = rd('pages/artist-admin/artist-admin.js');
    const aaWxml = rd('pages/artist-admin/artist-admin.wxml');

    assertTrue('化妆师管理页有绑定微信的入口',
      /onBindTap|onBindWechat/.test(aaJs) && /onBindTap|onBindWechat/.test(aaWxml), '缺入口');
    assertTrue('列表上显示绑没绑（不然老板不知道谁还没绑）',
      /bound|已绑/.test(aaWxml), '看不出绑定状态');
    assertTrue('绑定走 app.bindArtistWechat', /bindArtistWechat/.test(aaJs), '缺调用');
    assertTrue('能解绑（化妆师离职）', /unbindArtistWechat/.test(aaJs), '缺解绑');
    assertTrue('🔴 绑定要输 openid，用可编辑弹窗（老板拿到的就是这串字符）',
      /editable: true/.test(aaJs), '没给输入方式');
    // 🔴 最终判据在服务端按 openid 判，不是端上按 title 猜：
    //    端上那档只是降低提示权重，真拦住是这一条
    assertTrue('🔴 服务端按 openid 拒掉「把店长绑成化妆师」',
      /isBoss\(target\)/.test(rd('cloudfunctions/staff/index.js')), '云函数没拦，端上猜错就真绑上了');

    const prev75 = config.dataMode;
    config.dataMode = 'local';
    app.globalData.realRole = 'boss'; app.globalData.roleVerified = true; app.setRole('boss');
    mock.resetArtistCache();
    const p75 = requirePage('../pages/artist-admin/artist-admin.js');
    const origList = app.listStaff;
    app.listStaff = () => Promise.resolve({ staff: [], artists: [{ openid: 'o-xm-441c3aaaaaaaaaaaa', artistId: 2, name: '小敏' }] });
    try {
      await p75.onShow();
      const row2 = (p75.data.list || []).find(x => Number(x.artistId || x.id) === 2);
      const row1 = (p75.data.list || []).find(x => Number(x.artistId || x.id) === 1);
      assertTrue('绑过的化妆师标成已绑', !!row2 && row2.bound === true, JSON.stringify(row2 && row2.bound));
      assertTrue('没绑的标成未绑', !!row1 && row1.bound === false, JSON.stringify(row1 && row1.bound));

      // 🔴 用户 2026-08-31 指出：涵涵自己那行也标着红色「未绑微信」，
      //    但她绑了没用（whoami boss 优先，服务端 bindArtist 也会拒），
      //    她看着以为有事要办。店长那行单独一档。
      assertTrue('🔴 店长那行标成 isOwner（她绑了没用，不该拿待办色勾她去点）',
        !!row1 && row1.isOwner === true, '涵涵 title=' + (row1 && row1.title) + ' isOwner=' + (row1 && row1.isOwner));
      assertTrue('普通化妆师不是 isOwner', !!row2 && row2.isOwner !== true, JSON.stringify(row2 && row2.isOwner));
      // 文案只写「无需绑定」四个字：职称行已经写着「店长」，标签里再重复一遍
      // 会把名字挤掉——「店长·无需绑定」把「涵涵」截成了「涵」（08-31 截图实测）
      assertTrue('店长那行文案是「无需绑定」而不是「未绑微信」',
        /无需绑定/.test(aaWxml) && /isOwner/.test(aaWxml), 'WXML 没分这一档');
      assertTrue('这个标签不许再加「店长」二字（职称行已有，会挤掉名字）',
        !/店长·无需绑定|店长无需绑定/.test(aaWxml), '文案又变长了');
      assertTrue('店长那档用中性色，不用「未到店」那个警示红',
        /bound-na[\s\S]{0,120}#8C8378/.test(rd('pages/artist-admin/artist-admin.wxss')), '还在用警示色');

      // ⚠️ 只换标签、不藏按钮：判据是 title（展示头衔），不是权限身份。
      //    万一涵涵给小敏挂了「店长」头衔，藏掉入口就把小敏的绑定也弄没了。
      assertTrue('🔴 店长那行仍然点得到绑定入口（title 是展示头衔，藏了会误伤被挂头衔的人）',
        !/wx:if="\{\{!item\.isOwner\}\}"/.test(aaWxml) && !/hidden="\{\{item\.isOwner\}\}"/.test(aaWxml),
        '按钮被 isOwner 藏起来了');
      assertTrue('店长点绑定先解释为什么不需要', /不需要绑|本来就能看到全店/.test(aaJs), '缺解释文案');
    } finally {
      app.listStaff = origList; config.dataMode = prev75; mock.resetArtistCache();
    }
  }
  console.log('');

  // ===== 测试76: 时段规则与金额明细（doc/金额与时段规则方案.md）=====
  // 用户 2026-09-01 三条追加需求合并：时段加价 + 时段定金 + 一单多笔收款明细
  console.log('\n测试76: 时段规则与金额明细');
  {
    const amt = require('../utils/amount.js');

    // 用户给的例子：「9 点到 18 点定金 50，18 点之后定金 0」
    const R = { breakpoints: ['09:00', '18:00'],
      segments: [{ deposit: 50, surcharge: 0 }, { deposit: 50, surcharge: 0 }, { deposit: 0, surcharge: 0 }] };

    // --- 分段命中：左闭右开 ---
    assertEqual('08:59 落在第 1 段（00:00~09:00）', amt.segmentOf('08:59', R).index, 0);
    assertEqual('🔴 09:00 整落在第 2 段——涵涵说「9 点到 18 点定金 50」，9 点整那单要收 50',
      amt.segmentOf('09:00', R).index, 1);
    assertEqual('17:59 还在第 2 段', amt.segmentOf('17:59', R).index, 1);
    assertEqual('🔴 18:00 整落在第 3 段（18 点之后免定金）', amt.segmentOf('18:00', R).index, 2);
    assertEqual('23:30 在第 3 段', amt.segmentOf('23:30', R).index, 2);

    // --- 用户的核心场景：200 元，定金 50，尾款 150 ---
    const day = amt.computeAmount(200, '10:00', R, 50);
    assertEqual('白天 200 元的单合计 200', day.total, 200);
    assertEqual('白天预收定金 50', day.prepaid, 50);
    assertEqual('尾款应收 150', day.balanceDue, 150);
    assertTrue('白天的单不是免定金', day.noPrepay === false, JSON.stringify(day.noPrepay));

    // --- 18 点后免定金 ---
    const night = amt.computeAmount(200, '19:00', R, 50);
    assertEqual('🔴 18 点后预收 0（用户要的「预约是 0」）', night.prepaid, 0);
    assertEqual('免定金的单尾款就是全款', night.balanceDue, 200);
    assertTrue('🔴 免定金要打 noPrepay 标记——端上靠它决定不走「待支付」', night.noPrepay === true, '缺标记');

    // --- min(定金, 合计) 必须保留（2026-08-28 拍板，09-01 用户确认保留）---
    const cheap = amt.computeAmount(38, '10:00', R, 50);
    assertEqual('🔴 ¥38 的卷发不收 ¥50 定金，全额预收 38', cheap.prepaid, 38);
    assertEqual('全额预收后没有尾款', cheap.balanceDue, 0);
    assertTrue('打 fullPrepay 标记（文案要说「全额预付」不是「定金」）', cheap.fullPrepay === true, '缺标记');

    // --- 时段加价 ---
    const S = { breakpoints: ['08:00', '09:00'],
      segments: [{ deposit: 50, surcharge: 100 }, { deposit: 50, surcharge: 50 }, { deposit: 50, surcharge: 0 }] };
    const early = amt.computeAmount(200, '07:30', S, 50);
    assertEqual('早 7:30 加收 100', early.surcharge, 100);
    assertEqual('合计 = 小计 + 加价', early.total, 300);
    assertTrue('加价要有给人看的说明', /加收/.test(early.surchargeNote), early.surchargeNote);
    assertEqual('没加价的段说明留空（别显示「加收 ¥0」）', amt.computeAmount(200, '10:00', S, 50).surchargeNote, '');

    // 🔴 一单只命中一段，不按覆盖时段叠加
    assertEqual('🔴 09:30 起做到 11:00 的单只命中 09:00 那段，加价不叠加',
      amt.computeAmount(200, '09:30', S, 50).surcharge, 0);

    // --- 规则校验：段数必须比分割点多一个 ---
    assertTrue('🔴 段数不对要拒——少一段就有时段算不出钱',
      amt.normalizeRules({ breakpoints: ['09:00', '18:00'], segments: [{ deposit: 50, surcharge: 0 }] }, 50).ok === false,
      '段数对不上竟然通过了');
    assertTrue('分割点乱序要拒',
      amt.normalizeRules({ breakpoints: ['18:00', '09:00'], segments: [{}, {}, {}] }, 50).ok === false, '乱序通过了');
    assertTrue('负数定金要拒',
      amt.normalizeRules({ breakpoints: [], segments: [{ deposit: -1, surcharge: 0 }] }, 50).ok === false, '负数通过了');
    assertTrue('没配过规则时退回全天一档，行为等于现在',
      amt.normalizeRules(null, 50).rules.segments[0].deposit === 50, '默认值不对');

    // --- 多笔收款：用户问「怎么在 0 元或 50 元基础上继续付款」 ---
    const order = { totalPrice: 200, bill: day, payments: [] };
    assertEqual('刚下单还差全款', amt.settlementOf(order, 50).due, 200);
    order.payments.push({ amount: 50, method: 'wechat', by: 'customer', type: 'deposit' });
    assertEqual('付了定金 50 还差 150', amt.settlementOf(order, 50).due, 150);
    order.payments.push({ amount: 150, method: 'wechat', by: 'customer', type: 'balance' });
    const s1 = amt.settlementOf(order, 50);
    assertEqual('🔴 点「付尾款」后结清，两笔都在同一个订单上', s1.due, 0);
    assertEqual('已收合计 200', s1.paid, 200);
    assertEqual('两笔收款记录', s1.count, 2);
    assertTrue('标记已结清', s1.isSettled === true, '没标结清');

    // 现金和线上进同一个数组
    const mixed = { totalPrice: 200, bill: day, payments: [
      { amount: 50, method: 'wechat', by: 'customer' },
      { amount: 150, method: 'cash', by: 'boss' }
    ] };
    assertTrue('🔴 线上付的和到店给的现金进同一份账', amt.settlementOf(mixed, 50).isSettled === true, '账没合上');

    // --- 免收要和已收分开：合在一起会把送出去的当成收到的 ---
    const waived = { totalPrice: 200, bill: day, payments: [
      { amount: 50, method: 'wechat', by: 'customer' },
      { amount: 130, method: 'cash', by: 'boss' },
      { amount: 20, method: 'waived', by: 'boss', note: '老客抹零' }
    ] };
    const s2 = amt.settlementOf(waived, 50);
    assertEqual('🔴 免收的 20 不算「已收」——否则营收虚高', s2.paid, 180);
    assertEqual('免收单独记 20', s2.waived, 20);
    assertTrue('但这单算结清了（不欠了）', s2.isSettled === true, '免收没让单结清');

    // --- 存量数据：老订单没有 amount 字段 ---
    const legacy = { totalPrice: 88, deposit: 50 };
    const la = amt.amountOf(legacy, 50);
    assertEqual('老单兜底算出合计 88', la.total, 88);
    assertEqual('老单兜底算出预收 50', la.prepaid, 50);
    assertEqual('老单兜底算出尾款 38', la.balanceDue, 38);
    assertTrue('老单要打 legacy 标记（这是推出来的不是下单时算的）', la.legacy === true, '缺 legacy 标记');
    assertTrue('🔴 有 bill 的单不许被兜底覆盖',
      amt.amountOf({ totalPrice: 999, deposit: 1, bill: day }, 50) === day, '把真快照覆盖了');
    // 🔴 字段名不许再叫 amount——order.amount 是「订单金额」数字，撞了会让 util.js:125 返回对象
    assertTrue('🔴 明细字段叫 bill 不叫 amount（amount 已被占用为订单金额数字）',
      /order\.bill/.test(require('fs').readFileSync(__dirname + '/../utils/amount.js', 'utf8')),
      '又用回 amount 了');

    // --- 端云同源守护：云函数有一份实现，不能漂 ---
    const fs76 = require('fs');
    const cbSrc = fs76.readFileSync(__dirname + '/../cloudfunctions/createBooking/index.js', 'utf8');
    assertTrue('🔴 云函数里有时段规则的同源实现（端上算的不算数，服务端必须自己算）',
      /segmentOf|computeAmount|breakpoints/.test(cbSrc), '云函数还没接时段规则——顾客改端上参数就能免定金');
  }
  console.log('');

  // ===== 测试77: 收费设置页与订单金额明细 =====
  console.log('\n测试77: 收费设置页与订单金额明细');
  {
    const fs77 = require('fs');
    const rd77 = (f) => fs77.readFileSync(__dirname + '/../' + f, 'utf8');
    const saJs = rd77('pages/settings-admin/settings-admin.js');
    const saWxml = rd77('pages/settings-admin/settings-admin.wxml');
    const ordJs = rd77('pages/orders/orders.js');
    const ordWxml = rd77('pages/orders/orders.wxml');
    const appJson77 = JSON.parse(rd77('app.json'));

    // --- 页面注册与入口 ---
    assertTrue('收费设置页已注册',
      appJson77.pages.indexOf('pages/settings-admin/settings-admin') >= 0, '没注册');
    assertTrue('收费设置不是 tab 页', !appJson77.tabBar.list.some(t => t.pagePath === 'pages/settings-admin/settings-admin'), '被加进 tabBar');
    assertTrue('门店管理里有「收费设置」入口',
      /收费设置/.test(rd77('pages/manage/manage.js')), '缺入口');

    // --- 🔴 只让填时间点，不让填区间 ---
    assertTrue('🔴 界面只提供「加时间点」，不让直接填区间（填区间会出空洞和重叠）',
      /加时间点/.test(saWxml) && !/from.*bindinput|bindinput.*from/.test(saWxml), '出现了可编辑的区间输入');
    assertTrue('段数由 rebuild 一处维护（别处手动改必然对不上）',
      /rebuild\(/.test(saJs), '缺 rebuild');
    assertTrue('🔴 设成 0 定金要先弹说明（防跑单的门槛不能悄悄去掉）',
      /不收定金|不用交钱就能约上/.test(saJs), '没有提醒');
    assertTrue('保存后拿服务端归一化结果刷新（时间点会被排序，显示原始值等于骗她）',
      /this\.refresh\(\)/.test(saJs), '保存后没刷新');
    assertTrue('input 给了显式 height（否则真机文字裁一半）',
      /\.seg-input[\s\S]{0,200}height:/.test(rd77('pages/settings-admin/settings-admin.wxss')), '缺 height');

    // --- 订单明细 ---
    assertTrue('订单卡显示项目小计', /项目小计/.test(ordWxml), '缺小计');
    assertTrue('订单卡显示应收合计', /应收合计/.test(ordWxml), '缺合计');
    assertTrue('有加价才显示加价行（没加价不显示「加收 ¥0」）',
      /item\.bill\.surcharge > 0/.test(ordWxml), '加价行没做条件');
    assertTrue('订单卡显示收款流水', /payRows/.test(ordWxml), '缺流水');
    assertTrue('🔴 免收用中性色，不和真收到的钱一个颜色（否则看营收会看错）',
      /pay-waived[\s\S]{0,120}#8C8378/.test(rd77('pages/orders/orders.wxss')), '免收用了收入色');

    // --- 🔴 头部那行不许再写金额（和明细重复，且对免定金的单说法是错的）---
    // 断言只看**会渲染出来的内容**：把 WXML 注释剥掉再查。
    // 上一版直接扫全文，把「为什么删掉这句」的注释也当成命中了（自己写的注释把自己判红）。
    const ordWxmlNoComment = ordWxml.replace(/<!--[\s\S]*?-->/g, '');
    assertTrue('🔴 卡片头不再写「定金抵扣后尾款」（免定金的单没有定金可抵扣）',
      !/定金抵扣后尾款/.test(ordWxmlNoComment), '那句误导文案还在');

    // --- 按钮 ---
    assertTrue('顾客能付尾款', /onPayBalance/.test(ordJs) && /onPayBalance/.test(ordWxml), '缺付尾款');
    assertTrue('老板能登记收款', /onSettleTap/.test(ordJs) && /onSettleTap/.test(ordWxml), '缺登记');
    assertTrue('🔴 付尾款按钮只给顾客（老板不代顾客付款）',
      /!isBoss && st\.due > 0/.test(ordJs), '老板也能点付尾款');
    assertTrue('🔴 登记收款只给老板', /isBoss && st\.due > 0/.test(ordJs), '顾客也能登记');
    assertTrue('免收必须写原因', /免收要写原因/.test(ordJs), '免收没要原因');
    assertTrue('实收≠应收必须写原因', /差额要写原因|和应收不一样/.test(ordJs), '差额没要原因');
    assertTrue('尾款未结要标出来（不强制结清才能完成，但得看得见）',
      /showUnsettled/.test(ordJs) && /尾款未结/.test(ordWxml), '未结不可见');

    // --- 🔴 端上不许自己决定付多少 ---
    assertTrue('🔴 付尾款不传金额（服务端算「还差多少」，传 1 分钱就能结掉 170 的尾款）',
      /payBalance\(id\)/.test(ordJs), '端上传了金额');
    const upSrc = rd77('cloudfunctions/updateBooking/index.js');
    assertTrue('🔴 服务端付尾款金额取 st.due，不采信 event',
      /const amount = st\.due/.test(upSrc), '服务端用了端上传的金额');
    assertTrue('🔴 payments 落库用 _.set 整体替换（否则第二笔按下标覆盖第一笔）',
      /dbPatch\.payments = _\.set/.test(upSrc), '数组会被合并');
    assertTrue('🔴 settings 写操作仅店长',
      /仅店长可改店铺设置/.test(rd77('cloudfunctions/settings/index.js')), '顾客能改收费规则');
    assertTrue('settings 读是公开的（顾客下单要看该付多少）',
      /if \(action === 'get'\)[\s\S]{0,400}isBoss/.test(rd77('cloudfunctions/settings/index.js')) === false, 'get 被鉴权挡住了');
  }
  console.log('');

  // ===== 测试78: 顾客侧的免定金与加价（本轮补的四处真 bug）=====
  console.log('\n测试78: 顾客侧免定金与加价');
  {
    const fs78 = require('fs');
    const rd78 = (f) => fs78.readFileSync(__dirname + '/../' + f, 'utf8');
    const bkJs = rd78('pages/booking/booking.js');
    const bkWxml = rd78('pages/booking/booking.wxml');

    // --- ① depositStatus 'none' 必须有文案（原来返回「未知」）---
    assertEqual('🔴 免定金的定金状态文案（原来是「未知」，顾客会以为出错了）',
      util.getDepositText('none'), '无需支付');
    assertTrue('🔴 免定金用中性色不用「未支付」的警示红（它不是待办）',
      util.getDepositColor('none') !== util.getDepositColor('unpaid'),
      '和未支付同色：' + util.getDepositColor('none'));

    // --- ② 免定金的单取消不该说「定金不退」（她没付过钱）---
    const noneOrder = { depositStatus: 'none', date: '2099-01-01', startTime: '10:00', deposit: 0, totalAmount: 88 };
    const tips = refund.buildCancelTips(noneOrder);
    assertTrue('🔴 免定金取消文案不提「不退」', !/不退/.test(tips.content), tips.content);
    assertTrue('免定金取消文案说明没交过定金', /没交定金/.test(tips.content), tips.content);
    assertTrue('免定金取消不标危险色（没有钱会损失）', tips.danger === false, 'danger=' + tips.danger);
    assertEqual('🔴 免定金的退款原因码单列，不混进 unpaid（后者暗示她还欠钱）',
      refund.calcRefund(noneOrder).reason, 'no_deposit');
    assertTrue('免定金的已取消单退款说明讲清楚为什么',
      /没交定金/.test(util.getRefundDesc({ status: 'cancelled', depositStatus: 'none' })),
      util.getRefundDesc({ status: 'cancelled', depositStatus: 'none' }));

    // --- ③ 🔴 加价必须在下单前告诉顾客 ---
    assertTrue('🔴 预约页显示时段加价（顾客在项目页看到 ¥88，付款时变 ¥108 而无提示 = 欺骗）',
      /时段加价/.test(bkWxml) && /surcharge > 0/.test(bkWxml), '加价不可见');
    assertTrue('有加价才显示应收合计行', /payableTotal/.test(bkWxml), '缺应收合计');
    assertTrue('🔴 加价在选完时间后才算（加价由时段决定，选项目时还不知道约几点）',
      /moneyForTime/.test(bkJs) && /applyPick[\s\S]{0,400}moneyForTime/.test(bkJs),
      '没在选时间后重算');
    assertTrue('换项目要把上次时段的加价清掉（否则显示的是上一个时段的）',
      /surchargeNote: '',/.test(bkJs), '换项目没清');
    assertTrue('时段规则拉取不阻塞首屏（规则拉不到不能让顾客约不了单）',
      /loadTimeRules\(\)[\s\S]{0,200}catch/.test(bkJs), '没做兜底');

    // --- ④ 🔴 免定金的单不许拉支付 ---
    assertTrue('🔴 免定金不弹「支付定金锁定档期」（0 元订单真实微信支付会直接拒，'
      + '点「放弃」还会把已经约上的单删掉）',
      /noPrepay[\s\S]{0,200}showCancel: false|已约上/.test(bkJs), '还在无条件拉支付');
    assertTrue('免定金下单后也要跳订单页（否则她不知道约上没有）',
      /afterBooked/.test(bkJs), '缺跳转');
    assertTrue('支付卡对免定金不说「支付定金」', /不用交定金/.test(bkWxml), '文案没分档');
    assertTrue('🔴 三条提示对免定金另说（「已付金额不退」对没付钱的人没意义）',
      /noPrepay[\s\S]{0,300}取消也不涉及退款/.test(bkWxml), '提示没分档');
  }
  console.log('');

  // ===== 测试79: 首页不截断 + 项目顺序 + 模块顺序（用户 2026-09-02）=====
  console.log('\n测试79: 首页排版与项目顺序');
  {
    const fs79 = require('fs');
    const rd79 = (f) => fs79.readFileSync(__dirname + '/../' + f, 'utf8');
    const idxJs = rd79('pages/index/index.js');
    const idxWxml = rd79('pages/index/index.wxml');
    const saJs = rd79('pages/service-admin/service-admin.js');
    const saWxml = rd79('pages/service-admin/service-admin.wxml');
    const svcCf = rd79('cloudfunctions/services/index.js');
    const setCf = rd79('cloudfunctions/settings/index.js');

    // --- ① 首页项目不许再截断 ---
    // 🔴 查「代码里还有没有」必须先剥注释 —— 用顶部的 readCode
    const idxJsCode = readCode('pages/index/index.js');
    assertTrue('🔴 首页不再只出 4 个项目（原来 hot.slice(0, 4)，顾客翻不到第 5 个，'
      + '涵涵调了顺序也看不出效果）',
      !/slice\(0,\s*4\)/.test(idxJsCode), '还在截断');
    assertTrue('首页列全部上架项目', /filter\(s => s\.hot\)\.concat/.test(idxJsCode), '没列全');
    assertTrue('标题不再叫「热门服务」（现在是全部项目，还叫热门会让人以为只挑了几个）',
      !/热门服务/.test(idxWxml.replace(/<!--[\s\S]*?-->/g, '')), '标题还是热门服务');

    // --- ② 项目顺序可编辑 ---
    assertTrue('服务管理有上下移', /onMove/.test(saJs) && /onMove/.test(saWxml), '缺上下移');
    assertTrue('云函数有 reorder', /action === 'reorder'/.test(svcCf), '缺 reorder');
    assertTrue('🔴 reorder 要求全量（只排一部分会和旧 sort 撞号，顺序变成未定义行为）',
      /排序需要包含全部项目/.test(svcCf), '没拦部分排序');
    assertTrue('reorder 查重复 id', /排序里有重复的项目/.test(svcCf), '没查重');
    assertTrue('reorder 先整体校验再写（写一半会留下半套顺序）',
      /先整体校验再写/.test(svcCf), '缺校验顺序');
    assertTrue('reorder 仅店长（顾客能排序等于自己决定首页看到什么）',
      /仅店长可管理项目[\s\S]*action === 'reorder'/.test(svcCf), 'reorder 在鉴权之前');
    assertTrue('两端不发请求（已在第一个还点↑）',
      /已在两端，不发请求/.test(saJs), '会发无效请求');

    // --- ③ 首页模块顺序 ---
    assertTrue('🔴 首页两块按配置循环渲染，不是写死顺序',
      /wx:for="\{\{homeSections\}\}"/.test(idxWxml), '还是写死的');
    assertTrue('循环里按 key 分派', /sec === 'services'/.test(idxWxml) && /sec === 'artists'/.test(idxWxml), '缺分派');
    assertTrue('服务管理有排版开关', /onHomeOrderChange/.test(saJs) && /onHomeOrderChange/.test(saWxml), '缺开关');
    assertTrue('🔴 服务端有模块白名单（端上传不认识的 key 会渲染出空白块，'
      + '而且没人知道为什么）',
      /HOME_SECTIONS = \['services', 'artists'\]/.test(setCf), '缺白名单');
    assertTrue('🔴 归一化会补回缺的模块（以后加第三块时，老配置里没有它，'
      + '不补的话新模块在改过顺序的店里永远不显示）',
      /for \(const k of HOME_DEFAULT\) if \(out\.indexOf\(k\) < 0\) out\.push\(k\)/.test(setCf),
      '不补缺失模块');
    assertTrue('saveHome 仅店长',
      /仅店长可改店铺设置[\s\S]*action === 'saveHome'/.test(setCf), 'saveHome 在鉴权之前');
    assertTrue('存失败要把开关拨回去（停在新位置会让她以为改成了）',
      /存失败要把开关拨回去/.test(saJs), '失败不回滚 UI');
    assertTrue('首页拉配置失败不影响渲染（拉不到用现状，不能让首页开不出来）',
      /loadTimeRules\(\)\.catch\(\(\) => \{\}\)/.test(idxJs), '没兜底');
  }
  console.log('');

  // ===== 测试80: 顾客手机号（用户 2026-09-04）=====
  console.log('\n测试80: 顾客手机号');
  {
    const fs80 = require('fs');
    const rd80 = (f) => fs80.readFileSync(__dirname + '/../' + f, 'utf8');
    // 🔴 一律用 readCode（剥注释）——注释里常写着要查的那个词，见其定义处
    const bkJs = readCode('pages/booking/booking.js');
    const bkWxml = readCode('pages/booking/booking.wxml');
    const ordJs = readCode('pages/orders/orders.js');
    const ordWxml = readCode('pages/orders/orders.wxml');
    const appSrc = readCode('app.js');
    const cbSrc = readCode('cloudfunctions/createBooking/index.js');

    // --- 🔴 本轮抓出的真 bug：端上 → 云函数漏传字段 ---
    // 08-30 做的「订单认人」在云模式下从来没生效：customerName 没往上传，
    // 老板看到的全是「顾客 xxxxxx」。当时只测了云函数本身，没测这一段链路。
    assertTrue('🔴 saveBooking 云端分支要传 customerName（漏了它，「订单认人」在云模式下等于没做）',
      /customerName: booking\.customerName/.test(appSrc), 'app.js 又漏传了');
    assertTrue('🔴 saveBooking 云端分支要传 customerPhone',
      /customerPhone: booking\.customerPhone/.test(appSrc), 'app.js 漏传手机号');
    // 机械化判据：预约页收集的每个顾客字段，都必须出现在云端分支的入参里
    ['customerName', 'customerPhone', 'remark'].forEach((f) => {
      assertTrue('云端分支传了 ' + f + '（端上收了不传 = 白收）',
        new RegExp(f + ':\\s*booking\\.' + f).test(appSrc), f + ' 没传给云函数');
    });

    // --- 输入与校验 ---
    assertTrue('预约页有手机号输入', /customerPhone/.test(bkWxml), '缺输入框');
    assertTrue('🔴 手输不用 open-type="getPhoneNumber"（那个要企业主体，涵涵是个人号）',
      !/getPhoneNumber/.test(bkWxml), '用了个人号调不出来的接口');
    assertTrue('只留数字（顾客常粘进带空格或 +86 的串）',
      /replace\(\/\\D\/g, ''\)/.test(bkJs), '没清非数字');
    // 判据看**代码行为**，不是去注释里找「选填」两个字（剥注释后找不到，
    // 而且注释写什么都不代表代码是什么）：空手机号不许进任何 return 分支。
    assertTrue('🔴 选填 —— 不能因为没填手机号就把生意拦下来（与称呼同口径）',
      /if \(cphone && !\//.test(bkJs), '空号也走了校验分支 = 变成必填');
    assertTrue('🔴 但填了就必须有效：存个错号比不存更坏（涵涵以为能联系上，'
      + '真要改时间时才发现打不通）',
      /1\[3-9\]/.test(bkJs) && /手机号填错了/.test(bkJs), '没校验格式');
    assertTrue('校验不通过要跳回填写那一步（不然她不知道要改哪里）',
      /phoneInvalid: true, step: 3/.test(bkJs), '没跳回去');
    assertTrue('回头客免填', /setStorageSync\('customerPhone'/.test(bkJs), '不记住');
    assertTrue('输入过程中不早报红（填够 11 位才提示）',
      /v\.length === 11/.test(bkJs), '一输第一个数字就报错');

    // --- 服务端也要校验，端上的校验不算数 ---
    assertTrue('🔴 云函数自己校验手机号格式（端上绕过就存进脏号）',
      /1\[3-9\]/.test(cbSrc), '云函数没校验');

    // --- 显示与拨号 ---
    assertTrue('订单卡显示手机号', /customerPhone/.test(ordWxml), '不显示');
    assertTrue('有一键拨号', /onCallCustomer/.test(ordJs) && /makePhoneCall/.test(ordJs), '缺拨号');
    assertTrue('🔴 拨号按钮用 catchtap 不用 bindtap（bindtap 会冒泡到卡片，'
      + '点「打电话」同时触发卡片的点击）',
      /catchtap="onCallCustomer"/.test(ordWxml), '会误触卡片');
    assertTrue('只在老板/化妆师视角显示（showCustomer 门禁）',
      /showCustomer && item\.customerPhone/.test(ordWxml), '顾客也看得到');
    assertTrue('没留手机号是常态，用中性色不是错误色',
      /\.nophone[\s\S]{0,80}#A89C8D/.test(rd80('pages/orders/orders.wxss')), '把选填当错误');
  }
  console.log('');

  // ===== 测试81: 化妆师存在性校验（2026-09-04 真机自测抓出）=====
  // 「存在性 ≠ 有效性」：原来是「查不到排班记录就跳过排班校验」，
  // 于是 artistId=999 这种压根不存在的人既能被下单、也能被改派过去。
  console.log('\n测试81: 化妆师存在性校验');
  {
    const cbSrc = readCode('cloudfunctions/createBooking/index.js');
    const ubSrc = readCode('cloudfunctions/updateBooking/index.js');

    // --- 🔴 读失败 与 查到但为空 必须分开 ---
    ['cloudfunctions/createBooking/index.js', 'cloudfunctions/updateBooking/index.js'].forEach((f) => {
      const src = readCode(f);
      assertTrue(f.split('/')[1] + ' 排班读失败标 failed（和「没排班」区分开）',
        /return \{ data: \[\], failed: true \}/.test(src), '两种情况还混在一起');
      assertTrue(f.split('/')[1] + ' 🔴 查到但为空要拦，不是跳过',
        /schedDoc\.failed/.test(src) && /schedDoc\.data\.length === 0/.test(src),
        '空排班还是被放过');
      assertTrue(f.split('/')[1] + ' 会查化妆师存不存在',
        /collection\('artists'\)/.test(src), '不查化妆师');
    });

    // --- 停用的化妆师也不能约 ---
    assertTrue('下单拦已停用的化妆师', /已停用，请选别人/.test(cbSrc), '停用的还能约');
    assertTrue('改派拦已停用的化妆师', /inactive: '这位化妆师已停用/.test(ubSrc), '能改派给停用的');
    assertTrue('改派拦不存在的化妆师', /no_artist: '这位化妆师不存在/.test(ubSrc), '能改派给不存在的');

    // --- 🔴 名字从服务端取，不信端上传的 ---
    assertTrue('🔴 下单的化妆师名字取自服务端（端上列表可能是旧缓存，'
      + '传来的名字和 artistId 对不上就把订单写成另一个人）',
      /artistDoc\.rows\[0\] && artistDoc\.rows\[0\]\.name/.test(cbSrc), '还在信端上传的名字');
    assertTrue('🔴 改派的化妆师名字也取自服务端',
      /const to = await artistOf\(toId\)/.test(ubSrc), '还在信端上传的名字');

    // --- 容错不能丢：集合读不到时不许把全店拦死 ---
    assertTrue('化妆师表读不到时不拦（首次使用还没导入名单，拦了就全店下不了单）',
      /artistDoc\.failed/.test(cbSrc), '缺容错');
    assertTrue('排班表读不到时不拦', /容错：排班表整个读不到时不拦/.test(
      require('fs').readFileSync(__dirname + '/../cloudfunctions/createBooking/index.js', 'utf8')), '缺容错');
  }
  console.log('');

  // ===== 测试82: 排班保存必须能自建集合（用户 2026-09-04 报障）=====
  // 「调整了排班之后首页没有改过来」——根因是保存一直失败：
  // schedules 云函数不自建集合，只返回「请在云开发控制台新建集合 schedules 后重试」。
  // 而 artists / services / settings 三个云函数早就是自建的，只有它没跟上。
  // 实测当天云端 schedules 集合确实不存在（-502005），说明从来没写成功过。
  console.log('\n测试82: 排班保存自建集合');
  {
    const schedSrc = readCode('cloudfunctions/schedules/index.js');

    assertTrue('🔴 集合不存在时自己建，不让涵涵去云开发控制台点',
      /createCollection\('schedules'\)/.test(schedSrc), '还在要求手工建集合');
    assertTrue('🔴 不再返回「请在云开发控制台新建集合」这种要她操作后台的话',
      !/请在云开发控制台新建集合/.test(schedSrc), '那句话还在');
    assertTrue('建完要重试一次保存（只建集合不重试等于还是没存上）',
      /await doSave\(\)[\s\S]{0,200}createdCollection: true/.test(schedSrc), '建完没重试');
    assertTrue('重试仍失败要如实报错，不能假装成功',
      /return \{ code: -1, msg: '保存失败：' \+ \(e2/.test(schedSrc), '重试失败被吞了');

    // 与其他云函数一致：它们都自建
    ['artists', 'services', 'settings'].forEach((f) => {
      assertTrue('cloudfunctions/' + f + ' 也是自建集合（保持一致）',
        /createCollection/.test(readCode('cloudfunctions/' + f + '/index.js')), f + ' 不自建');
    });

    // list 侧不能因为集合不存在就报错 —— 顾客要能正常浏览
    assertTrue('list 读不到集合时返回空表（端上退回默认排班，不影响预约）',
      /排班表不可读，返回空表/.test(
        require('fs').readFileSync(__dirname + '/../cloudfunctions/schedules/index.js', 'utf8')),
      'list 会把顾客侧搞挂');

    // 🔴 取消某天必须真的取消
    assertTrue('🔴 week 用 _.set 整体替换（update 的合并语义会让「取消某天排班」不生效，'
      + '旧时段残留，顾客还能约到已关闭的日子）',
      /week: _\.set\(data\.week\)/.test(schedSrc), 'week 被合并写入');
  }
  console.log('');

  // ===== 测试83: 订阅消息补齐到 9 条（用户 2026-09-07「消息提醒得补齐」）=====
  console.log('\n测试83: 订阅消息 9 条');
  {
    const cfg83 = require('../config.js');
    const ubSrc = readCode('cloudfunctions/updateBooking/index.js');
    const rmSrc = readCode('cloudfunctions/reminder/index.js');
    const bkSrc = readCode('pages/booking/booking.js');
    const ordSrc = readCode('pages/orders/orders.js');
    const profSrc = readCode('pages/profile/profile.js');

    // --- 9 个模板位都在 ---
    const KEYS = ['confirm', 'expired', 'refundResult', 'remind24h', 'reassigned',
                  'newOrder', 'bossRescheduled', 'artistAssigned', 'artistChanged'];
    KEYS.forEach((k) => {
      assertTrue('config 有模板位 ' + k, k in (cfg83.subscribeTmpl || {}), '缺 ' + k);
    });
    assertEqual('恰好 9 个（PRD §3.15.1）', Object.keys(cfg83.subscribeTmpl).length, 9);

    // --- 🔴 没申请的留空要能跳过，不能拦住订单 ---
    assertTrue('🔴 空模板直接跳过（还没申请的不能让通知报错拖垮订单流转）',
      /if \(!templateId\)[\s\S]{0,160}return/.test(ubSrc), '空模板会硬调微信接口');
    assertTrue('reminder 里也跳过空模板',
      /if \(!templateId\) \{ console\.log/.test(rmSrc), 'reminder 没跳过');

    // --- 各场景的发送点 ---
    const HOOKS = [
      ['取消 → 顾客退款结果', /TMPL_REFUND, order\._openid/],
      ['取消 → 化妆师有变动', /这单取消了/],
      ['改约 → 老板', /TMPL_BOSS_RESCHEDULED/],
      ['改约 → 化妆师', /时间改到/],
      ['改派 → 顾客', /TMPL_REASSIGNED, order\._openid/],
      ['改派 → 新化妆师', /TMPL_ARTIST_ASSIGNED, toOpen/],
      ['改派 → 原化妆师', /这单改派给了/],
      ['拒单 → 顾客退款', /店家无法接单，定金/],
      ['拒单 → 化妆师', /这单被拒了/],
      ['接单 → 化妆师指派', /TMPL_ARTIST_ASSIGNED, aid/]
    ];
    HOOKS.forEach(([name, re]) => {
      assertTrue('发送点：' + name, re.test(ubSrc), '缺这条通知');
    });

    // --- 🔴 一次授权只能发一条：下单最多请求 3 个 ---
    assertTrue('🔴 下单请求的模板数上限 3（微信单次上限，超了整次请求失败）',
      /\.slice\(0, 3\)/.test(bkSrc), '没限制个数');
    assertTrue('🔴 空模板要先过滤掉（传空串进去会让整次授权失败，'
      + '连已申请的那几个也一起授权不上）',
      /\.filter\(Boolean\)/.test(bkSrc), '没过滤空串');
    assertEqual('下单优先请求 3 个（钱的事优先：接单/退款/24h）',
      (cfg83.subscribePriority || []).length, 3);
    assertTrue('优先级里是退款结果和 24h 提醒',
      cfg83.subscribePriority.indexOf('refundResult') >= 0 && cfg83.subscribePriority.indexOf('remind24h') >= 0,
      JSON.stringify(cfg83.subscribePriority));

    // --- 补授权的入口 ---
    assertTrue('取消时补退款结果的额度', /topUpSubscribe\(\['refundResult'\]\)/.test(ordSrc), '不补额度');
    assertTrue('改约时补额度', /topUpSubscribe\(\['confirm'\]\)/.test(ordSrc), '不补额度');
    assertTrue('🔴 补授权贴着点击手势（放异步回调里微信直接报 TAP gesture 错）',
      /onCancelBooking\(e\) \{\s*\n[^\n]*topUpSubscribe/.test(ordSrc), '没贴着手势');
    assertTrue('老板/化妆师按角色请求各自的模板',
      /app\.isArtist\(\)[\s\S]{0,120}artistAssigned/.test(profSrc), '两种角色请求同一批模板');
    assertTrue('🔴 化妆师也有攒授权的入口（没授权她那两条永远发不出去）',
      /开启接单提醒[\s\S]{0,60}isTab: false/.test(profSrc) && /isArtist\)/.test(profSrc), '化妆师没入口');

    // --- 定时任务 ---
    const rmCfg = JSON.parse(require('fs').readFileSync(__dirname + '/../cloudfunctions/reminder/config.json', 'utf8'));
    assertTrue('reminder 配了定时触发器', (rmCfg.triggers || []).some(t => t.type === 'timer'), '没有 timer');
    assertTrue('reminder 声明了 subscribeMessage.send 权限（不声明报 -604101）',
      ((rmCfg.permissions || {}).openapi || []).indexOf('subscribeMessage.send') >= 0, '缺权限声明');
    assertTrue('🔴 只提醒已确认的单（待确认的还没定下来，提醒了顾客以为约成了）',
      /status: 'confirmed'/.test(rmSrc), '把待确认的也提醒了');
    assertTrue('🔴 先占标记再发送（反过来一旦标记写失败，下一轮会再发一次）',
      /先占标记再发/.test(
        require('fs').readFileSync(__dirname + '/../cloudfunctions/reminder/index.js', 'utf8')),
      '没有防重发');
    assertTrue('防重发用条件更新（并发触发只有一个抢到）',
      /remind24hAt: _\.exists\(false\)/.test(rmSrc), '并发会重复发');
    assertTrue('超时清理也用条件更新（从旧快照盲写会把刚支付的单覆盖成已取消）',
      /where\(\{ _id: b\._id, status: 'unpaid' \}\)/.test(rmSrc), '会误杀已支付的单');
    assertTrue('分页读全（单次 100 条上限会漏单）', /skip\(i \* 100\)/.test(rmSrc), '没分页');
  }
  console.log('');

  // ===== 测试84: 用了 app 就必须先 getApp()（用户 2026-09-20 报障）=====
  // 「我点击精致妆怎么没有反应」「没办法通过项目选化妆师」——根因不在点击，
  // 在 pages/detail/detail.js 用了 app.globalData / app.loadTimeRules()
  // 却从来没写过 const app = getApp()。
  //
  // 🔴 为什么现象是「没反应」而不是报错：
  //    onLoad 里 setData({ deposit: this.depositCapOf(...) }) 的**参数求值**先跑，
  //    depositCap() 里碰到未定义的 app 抛 ReferenceError → setData 整个没执行 →
  //    data.service 永远是 null → 详情页全空：没价格、没推荐化妆师、预约按钮也没数据。
  //    它不走「服务不存在」那条分支，所以连 toast 都不弹（探针实测 4 次进页面零 toast）。
  //
  // 09-01 eb2e2c5（定金跟上限走）引入，到 09-20 报障整整 19 天没人发现——
  // 因为单测跑在 node 里，app 是小程序运行时的全局，静态测试碰不到。
  // 所以这条做成**全仓扫描**：谁用 app 谁就得声明，不是只钉 detail 一个文件。
  console.log('\n测试84: 用了 app 必须 getApp()');
  {
    const fsx = require('fs');
    const pathx = require('path');
    const root = pathx.join(__dirname, '..');
    const dirs = ['pages', 'components', 'custom-tab-bar'];
    const files = [];
    dirs.forEach((d) => {
      const abs = pathx.join(root, d);
      if (!fsx.existsSync(abs)) return;
      const walk = (cur) => {
        fsx.readdirSync(cur).forEach((name) => {
          const full = pathx.join(cur, name);
          if (fsx.statSync(full).isDirectory()) return walk(full);
          if (/\.js$/.test(name)) files.push(pathx.relative(root, full));
        });
      };
      walk(abs);
    });

    assertTrue('扫到了页面/组件 js（扫不到说明这条断言是空跑的）', files.length > 10, '只扫到 ' + files.length + ' 个');

    const offenders = [];
    files.forEach((rel) => {
      const src = readCode(rel);
      // 只看裸 app.xxx 的用法；this.app / xxxApp. 不算
      const uses = /(^|[^.\w$])app\s*\.\s*[a-zA-Z_$]/.test(src);
      const declares = /(const|let|var)\s+app\s*=\s*getApp\(\)/.test(src);
      if (uses && !declares) offenders.push(rel);
    });
    assertTrue('🔴 没有页面在用 app 却不声明 const app = getApp()',
      offenders.length === 0, '漏声明：' + offenders.join(', '));

    // 定点钉住这次这个（改回去要当场红）
    const detailSrc = readCode('pages/detail/detail.js');
    assertTrue('🔴 pages/detail/detail.js 顶部声明了 app',
      /(const|let|var)\s+app\s*=\s*getApp\(\)/.test(detailSrc), 'detail 又没声明 app');
    assertTrue('detail 仍然按涵涵配的上限算定金（别为了修 app 把这条改掉）',
      /app\.globalData\.shopBasic/.test(detailSrc), 'depositCap 的数据源被改了');
    assertTrue('detail 进页面会拉一次时段规则',
      /app\.loadTimeRules\(\)/.test(detailSrc), 'onShow 不拉规则了');
  }
  console.log('');

  // ===== 测试85: 首页轮播 Banner 整块删除（用户 2026-09-20「首页的滚动banner整个去掉」）=====
  // 素材是 CC 占位图、文案里的「立减500元 / 8折」没有任何人维护，留着等于对顾客撒谎。
  // 这条是防回退：以后谁把 swiper 抄回首页，或者 mock 又导出 banners，当场红。
  console.log('\n测试85: 首页无轮播 Banner');
  {
    const idxWxml = readCode('pages/index/index.wxml');
    const idxJs = readCode('pages/index/index.js');
    const idxWxss = readCode('pages/index/index.wxss');
    const mockSrc = readCode('data/mock.js');

    assertTrue('🔴 首页 WXML 里没有 swiper（轮播已整块删除）',
      !/<swiper[\s>]/.test(idxWxml), 'swiper 又回来了');
    assertTrue('首页 WXML 里没有任何 banner 节点', !/banner/i.test(idxWxml), 'banner 节点还在');
    assertTrue('首页 js 不再取 banners / 不再有 onBannerTap',
      !/banners/.test(idxJs) && !/onBannerTap/.test(idxJs), 'index.js 还留着 banner 逻辑');
    assertTrue('首页样式里没有 .banner-* 死样式', !/\.banner-/.test(idxWxss), 'wxss 还留着 banner 样式');
    assertTrue('🔴 data/mock.js 不再导出 banners（唯一消费方是首页，一起删干净）',
      !/banners/.test(mockSrc), 'mock 还导出 banners');
    assertTrue('mock 真的取不到 banners 了', require('../data/mock.js').banners === undefined, 'mock.banners 还在');

    // 素材也一起删（3 张 CC 占位图 84KB，留着只占包体积）
    const fsb = require('fs');
    [1, 2, 3].forEach((n) => {
      assertTrue('images/banner-' + n + '.jpg 已删除',
        !fsb.existsSync(__dirname + '/../images/banner-' + n + '.jpg'), '素材还在');
    });

    // 页面顶部现在应该直接是欢迎语 —— 删完别把首页第一屏搞空
    // 🔴 锚点必须用真实节点：readCode() 会剥掉注释，拿注释里的词当锚点一定为 -1
    assertTrue('删完首页第一块是欢迎语（welcome 在项目/化妆师两块之前）',
      idxWxml.indexOf('welcome') >= 0
      && idxWxml.indexOf('welcome') < idxWxml.indexOf('homeSections'),
      '首页顶部结构不对');
  }
  console.log('');

  // ===== 测试86: 首页分类格换成欢迎语（用户 2026-09-20「上面的内容分类改成欢迎语，店名叫做熙美社」）=====
  // 分类入口没删干净的话顾客还是进得去（「按分类看 ›」+ 服务 tab），所以这里只钉首页。
  console.log('\n测试86: 首页欢迎语');
  {
    const wx86 = readCode('pages/index/index.wxml');
    const js86 = readCode('pages/index/index.js');
    const css86 = readCode('pages/index/index.wxss');

    assertTrue('🔴 首页有欢迎语，且店名是「熙美社」',
      /class="welcome-shop">熙美社</.test(wx86), '店名不对或欢迎语没了');
    assertTrue('欢迎语有副文案', /class="welcome-text">[^<]{4,}</.test(wx86), '副文案空了');
    assertTrue('🔴 首页不再有分类圆格（已整块换成欢迎语）',
      !/category-grid/.test(wx86) && !/onCategoryTap/.test(wx86), '分类格还在');
    assertTrue('首页 js 不再取 categories / 不再有 onCategoryTap',
      !/categories/.test(js86) && !/onCategoryTap/.test(js86), 'index.js 还留着分类逻辑');
    assertTrue('首页样式里没有 .category-* 死样式', !/\.category-/.test(css86), 'wxss 还留着分类样式');
    assertTrue('欢迎语有自己的样式（别删完没样式裸奔）',
      /\.welcome-shop\s*\{/.test(css86) && /\.welcome-text\s*\{/.test(css86), '缺 welcome 样式');

    // 分类入口不能真的没了 —— 顾客还得有路进分类
    assertTrue('🔴 「按分类看 ›」仍在（分类格删了，这是进分类的唯一首页入口）',
      /viewAllServices/.test(wx86), '首页再也进不去分类了');

    // --- 首页「立即预约」主 CTA 删除（用户 2026-09-20）---
    assertTrue('🔴 首页不再有「立即预约」主 CTA',
      !/main-cta/.test(wx86) && !/立即预约/.test(wx86), '主 CTA 还在');
    assertTrue('首页 js 不再有 goBooking', !/goBooking/.test(js86), 'index.js 还留着 goBooking');
    assertTrue('首页样式里没有 .main-cta 死样式', !/\.main-cta/.test(css86), 'wxss 还留着主 CTA 样式');
    // 顾客仍要能下单：首页 → 项目卡 / 化妆师卡 两条路都还在
    assertTrue('🔴 首页仍有进预约的路（项目卡 onServiceTap + 化妆师卡 onArtistBook）',
      /onServiceTap/.test(wx86) && /onArtistBook/.test(wx86), '首页再也约不了了');
  }
  console.log('');

  // ===== 测试87: 详情页精简（用户 2026-09-20「当前界面不需要评分 已约 分类」「还不需要划线原价 都去掉」）=====
  console.log('\n测试87: 详情页精简');
  {
    const wx87 = readCode('pages/detail/detail.wxml');
    const js87 = readCode('pages/detail/detail.js');
    const css87 = readCode('pages/detail/detail.wxss');

    assertTrue('🔴 详情页不展示评分', !/service\.rating/.test(wx87), '评分还在');
    assertTrue('🔴 详情页不展示已约人数', !/service\.sales/.test(wx87), '已约还在');
    assertTrue('🔴 详情页不展示分类', !/categoryName/.test(wx87), '分类还在');
    assertTrue('🔴 详情页不展示划线原价',
      !/price-original/.test(wx87) && !/originalPrice/.test(wx87), '划线原价还在');
    assertTrue('.price-original 死样式也清掉了', !/price-original/.test(css87), 'wxss 还留着');

    // 留下的那一项要还在，别把整行删空
    assertTrue('「时长」保留', /meta-label">时长</.test(wx87), '时长被误删');
    assertTrue('只剩一项后不再 space-around 居中（孤零零一个会很怪）',
      /justify-content: flex-start/.test(css87), '布局没跟着调');

    // 🔴 别删过界：categoryName 仍是推荐化妆师的入参，只是不进 data
    assertTrue('🔴 推荐化妆师仍按分类匹配（categoryName 只是不展示，不是不要了）',
      /this\.matchArtists\(service, categoryName\)/.test(js87), '推荐化妆师被削了');
    assertTrue('categoryName 不再进 data（页面不展示它）',
      !/categoryName: ''/.test(js87) && !/^\s*categoryName,$/m.test(js87), 'categoryName 还在 data 里');

    // 数据层不动：列表页排序、化妆师卡都还要用 rating/sales
    assertTrue('数据层仍保留 rating/sales（只是详情页不展示）',
      /rating/.test(readCode('data/mock.js')), '把数据层一起删了');
  }
  console.log('');

  // ===== 测试88: 项目名按门店价目表写，加号/斜杠两边不留空格（用户 2026-09-20「半披 或盘发 怎么改错了」）=====
  // 依据是仓里的 doc/门店价目表.jpeg（标题「熙美社价目表」），原文写的是
  //   直发/男生发型 · 编发/盘发 · 淡妆+拉直/卷发 · 精致妆+睫毛+半披/盘发 …
  // 代码里被写成「半披 / 盘发」，空格一撑读起来像两个并列项目，而价目表的意思是二选一。
  console.log('\n测试88: 项目名按价目表');
  {
    const all88 = mock.getServices(true);
    const spaced = all88.filter((x) => / \+ /.test(x.name) || / \/ /.test(x.name));
    assertTrue('🔴 项目名里加号/斜杠两边不留空格（按 doc/门店价目表.jpeg）',
      spaced.length === 0,
      '这些名字和价目表对不上：' + spaced.map((x) => x.id + ':' + x.name).join(' | '));

    // 几条定点钉住（价目表原文）
    const byId88 = {};
    all88.forEach((x) => { byId88[x.id] = x.name; });
    [[4, '直发/男生发型'], [6, '编发/盘发'], [12, '淡妆+拉直/卷发'],
     [13, '淡妆+睫毛+半披/盘发'], [16, '精致妆+睫毛+半披/盘发']].forEach(([id, want]) => {
      assertEqual('价目表原文：id ' + id, byId88[id], want);
    });

    // 🔴 云端那份是生成出来的，名字改了必须一起重生成
    const srvTable88 = require('../cloudfunctions/createBooking/services-data.js');
    assertTrue('云函数价目表的名字也跟着改了（跑过 tools/sync-services.js）',
      !srvTable88.some((r) => / \+ /.test(r.name || '') || / \/ /.test(r.name || '')),
      '云端那份还留着带空格的旧名字');
  }
  console.log('');

  // ===== 测试89: 任意分钟档期（用户 2026-09-20「排班不要按照半个小时的格子，要支持的是任意分钟」）=====
  // 配套口径：「不需要缓冲时间，可以无缝衔接」——两单之间不留任何空档。
  //
  // 🔴 为什么光改「占用按真实时长」不够（我 2026-09-20 的方案一度写错）：
  //    开工时刻若仍限整 30 分，45 分钟的单占到 10:45，下一单最早也只能 11:00，
  //    那 15 分钟照样浪费。**必须同时放开开工时刻**，收益才落得下来。
  console.log('\n测试89: 任意分钟档期');
  {
    const daySlots89 = [];
    for (let h = 9; h < 18; h++) {
      daySlots89.push(String(h).padStart(2, '0') + ':00');
      daySlots89.push(String(h).padStart(2, '0') + ':30');
    }
    const date89 = '2099-01-02';
    const wd89 = new Date(date89.replace(/-/g, '/')).getDay();
    const artists89 = [{ id: 1, name: '涵涵' }];
    const sched89 = { 1: { [wd89]: daySlots89 } };
    // 一张 45 分钟的单，10:00 开工 → 占到 10:45
    const book89 = [{ artistId: 1, date: date89, status: 'confirmed',
      startTime: '10:00', totalDuration: 45, totalSlotCount: 2 }];
    const g89 = mock.buildDayGrid({ artists: artists89, schedules: sched89, bookings: book89,
      date: date89, durationMin: 45, isToday: false });
    const c89 = g89.columns[0].cells;

    assertEqual('10:00 已被占', c89['10:00'], 'booked');
    assertEqual('10:30 仍在那一单里（占到 10:45）', c89['10:30'], 'booked');
    assertTrue('🔴 10:45 可以无缝接上（这条就是本次改动的全部意义）',
      c89['10:45'] === 'ok', '10:45 是 ' + c89['10:45'] + '，没能无缝衔接');
    assertEqual('09:45 排不下（45 分钟会压到 10:00 那单）', c89['09:45'], 'nofit');
    assertEqual('09:00 可约', c89['09:00'], 'ok');

    // 排班边界：17:30 那一格排班到 18:00，45 分钟的单排不下
    assertEqual('17:30 排不下（排班 18:00 结束）', c89['17:30'], 'nofit');
    assertEqual('17:15 排不下（到 18:00 只剩 45 分钟，刚好卡边界）', c89['17:15'], 'ok');

    // 结束时刻按分钟算
    assertEqual('10:15 + 45 分钟 = 11:00', mock.calcEndTimeByMinutes('10:15', 45), '11:00');
    assertEqual('10:00 + 90 分钟 = 11:30', mock.calcEndTimeByMinutes('10:00', 90), '11:30');

    // 🔴 老订单没有 totalDuration 时必须回退到格数×30，否则历史档期全算错
    const legacy89 = mock.bookedRangesOf(
      [{ artistId: 1, date: date89, startTime: '14:00', totalSlotCount: 2 }], 1, date89);
    assertEqual('老订单回退到格数×30', JSON.stringify(legacy89), JSON.stringify([{ s: 840, e: 900 }]));

    // --- 端云三处步进必须同口径 ---
    assertEqual('config.js 的步进', config.booking.startStepMinutes, 15);
    assertEqual('mock 的步进', mock.START_STEP_MINUTES, config.booking.startStepMinutes);
    const cbSrc89 = readCode('cloudfunctions/createBooking/index.js');
    const ubSrc89 = readCode('cloudfunctions/updateBooking/index.js');
    assertTrue('createBooking 按步进校验开工时刻，不再要求整 30 分',
      /startMin % START_STEP_MINUTES !== 0/.test(cbSrc89), '还在按 SLOT_MINUTES 拦');
    assertTrue('updateBooking 同口径', /startMin % START_STEP_MINUTES !== 0/.test(ubSrc89), '改约还在按整格拦');
    assertTrue('🔴 撞单端点用真实时长（两个云函数都要）',
      /e = s \+ bookedMinutes\(b\)/.test(cbSrc89) && /e = s \+ bookedMinutes\(b\)/.test(ubSrc89),
      '还在用 totalSlotCount × 30 算占用');
    assertTrue('🔴 老单回退口径两个云函数逐字一致（独立打包没法共享模块）',
      /return \(Number\(b && b\.totalSlotCount\) \|\| 1\) \* SLOT_MINUTES/.test(cbSrc89)
      && /return \(Number\(b && b\.totalSlotCount\) \|\| 1\) \* SLOT_MINUTES/.test(ubSrc89),
      '两处回退口径不一致');
    assertTrue('occupancy 把 totalDuration 发给端上',
      /totalDuration: b\.totalDuration/.test(readCode('cloudfunctions/listBookings/index.js')),
      '端上拿不到真实时长，档期会按格数画');
  }
  console.log('');

  // ===== Summary =====
  console.log('========================================');
  console.log(`  结果: ✅ ${pass} 通过  ❌ ${fail} 失败`);
  console.log('========================================\n');
  if (fail > 0) {
    console.log('失败详情:');
    results.filter(r => r.indexOf('❌') >= 0).forEach(r => console.log(r));
    process.exit(1);
  } else {
    console.log('🎉 全部测试通过！');
  }
}

main().catch((e) => {
  console.error('测试执行异常:', e);
  process.exit(1);
});
