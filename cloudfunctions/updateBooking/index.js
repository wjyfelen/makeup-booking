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

// ===== 订阅消息模板（云函数控制台「环境变量」里配置，不用改代码） =====
//   TMPL_NEW_ORDER：新订单提醒 → 店长（顾客支付定金时发）
//   TMPL_CONFIRM  ：预约确认   → 顾客（店长接单时发）
// 🔴 模板申请下来后：①控制台填这两个环境变量 ②按模板实际字段号改 buildNotifyData 的 key
const TMPL_NEW_ORDER = process.env.TMPL_NEW_ORDER || ''
const TMPL_CONFIRM = process.env.TMPL_CONFIRM || ''

// 订阅消息字段值有长度限制（thing≤20 字符），超长截断
function clip(str, n) {
  const v = String(str || '')
  return v.length > n ? v.slice(0, n - 1) + '…' : v
}

// 🔴 占位字段映射：thing1/time2/thing3 是常见组合，以实际选用的模板字段为准逐个改
function buildNotifyData(order) {
  return {
    thing1: { value: clip(order.services && order.services.length ? order.services.map(x => x.name).join('+') : '美妆服务', 20) },
    time2: { value: order.date + ' ' + order.startTime },
    thing3: { value: clip(order.artistName || '拾妆', 20) }
  }
}

/**
 * 发订阅消息。失败只记日志不抛错——通知发不出去不能影响订单流转
 * （一次授权只能发一条，次数不够时微信会返回 43101，属预期）。
 */
async function sendNotify(templateId, toOpenid, order) {
  if (!templateId || !toOpenid) return
  try {
    await cloud.openapi.subscribeMessage.send({
      touser: toOpenid,
      templateId: templateId,
      page: 'pages/orders/orders',
      data: buildNotifyData(order),
      miniprogramState: 'trial'   // 🔴 正式发布后改 'formal'
    })
  } catch (e) {
    console.log('订阅消息未发出（不影响订单）:', templateId, e.errCode || e.errMsg || e.message)
  }
}

/**
 * 全部店长的 openid。支持多店长（店主 + 调试账号 / 合伙人），新订单提醒群发给每一位。
 * 原实现只取 data[0]，多店长时只有一个人收到通知（2026-08-28 修）。
 */
async function bossOpenids() {
  const out = []
  for (let i = 0; i < 10; i++) {   // 分页兜底，店长数量远小于 100
    const res = await db.collection('users').where({ role: 'boss' }).skip(i * 100).limit(100).get()
    out.push(...res.data.map(d => d._openid).filter(Boolean))
    if (res.data.length < 100) break
  }
  return out
}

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
    // 🔴 资金红线（review F1）：真实收款必须以 payCallback 落的 payVerified 为准，
    // 客户端声称付了不算数。simulate 通道仅供无商户号的演示期使用——
    // 真实支付上线时把环境变量 ALLOW_SIMULATE_PAY 置 0，伪造「已支付」即被拒。
    if (event.payMode === 'cloud' && !order.payVerified) {
      return { code: -1, msg: '未查到支付记录，请稍后重试（支付回调可能尚未到达）' }
    }
    if (event.payMode !== 'cloud' && process.env.ALLOW_SIMULATE_PAY === '0') {
      return { code: -1, msg: '当前不支持模拟支付' }
    }
    patch.depositStatus = 'paid'
    patch.status = 'pending'
    // 记录收款方式，退款按它决定真退还是模拟退（只认两个枚举值）
    patch.payMode = event.payMode === 'cloud' ? 'cloud' : 'simulate'
    // 新订单提醒 → 全部店长（异步失败不影响支付落库）
    const notifyOrder = Object.assign({}, order, patch)
    for (const openid of await bossOpenids()) {
      await sendNotify(TMPL_NEW_ORDER, openid, notifyOrder)
    }

  } else if (action === 'accept') {
    if (!boss) return { code: -1, msg: '仅老板可接单' }
    if (order.status !== 'pending') return { code: -1, msg: '仅待确认订单可接单' }
    patch.status = 'confirmed'
    // 预约确认 → 顾客
    await sendNotify(TMPL_CONFIRM, order._openid, Object.assign({}, order, patch))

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
