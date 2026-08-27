// 云函数：订单状态流转（上云方案 §云函数）
// 四项安全整改之一在此落地：退款资格（距开始 ≥2 小时）用服务端时间判定，
// 端上时间只做展示，改手机时间无法绕过。
// 状态机与端上 app.js 同口径：unpaid → pending → confirmed → completed / cancelled。
// 钱的顺序不变：先退款成功、再落「已取消」（退款走已有 refund 云函数）。
// 调用：wx.cloud.callFunction({ name: 'updateBooking', data: { id, action, reason } })
//   action: 'pay'      顾客本人，unpaid → pending（真实支付场景由 payCallback 置 paid，
//                      此动作供 simulate 收款模式在云数据下同步状态）
//           'accept'   老板，pending → confirmed
//           'complete' 本人或老板，confirmed → completed
//           'cancel'   本人或老板；服务端时间判退款资格，规则内先退款再取消
//           'refund'   老板手动退定金：已取消且 unrefunded，不受 2 小时规则限制
// 返回：{ code: 0, order } | { code: -1, msg }
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

// 与 config.js deposit.cancelDeadlineHours 一致；由单测守护
const CANCEL_DEADLINE_HOURS = 2

async function isBoss(openid) {
  const res = await db.collection('users').where({ _openid: openid }).get()
  const rec = res.data && res.data[0]
  return !!(rec && rec.role === 'boss')
}

// 预约开始时刻。云函数运行在 UTC，必须显式带 +08:00，
// 不能像端上那样用设备时区 new Date('YYYY/MM/DD HH:mm')。
function startDate(order) {
  return new Date(order.date + 'T' + order.startTime + ':00+08:00')
}

// 规则内可退：已付定金 且 距开始 ≥2 小时（边界含等于，与端上 utils/refund.js 同口径）
function refundable(order, now) {
  if (order.depositStatus !== 'paid') return false
  return startDate(order).getTime() - now.getTime() >= CANCEL_DEADLINE_HOURS * 3600 * 1000
}

// 退定金；成功返回 { depositStatus, refundRecord }，失败抛错。
// simulate 收的钱没有真实流水，退款同样模拟（与端上 app.doRefund 同口径）；
// 真实支付上线后 payCallback 会把 payMode 置 'cloud'，据此走 refund 云函数真退。
async function doRefund(order, by) {
  if (order.payMode !== 'cloud') {
    return {
      depositStatus: 'refunded',
      refundRecord: { amount: order.deposit, time: new Date().toISOString(), by: by, mock: true }
    }
  }
  const fee = Math.round((order.deposit || 0) * 100)
  const res = await cloud.callFunction({
    name: 'refund',
    data: { outTradeNo: order.id, totalFee: fee, refundFee: fee }
  })
  const r = (res && res.result) || {}
  // code 0 = SUCCESS 已到账；1 = PROCESSING 已受理未到账；其余 = 失败
  if (r.code !== 0 && r.code !== 1) throw new Error(r.msg || '退款失败')
  return {
    depositStatus: r.code === 0 ? 'refunded' : 'refunding',
    refundRecord: {
      amount: order.deposit, time: new Date().toISOString(), by: by,
      outRefundNo: r.outRefundNo, status: r.status || ''
    }
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { id, action, reason } = event || {}
  if (!id || !action) return { code: -1, msg: '参数不完整' }

  const found = await db.collection('bookings').where({ id: id }).get()
  const order = found.data && found.data[0]
  if (!order) return { code: -1, msg: '订单不存在' }

  const boss = await isBoss(OPENID)
  const owner = order._openid === OPENID
  const patch = {}

  if (action === 'pay') {
    if (!owner) return { code: -1, msg: '只能支付自己的订单' }
    if (order.depositStatus === 'paid') return { code: -1, msg: '定金已支付' }
    if (order.status === 'cancelled') return { code: -1, msg: '订单已取消，请重新预约' }
    patch.depositStatus = 'paid'
    patch.status = 'pending'
    // 记录收款方式，退款按它决定真退还是模拟退（只认两个枚举值）
    patch.payMode = event.payMode === 'cloud' ? 'cloud' : 'simulate'

  } else if (action === 'accept') {
    if (!boss) return { code: -1, msg: '仅老板可接单' }
    if (order.status !== 'pending') return { code: -1, msg: '仅待确认订单可接单' }
    patch.status = 'confirmed'

  } else if (action === 'complete') {
    if (!owner && !boss) return { code: -1, msg: '无权操作该订单' }
    if (order.status !== 'confirmed') return { code: -1, msg: '仅已确认订单可完成' }
    patch.status = 'completed'

  } else if (action === 'cancel') {
    if (!owner && !boss) return { code: -1, msg: '无权操作该订单' }
    if (order.status === 'cancelled') return { code: -1, msg: '订单已取消' }
    if (order.status === 'completed') return { code: -1, msg: '已完成订单不可取消' }
    const by = boss && !owner ? 'boss' : 'customer'
    if (refundable(order, new Date())) {
      // 先退款成功，再落终态；退款失败订单保持原状、档期不释放
      try {
        Object.assign(patch, await doRefund(order, 'auto'))
      } catch (e) {
        return { code: -1, msg: e.message || '退款失败，订单未取消' }
      }
    } else if (order.depositStatus === 'paid') {
      patch.depositStatus = 'unrefunded'
      patch.refundRecord = { amount: 0, time: new Date().toISOString(), by: 'none', note: '临期取消，定金不退' }
    }
    patch.status = 'cancelled'
    patch.cancelBy = by
    patch.cancelReason = String(reason || (by === 'boss' ? '老板取消' : '顾客取消')).slice(0, 100)

  } else if (action === 'refund') {
    if (!boss) return { code: -1, msg: '仅老板可手动退定金' }
    if (order.depositStatus === 'refunded') return { code: -1, msg: '定金已退还，请勿重复操作' }
    if (order.depositStatus === 'refunding') return { code: -1, msg: '退款处理中，请勿重复操作' }
    if (order.status !== 'cancelled' || order.depositStatus !== 'unrefunded') {
      return { code: -1, msg: '仅已取消且定金未退的订单可手动退定金' }
    }
    try {
      Object.assign(patch, await doRefund(order, 'boss'))
    } catch (e) {
      return { code: -1, msg: e.message || '退款失败' }
    }

  } else {
    return { code: -1, msg: '未知操作：' + action }
  }

  await db.collection('bookings').doc(order._id).update({ data: patch })
  return { code: 0, order: Object.assign({}, order, patch) }
}
