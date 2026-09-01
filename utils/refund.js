// utils/refund.js - 定金退款规则引擎（严格按 PRD v1.1 5.4）
// 规则：
//   1. 距预约开始 ≥2 小时取消 → 全额退还定金（自动原路退回）
//   2. 距预约开始 <2 小时取消 → 定金不退（临期取消占用档期，属违约）
//   3. 老板可在老板模式下对「已取消且定金未退」的订单手动退定金，不受 2 小时规则限制
//   4. 已退还的订单禁止重复退款（幂等，服务端拦截）
//   5. 未支付定金的订单取消不涉及退款
//   6. 取消截止时长可在 config.js → deposit.cancelDeadlineHours 配置（默认 2 小时，边界含等于：恰好 2 小时视为可退）
// 🔴 口径澄清（2026-08-28 用户）：任何未开始的订单都能取消，2 小时只决定「押金退不退」，不决定「能不能取消」。
// 🔴 actionText 最长 4 个字符：它会作为 wx.showModal 的 confirmText，微信对该字段限长 4 字，
//    超出时 showModal 直接失败且不报错，表现为「点取消没反应」——正是 2026-08-28 排查了三轮的那个 bug。
const config = require('../config.js');

function getStartTime(order) {
  var s = order.date + ' ' + order.startTime;
  return new Date(s.replace(/-/g, '/'));
}

function hoursToStart(order, now) {
  var start = getStartTime(order);
  var cur = now || new Date();
  return (start.getTime() - cur.getTime()) / 3600000;
}

/**
 * 计算取消时的定金处理结果
 * @returns {Object} { refundable, amount, reason }
 *   refundable: 是否全额退
 *   amount: 退款金额（元）
 *   reason: already(已退) | unpaid(未付) | no_deposit(免定金时段，没交过) | auto(规则内全额退) | deadline(临期不退)
 */
function calcRefund(order, now) {
  if (!order) return { refundable: false, amount: 0, reason: 'none' };
  if (order.depositStatus === 'refunded') return { refundable: false, amount: 0, reason: 'already' };
  // 免定金的单没有可退的钱。原因码单列 —— 调用方要据此说「没交定金」
  // 而不是「尚未支付」（后者暗示她还欠钱）
  if (order.depositStatus === 'none') return { refundable: false, amount: 0, reason: 'no_deposit' };
  if (order.depositStatus !== 'paid') return { refundable: false, amount: 0, reason: 'unpaid' };
  if (hoursToStart(order, now) >= config.deposit.cancelDeadlineHours) {
    return { refundable: true, amount: order.deposit || config.deposit.amount, reason: 'auto' };
  }
  return { refundable: false, amount: 0, reason: 'deadline' };
}

// 是否可自动全额退（规则内）
function canAutoRefund(order, now) {
  return calcRefund(order, now).refundable;
}

// 取消弹窗文案（PRD 3.6：取消前弹窗明确告知退款结果，顾客确认后才执行）
function buildCancelTips(order) {
  var deposit = order.deposit || config.deposit.amount;
  var deadlineHours = config.deposit.cancelDeadlineHours;
  var remainHours = hoursToStart(order);
  var remainText = remainHours > 0
    ? '距预约开始还有 ' + (remainHours < 1 ? Math.round(remainHours * 60) + ' 分钟' : Math.floor(remainHours) + ' 小时' + (remainHours % 1 > 0 ? '多' : ''))
    : '预约时间已过';

  if (order.depositStatus === 'paid') {
    if (canAutoRefund(order)) {
      return {
        title: '取消预约',
        content: remainText + '，超过 ' + deadlineHours + ' 小时，取消后将全额退还定金 ¥' + deposit + '。确定取消吗？',
        // ⚠️ actionText 会传给 wx.showModal 的 confirmText，微信限制最多 4 个字符，
        // 超出会导致弹窗「静默不弹」——退款说明写在 content 里，按钮只留 4 字。
        actionText: '确认取消',
        danger: false
      };
    }
    return {
      title: '取消预约',
      content: remainText + '，已不足 ' + deadlineHours + ' 小时，取消后定金 ¥' + deposit + ' 不退。确定仍要取消吗？',
      actionText: '仍要取消',
      danger: true
    };
  }
  // 🔴 免定金的时段：她**没付过钱**，说「定金不退」或「尚未支付」都不对。
  //    （涵涵在收费设置里把某段定金设成 0，那些单 depositStatus === 'none'）
  if (order.depositStatus === 'none') {
    return {
      title: '取消预约',
      content: '这单没交定金，取消不涉及退款。确定取消吗？',
      actionText: '确认取消',
      danger: false
    };
  }
  if (order.depositStatus === 'unpaid') {
    return {
      title: '取消预约',
      content: '该订单定金尚未支付，取消后不涉及退款。确定取消吗？',
      actionText: '确认取消',
      danger: false
    };
  }
  return { title: '取消预约', content: '确定要取消该预约吗？取消后不可恢复。', actionText: '确认取消', danger: false };
}

module.exports = {
  getStartTime: getStartTime,
  hoursToStart: hoursToStart,
  calcRefund: calcRefund,
  canAutoRefund: canAutoRefund,
  buildCancelTips: buildCancelTips
};
