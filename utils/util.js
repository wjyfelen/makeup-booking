// utils/util.js - 工具函数（严格按 PRD v1.1）
var _config = require('../config.js');

function formatDate(date, fmt) {
  if (!date) return '';
  fmt = fmt || 'YYYY-MM-DD';
  var d = new Date(date);
  var opt = {
    'YYYY': d.getFullYear(),
    'MM': String(d.getMonth() + 1).padStart(2, '0'),
    'DD': String(d.getDate()).padStart(2, '0'),
    'HH': String(d.getHours()).padStart(2, '0'),
    'mm': String(d.getMinutes()).padStart(2, '0'),
    'ss': String(d.getSeconds()).padStart(2, '0')
  };
  var result = fmt;
  for (var k in opt) { result = result.replace(k, opt[k]); }
  return result;
}

// 未来 N 天日期列表（含星期几，PRD 3.5 步骤3）
function getFutureDates(days) {
  days = days || 14;
  var dates = [];
  var weekDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  var today = new Date();
  today.setHours(0, 0, 0, 0);
  for (var i = 0; i < days; i++) {
    var d = new Date(today);
    d.setDate(d.getDate() + i);
    dates.push({
      date: formatDate(d, 'YYYY-MM-DD'),
      month: d.getMonth() + 1,
      day: d.getDate(),
      weekDay: weekDays[d.getDay()],
      isToday: i === 0,
      isTomorrow: i === 1
    });
  }
  return dates;
}

// 订单状态文本（PRD 4.4：待支付/待确认/已确认/已完成/已取消）
function getStatusText(status) {
  var map = {
    unpaid: '待支付',
    pending: '待确认',
    confirmed: '已确认',
    completed: '已完成',
    cancelled: '已取消',
    no_show: '未到店'
  };
  return map[status] || '未知';
}

function getStatusColor(status) {
  var map = {
    unpaid: '#FF4D4F',
    pending: '#A87F3D',
    confirmed: '#1890FF',
    completed: '#52C41A',
    cancelled: '#A89C8D',
    no_show: '#C0654A'      // 偏红的焦糖色：不是错误，但要显眼（定金归店里了）
  };
  return map[status] || '#A89C8D';
}

// 定金状态文本（PRD 3.6：¥50 · 未支付 / 已支付 / 已退还 / 未退还）
function getDepositText(status, payMode) {
  var map = {
    unpaid: '未支付',
    paid: '已支付',
    refunding: '退款中',
    refunded: '已退还',
    unrefunded: '未退还',
    // 🔴 免定金的时段（涵涵在收费设置里把某段定金设成 0）。
    //    没有这一档时 getDepositText('none') 返回「未知」—— 顾客看到
    //    「定金 ¥0 · 未知」会以为出错了（2026-09-01 实测确认）。
    none: '无需支付'
  };
  return map[status] || '未知';
}

function getDepositColor(status, payMode) {
  var map = {
    unpaid: '#FF4D4F',
    none: '#8C8378',   // 免定金不是待办，别用警示色
    paid: '#52C41A',
    refunding: '#A87F3D',
    refunded: '#52C41A',
    unrefunded: '#FF4D4F'
  };
  return map[status] || '#A89C8D';
}

// 退款说明（PRD 3.6 已取消订单：✅定金已退还 / ⚠️定金未退还 / ℹ️未涉及退款）
function getRefundDesc(order) {
  if (!order || order.status !== 'cancelled') return '';
  if (order.depositStatus === 'refunded') {
    var byText = order.refundRecord && order.refundRecord.by === 'boss' ? '（老板操作）' : '（自动）';
    return '✅ 定金已退还' + byText;
  }
  if (order.depositStatus === 'refunding') return '⏳ 定金退款中（微信处理中，请稍后查看）';
  if (order.depositStatus === 'unrefunded') return '⚠️ 定金未退还（临期取消不退）';
  // 免定金的单压根没收过钱 —— 说「未涉及退款」是对的，但要讲明白为什么，
  // 否则顾客会以为自己的钱不见了
  if (order.depositStatus === 'none') return 'ℹ️ 这单没交定金，不涉及退款';
  return 'ℹ️ 未涉及退款';
}

/**
 * 订单所含项目（统一入口，兼容旧单结构）
 * 多项目订单存 services 数组；旧的单项目订单存 service 对象。
 * 所有展示与金额计算都走这里，避免各页面各自判断两种结构。
 */
function orderServices(order) {
  if (!order) return [];
  if (Array.isArray(order.services) && order.services.length > 0) return order.services;
  return order.service ? [order.service] : [];
}

// 项目清单文案：单项目直接给名字，多项目给「首项 等 N 项」
function orderServicesText(order) {
  var list = orderServices(order);
  if (list.length === 0) return '';
  if (list.length === 1) return list[0].name;
  return list[0].name + ' 等 ' + list.length + ' 项';
}

// 订单金额（所选项目之和）；旧单回落到单项目价格
function orderAmount(order) {
  if (!order) return 0;
  if (typeof order.amount === 'number') return order.amount;
  return orderServices(order).reduce(function (n, s) { return n + (Number(s.price) || 0); }, 0);
}

// 到店应付尾款 = 订单金额 − 定金（PRD 5.4：定金抵扣尾款）
function orderBalanceDue(order) {
  if (!order) return 0;
  if (typeof order.balanceDue === 'number') return order.balanceDue;
  return Math.max(0, orderAmount(order) - (Number(order.deposit) || 0));
}

function showToast(title, icon) {
  wx.showToast({ title: title, icon: icon || 'none', duration: 2000 });
}

function showLoading(title) {
  wx.showLoading({ title: title || '加载中...', mask: true });
}

function hideLoading() {
  wx.hideLoading();
}


/**
 * 预收金额（定金）口径 —— 唯一实现在这里，别处一律调它
 *
 * 规则（2026-08-28 用户拍板）：
 *   订单金额 > 定金上限（config.deposit.amount，默认 ¥50） → 收定金，尾款到店付
 *   订单金额 ≤ 定金上限                                   → **全额预收**，尾款 ¥0
 *
 * 为什么：¥38 的卷发收 ¥50 定金比项目本身还贵，顾客会觉得被坑。
 * 低价项目直接全额预付更干净，也省了到店再收零钱。
 *
 * 🔴 云函数 cloudfunctions/createBooking/index.js 有一份同口径实现（云函数不能 require ../utils），
 *    两边一致由 test/lifecycle-test.js「定金口径端云一致」断言守着，改一处必须改两处。
 *
 * @param {number} totalAmount 订单金额（元）
 * @returns {number} 本次应预收金额（元）
 */
function calcDeposit(totalAmount) {
  var amt = Number(totalAmount) || 0;
  if (amt <= 0) return 0;
  return Math.min(_config.deposit.amount, amt);
}

/** 本单是否为「全额预收」（订单金额 ≤ 定金上限）——文案要区分「定金」与「全额预付」 */
function isFullPrepay(totalAmount) {
  var amt = Number(totalAmount) || 0;
  return amt > 0 && amt <= _config.deposit.amount;
}

module.exports = {
  calcDeposit: calcDeposit,
  isFullPrepay: isFullPrepay,
  orderServices: orderServices,
  orderServicesText: orderServicesText,
  orderAmount: orderAmount,
  orderBalanceDue: orderBalanceDue,
  formatDate: formatDate,
  getFutureDates: getFutureDates,
  getStatusText: getStatusText,
  getStatusColor: getStatusColor,
  getDepositText: getDepositText,
  getDepositColor: getDepositColor,
  getRefundDesc: getRefundDesc,
  showToast: showToast,
  showLoading: showLoading,
  hideLoading: hideLoading
};
