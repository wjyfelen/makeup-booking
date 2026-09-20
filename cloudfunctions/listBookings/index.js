// 云函数：订单查询（上云方案 §云函数）
// 两种用途：
//   默认        —— 按角色返回订单列表（顾客=自己的，店长=全部）
//   scope='occupancy' + date —— 返回某天的**脱敏占用信息**（任何人可查），
//     供预约页画档期：只含 artistId/startTime/totalSlotCount，不带顾客信息。
//     修复 review F4：云模式下顾客只看得到自己的订单，档期会把别人占的格画成可约。
// 过期清理也在此做（服务端时间口径），修复 review F6：本地模式的过期清理在云模式
// 是 no-op，被抛弃的待支付单会把时段永久锁死。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

// 与 config.js booking.unpaidExpireMinutes 一致；由单测守护
const UNPAID_EXPIRE_MINUTES = 3
// 占用判定的活跃状态（cancelled/completed 不占格）
const ACTIVE_STATUSES = ['unpaid', 'pending', 'confirmed']

/**
 * 全量分页读取。云函数单次 get() 上限 100 条（review F5：不分页时店长列表
 * 和过期扫描在 100 单后静默截断，新订单永远看不见）。
 */
async function fetchAll(query) {
  const MAX_PAGES = 50   // 5000 条兜底，防失控
  const out = []
  for (let i = 0; i < MAX_PAGES; i++) {
    const res = await query.skip(i * 100).limit(100).get()
    out.push(...res.data)
    if (res.data.length < 100) break
  }
  return out
}

/**
 * 角色判定：优先业务字段 `openid`（管理端/云函数可设），兼容历史 `_openid` 记录。
 * 🔴 不能只看 `_openid`：客户端写入时它一律被系统设为调用者，
 * 且控制台/云函数创建的记录不带 `_openid` —— 那样就永远无法代他人授权
 * （2026-08-28 给涵涵加店长时实测踩到）。
 */
/**
 * 解析身份。三种：boss / artist / customer。
 * 🔴 化妆师的 artistId 只从这里（users 集合的绑定关系）取，**绝不接受端上传参**——
 *    否则任何顾客传 artistId=1 就能看到店长的全部订单（PRD §2.5：数据隔离在服务端完成）。
 * boss 优先：店长兼首席化妆师，老板视图是化妆师视图的超集。
 * @returns {{role: string, artistId: number}}
 */
async function resolveRole(openid) {
  const byField = await db.collection('users').where({ openid: openid, role: 'boss' }).get()
  if (byField.data.length > 0) return { role: 'boss', artistId: 0 }
  const legacy = await db.collection('users').where({ _openid: openid, role: 'boss' }).get()
  if (legacy.data.length > 0) return { role: 'boss', artistId: 0 }
  const art = await db.collection('users').where({ openid: openid, role: 'artist' }).get()
  if (art.data.length > 0) {
    const aid = Number(art.data[0].artistId) || 0
    if (aid > 0) return { role: 'artist', artistId: aid }
  }
  return { role: 'customer', artistId: 0 }
}

/**
 * 过期清理：待支付超 3 分钟 → 取消并释放档期。
 * 条件更新只推进 status 仍为 'unpaid' 的文档——修复 review F2b：
 * 从旧快照盲写会把「刚支付成功」的单覆盖成已取消（钱收了单没了）。
 */
async function expireUnpaid(list, now) {
  const limit = UNPAID_EXPIRE_MINUTES * 60 * 1000
  const expired = list.filter(b => {
    if (b.status !== 'unpaid' || b.depositStatus === 'paid') return false
    const created = new Date(b.createdAt).getTime()
    return created > 0 && (now.getTime() - created) >= limit
  })
  for (const b of expired) {
    const upd = await db.collection('bookings')
      .where({ _id: b._id, status: 'unpaid' })   // 已被支付推进的单不动
      .update({ data: {
        status: 'cancelled', cancelBy: 'system',
        cancelReason: '超过 ' + UNPAID_EXPIRE_MINUTES + ' 分钟未支付定金，已自动取消并释放档期'
      } })
    if (upd.stats && upd.stats.updated > 0) {
      b.status = 'cancelled'; b.cancelBy = 'system'
    }
  }
  return list
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const now = new Date()

  // ---- 档期占用查询（脱敏，供画档期；顺带清过期，鬼单不再锁格）----
  if (event && event.scope === 'occupancy') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(event.date))) return { code: -1, msg: '日期参数非法' }
    const dayList = await expireUnpaid(
      await fetchAll(db.collection('bookings').where({ date: event.date })), now)
    const occupancy = dayList
      .filter(b => ACTIVE_STATUSES.indexOf(b.status) >= 0)
      .map(b => ({
        artistId: b.artistId, date: b.date, startTime: b.startTime,
        // 🔴 totalDuration 必须带上：端上按真实时长画档期（2026-09-20「任意分钟」）。
        //    totalSlotCount 仍带着，供老订单回退用。
        totalDuration: b.totalDuration, totalSlotCount: b.totalSlotCount, status: b.status
      }))
    return { code: 0, occupancy: occupancy }
  }

  // ---- 按角色的订单列表 ----
  const who = await resolveRole(OPENID)
  const role = who.role
  const list = await expireUnpaid(
    role === 'boss'
      ? await fetchAll(db.collection('bookings'))
      : role === 'artist'
      // 化妆师：只看指派给自己的单。artistId 来自服务端绑定关系，不是端上传的
      ? await fetchAll(db.collection('bookings').where({ artistId: who.artistId }))
      : await fetchAll(db.collection('bookings').where({ _openid: OPENID })),
    now)
  // 新单在前，与端上 unshift 口径一致
  list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return { code: 0, role: role, artistId: who.artistId, bookings: list }
}
