// utils/util.js - 工具函数（严格按 PRD v1.1）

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
    cancelled: '已取消'
  };
  return map[status] || '未知';
}

function getStatusColor(status) {
  var map = {
    unpaid: '#FF4D4F',
    pending: '#FAAD14',
    confirmed: '#1890FF',
    completed: '#52C41A',
    cancelled: '#999999'
  };
  return map[status] || '#999999';
}

// 押金状态文本（PRD 3.6：¥50 · 未支付 / 已支付 / 已退还 / 未退还）
function getDepositText(status, payMode) {
  var map = {
    unpaid: '未支付',
    paid: '已支付',
    refunding: '退款中',
    refunded: '已退还',
    unrefunded: '未退还'
  };
  return map[status] || '未知';
}

function getDepositColor(status, payMode) {
  var map = {
    unpaid: '#FF4D4F',
    paid: '#52C41A',
    refunding: '#FAAD14',
    refunded: '#52C41A',
    unrefunded: '#FF4D4F'
  };
  return map[status] || '#999999';
}

// 退款说明（PRD 3.6 已取消订单：✅押金已退还 / ⚠️押金未退还 / ℹ️未涉及退款）
function getRefundDesc(order) {
  if (!order || order.status !== 'cancelled') return '';
  if (order.depositStatus === 'refunded') {
    var byText = order.refundRecord && order.refundRecord.by === 'boss' ? '（老板操作）' : '（自动）';
    return '✅ 押金已退还' + byText;
  }
  if (order.depositStatus === 'refunding') return '⏳ 押金退款中（微信处理中，请稍后查看）';
  if (order.depositStatus === 'unrefunded') return '⚠️ 押金未退还（临期取消不退）';
  return 'ℹ️ 未涉及退款';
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

module.exports = {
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
