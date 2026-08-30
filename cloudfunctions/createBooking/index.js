// 云函数：创建预约订单（上云方案 §云函数）
// 四项安全整改中的两项在此落地：
//   1. 订单号服务端生成，客户端不可指定
//   2. 金额/时长/占格按服务端价目表计算，不信任端上传参。
//      价目表权威源是云集合 services（老板可改），services-data.js 是它读不到时的安全网
// 调用：wx.cloud.callFunction({ name: 'createBooking', data: {
//   serviceIds, artistId, artistName, artistTitle, date, dateLabel, startTime, remark, customerName } })
// 返回：{ code: 0, order } | { code: -1, msg }
const cloud = require('wx-server-sdk')
const SERVICES = require('./services-data.js')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

// 与 config.js deposit.amount / businessHours / booking.* 一致；由单测「云函数常量与客户端配置一致」守护
const DEPOSIT = 50   // 定金上限；订单金额 ≤ 此值时全额预收（见 calcDeposit）

/**
 * 预收金额口径 —— 与端上 utils/util.js calcDeposit 必须完全一致。
 * 金额 > DEPOSIT → 收定金，尾款到店付；金额 ≤ DEPOSIT → 全额预收，尾款 0。
 * 🔴 云函数不能 require ../../utils，只能各写一份；一致性由
 *    test/lifecycle-test.js「定金口径端云一致」逐档比对守着。
 */
function calcDeposit (totalAmount) {
  const amt = Number(totalAmount) || 0
  if (amt <= 0) return 0
  return Math.min(DEPOSIT, amt)
}
const SLOT_MINUTES = 30
const OPEN_MINUTES = 0           // 00:00（全时段开放，可约与否由排班决定）
const CLOSE_MINUTES = 24 * 60    // 24:00（最后一格 23:30 的结束时刻）
const FUTURE_DAYS = 14           // 可约未来 N 天（含今天）
const UNPAID_EXPIRE_MINUTES = 3  // 支付窗口（与 config.booking.unpaidExpireMinutes 一致）
// 占用档期的订单状态（cancelled/completed 不占）
const ACTIVE_STATUSES = ['unpaid', 'pending', 'confirmed']

// 云函数单次 get() 上限 100 条，撞单校验必须分页读全（review F5：
// 同人同日历史单够多时活跃单会掉出前 100 条，撞单漏检）
async function fetchAll(query) {
  const MAX_PAGES = 50
  const out = []
  for (let i = 0; i < MAX_PAGES; i++) {
    const res = await query.skip(i * 100).limit(100).get()
    out.push(...res.data)
    if (res.data.length < 100) break
  }
  return out
}

function slotToMinutes(t) {
  const [h, m] = String(t).split(':').map(Number)
  if (isNaN(h) || isNaN(m)) return NaN
  return h * 60 + m
}

function minutesToSlot(minutes) {
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0')
}

// ID 列表四件套：非空 / 均为正整数 / 去重 / 数量上限（上限 = 价目表条数，选完所有项目为极限）
function validateServiceIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return '请至少选择一个项目'
  if (ids.length > SERVICES.length) return '所选项目数超出上限'
  if (ids.some(id => !Number.isInteger(id) || id <= 0)) return '项目参数非法'
  if (new Set(ids).size !== ids.length) return '所选项目重复'
  return null
}

/**
 * 取权威价目表。
 * 🔴 云集合 `services` 是权威（老板在小程序里改价/上下架就写这里），
 *    静态 services-data.js 降级为**安全网**：集合不存在或读失败时兜住，
 *    否则云库抖一下全店就下不了单（doc/服务管理方案.md §4）。
 * 返回的条目统一成 { id, name, price, duration, slotCount, enabled }。
 */
async function loadPriceTable() {
  try {
    const res = await db.collection('services').limit(100).get()
    if (res.data && res.data.length) {
      return res.data.map(d => ({
        id: Number(d.serviceId), name: d.name, price: Number(d.price),
        duration: Number(d.duration), slotCount: Number(d.slotCount),
        enabled: d.enabled !== false
      }))
    }
  } catch (e) {
    const code = String(e.errCode || e.code || '')
    const missing = code.indexOf('502005') >= 0 || String(e.message || '').indexOf('not exist') >= 0
    if (!missing) console.log('读 services 集合失败，回退静态表:', code || e.message)
  }
  return SERVICES
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { serviceIds, artistId, artistName, artistTitle, date, dateLabel, startTime, remark, customerName } = event || {}

  const idErr = validateServiceIds(serviceIds)
  if (idErr) return { code: -1, msg: idErr }
  if (!Number.isInteger(artistId) || artistId <= 0) return { code: -1, msg: '化妆师参数非法' }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return { code: -1, msg: '日期参数非法' }
  // 日期必须真实存在且落在可约窗口内（review F8：过去/伪造日期能下单能付款，
  // 且取消时距开始为负 → 永远「临期不退」，钱自动被扣下）。时区按 +08:00。
  const dayStart = new Date(date + 'T00:00:00+08:00')
  if (isNaN(dayStart.getTime())) return { code: -1, msg: '日期参数非法' }
  const nowCn = new Date(Date.now() + 8 * 3600000)
  const todayCn = new Date(nowCn.toISOString().slice(0, 10) + 'T00:00:00+08:00')
  const diffDays = Math.round((dayStart.getTime() - todayCn.getTime()) / 86400000)
  if (diffDays < 0) return { code: -1, msg: '不能预约过去的日期' }
  if (diffDays >= FUTURE_DAYS) return { code: -1, msg: '只能预约未来 ' + FUTURE_DAYS + ' 天内的日期' }
  // 回拼校验：2026-13-99 这类会被 Date 归一化成别的日子，串不相等即拒
  const cnDay = new Date(dayStart.getTime() + 8 * 3600000).toISOString().slice(0, 10)
  if (cnDay !== date) return { code: -1, msg: '日期参数非法' }

  const startMin = slotToMinutes(startTime)
  if (isNaN(startMin) || startMin % SLOT_MINUTES !== 0
    || startMin < OPEN_MINUTES || startMin >= CLOSE_MINUTES) {
    return { code: -1, msg: '开始时间不在营业时段内' }
  }

  // 金额/时长/占格一律按服务端价目表计算
  const priceTable = await loadPriceTable()
  const items = []
  for (const id of serviceIds) {
    const svc = priceTable.find(s => s.id === id)
    if (!svc) return { code: -1, msg: '项目不存在：' + id }
    // 下架项目服务端也要拒——端上藏了入口不算数，直接调云函数能绕过
    if (svc.enabled === false) return { code: -1, msg: '「' + svc.name + '」已下架，无法预约' }
    items.push({ id: svc.id, name: svc.name, price: svc.price, duration: svc.duration, slotCount: svc.slotCount })
  }
  const totalAmount = items.reduce((n, x) => n + x.price, 0)
  const totalDuration = items.reduce((n, x) => n + x.duration, 0)
  const totalSlotCount = items.reduce((n, x) => n + x.slotCount, 0)
  const endMin = startMin + totalSlotCount * SLOT_MINUTES
  if (endMin > CLOSE_MINUTES) return { code: -1, msg: '所选项目在当天营业时间内排不下' }

  // 排班校验：所占的每一格都必须在该化妆师当天排班内（排班上云后补上，
  // 原来只由端上过滤，直接调云函数可绕过 → 能约到人家休息的时段）。
  // schedules 集合为空时（尚未有人改过排班）跳过——此时端上用的是默认全开排班。
  // 🔴 集合不存在 / 读失败一律降级为「未配置排班」跳过校验——
  // 排班校验是加固项，不能因为它让下单整条链路不可用（2026-08-28 实测踩到：
  // schedules 集合还没建，createBooking 直接抛 -502005，预约全废）。
  // 🔴 排班读取与当日订单读取**互不依赖**，并行发起——原来串行，
  // 两次 DB 往返各几百毫秒，全算在用户点「确认预约」后的等待里
  // （实测创建订单 2.2s，是主流程里最慢的一步）。
  // ⚠️ db.collection() 对不存在的集合是**同步抛错**（不是 rejected Promise），
  // 所以必须用 async 包裹后再 catch——直接 .catch() 抓不到（并行化时实测踩到）。
  const readSchedule = async () => {
    try {
      return await db.collection('schedules').where({ artistId: artistId }).get()
    } catch (e) {
      console.log('排班表不可读，跳过排班校验:', e.errCode || e.message)
      return { data: [] }
    }
  }
  const [schedDoc, existed] = await Promise.all([
    readSchedule(),
    fetchAll(db.collection('bookings').where({ artistId: artistId, date: date }))
  ])

  if (schedDoc.data.length > 0) {
    const weekday = new Date(dayStart.getTime() + 8 * 3600000).getUTCDay()
    const daySlots = (schedDoc.data[0].week || {})[String(weekday)] || []
    for (let m = startMin; m < endMin; m += SLOT_MINUTES) {
      if (daySlots.indexOf(minutesToSlot(m)) < 0) {
        return { code: -1, msg: '该化妆师在所选时段没有排班，请重新选择' }
      }
    }
  }

  // 档期冲突校验：同化妆师同日的活跃订单，占格区间不得重叠。
  const nowMs = Date.now()
  const clash = existed.some(b => {
    if (ACTIVE_STATUSES.indexOf(b.status) < 0) return false
    // 被抛弃的待支付单超时后不再占格（review F6：顾客可见集里没有别人的单，
    // 过期清理轮不到它跑，鬼单会把时段永久锁死）
    if (b.status === 'unpaid' && b.depositStatus !== 'paid') {
      const created = new Date(b.createdAt).getTime()
      if (created > 0 && nowMs - created >= UNPAID_EXPIRE_MINUTES * 60000) return false
    }
    const s = slotToMinutes(b.startTime)
    const e = s + (Number(b.totalSlotCount) || 1) * SLOT_MINUTES
    return startMin < e && s < endMin
  })
  if (clash) return { code: -1, msg: '该时段刚被约走，请重新选择' }

  const now = new Date()
  const order = {
    id: 'BK' + now.getTime() + String(Math.floor(Math.random() * 900) + 100),
    _openid: OPENID,
    services: items,
    totalAmount: totalAmount,
    totalDuration: totalDuration,
    totalSlotCount: totalSlotCount,
    artistId: artistId,
    artistName: String(artistName || ''),
    artistTitle: String(artistTitle || ''),
    date: date,
    dateLabel: String(dateLabel || ''),
    startTime: minutesToSlot(startMin),
    endTime: minutesToSlot(endMin),
    remark: String(remark || '').slice(0, 200),
    // 顾客怎么称呼。老板订单页要靠它认人——只存 _openid 的话，
    // 一屏订单全是「化妆师：涵涵」，她根本不知道哪张是谁的（2026-08-30 用户报障）。
    // 选填：不能因为没填称呼就把生意拦下来。
    customerName: String(customerName || '').trim().slice(0, 20),
    deposit: calcDeposit(totalAmount),
    depositStatus: 'unpaid',
    amount: totalAmount,
    balanceDue: Math.max(0, totalAmount - calcDeposit(totalAmount)),
    refundRecord: null,
    cancelBy: null,
    cancelReason: null,
    status: 'unpaid',
    payMode: null,             // 支付时由 updateBooking 记录 simulate/cloud，退款据此走模拟或真退
    createdAt: now.toISOString()
  }
  await db.collection('bookings').add({ data: order })
  return { code: 0, order: order }
}
