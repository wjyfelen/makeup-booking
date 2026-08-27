// 云函数：按角色查询订单（上云方案 §云函数）
// 四项安全整改之一在此落地：数据可见范围由服务端裁剪——
//   顾客只回自己的订单（_openid），老板回全部；角色以 users 集合为准，查不到即顾客。
// 顺带做服务端过期清理：待支付超 15 分钟自动取消并释放档期（与端上 config 口径一致）。
// 调用：wx.cloud.callFunction({ name: 'listBookings' })
// 返回：{ code: 0, role, bookings } | { code: -1, msg }
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

// 与 config.js booking.unpaidExpireMinutes 一致；由单测守护
const UNPAID_EXPIRE_MINUTES = 15

async function resolveRole(openid) {
  const res = await db.collection('users').where({ _openid: openid }).get()
  const rec = res.data && res.data[0]
  return rec && rec.role === 'boss' ? 'boss' : 'customer'
}

// 过期判定与端上 app.expireUnpaidOrders 同口径；时间取服务端时间
async function expireUnpaid(list, now) {
  const limit = UNPAID_EXPIRE_MINUTES * 60 * 1000
  const expired = list.filter(b => {
    if (b.status !== 'unpaid' || b.depositStatus === 'paid') return false
    const created = new Date(b.createdAt).getTime()
    return created > 0 && (now.getTime() - created) >= limit
  })
  for (const b of expired) {
    b.status = 'cancelled'
    b.cancelBy = 'system'
    b.cancelReason = '超过 ' + UNPAID_EXPIRE_MINUTES + ' 分钟未支付定金，已自动取消并释放档期'
    await db.collection('bookings').doc(b._id).update({
      data: { status: b.status, cancelBy: b.cancelBy, cancelReason: b.cancelReason }
    })
  }
  return list
}

exports.main = async () => {
  const { OPENID } = cloud.getWXContext()
  const role = await resolveRole(OPENID)
  const res = role === 'boss'
    ? await db.collection('bookings').get()
    : await db.collection('bookings').where({ _openid: OPENID }).get()

  const list = await expireUnpaid(res.data || [], new Date())
  // 新单在前，与端上 unshift 口径一致
  list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return { code: 0, role: role, bookings: list }
}
