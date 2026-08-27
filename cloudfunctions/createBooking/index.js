// 云函数：创建预约订单（上云方案 §云函数）
// 四项安全整改中的两项在此落地：
//   1. 订单号服务端生成，客户端不可指定
//   2. 金额/时长/占格按服务端价目表（services-data.js）计算，不信任端上传参
// 调用：wx.cloud.callFunction({ name: 'createBooking', data: {
//   serviceIds, artistId, artistName, artistTitle, date, dateLabel, startTime, remark } })
// 返回：{ code: 0, order } | { code: -1, msg }
const cloud = require('wx-server-sdk')
const SERVICES = require('./services-data.js')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

// 与 config.js deposit.amount / businessHours 一致；由单测「云函数常量与客户端配置一致」守护
const DEPOSIT = 50
const SLOT_MINUTES = 30
const OPEN_MINUTES = 7 * 60      // 07:00
const CLOSE_MINUTES = 24 * 60    // 24:00（最后一格 23:30 的结束时刻）
// 占用档期的订单状态（cancelled/completed 不占）
const ACTIVE_STATUSES = ['unpaid', 'pending', 'confirmed']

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

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { serviceIds, artistId, artistName, artistTitle, date, dateLabel, startTime, remark } = event || {}

  const idErr = validateServiceIds(serviceIds)
  if (idErr) return { code: -1, msg: idErr }
  if (!Number.isInteger(artistId) || artistId <= 0) return { code: -1, msg: '化妆师参数非法' }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return { code: -1, msg: '日期参数非法' }

  const startMin = slotToMinutes(startTime)
  if (isNaN(startMin) || startMin % SLOT_MINUTES !== 0
    || startMin < OPEN_MINUTES || startMin >= CLOSE_MINUTES) {
    return { code: -1, msg: '开始时间不在营业时段内' }
  }

  // 金额/时长/占格一律按服务端价目表计算
  const items = []
  for (const id of serviceIds) {
    const svc = SERVICES.find(s => s.id === id)
    if (!svc) return { code: -1, msg: '项目不存在：' + id }
    items.push({ id: svc.id, name: svc.name, price: svc.price, duration: svc.duration, slotCount: svc.slotCount })
  }
  const totalAmount = items.reduce((n, x) => n + x.price, 0)
  const totalDuration = items.reduce((n, x) => n + x.duration, 0)
  const totalSlotCount = items.reduce((n, x) => n + x.slotCount, 0)
  const endMin = startMin + totalSlotCount * SLOT_MINUTES
  if (endMin > CLOSE_MINUTES) return { code: -1, msg: '所选项目在当天营业时间内排不下' }

  // 档期冲突校验：同化妆师同日的活跃订单，占格区间不得重叠。
  // 注：化妆师「排班内才可约」由端上按排班过滤；排班表上云（方案第 3 步）后在此补校验。
  const existed = await db.collection('bookings')
    .where({ artistId: artistId, date: date })
    .get()
  const clash = existed.data.some(b => {
    if (ACTIVE_STATUSES.indexOf(b.status) < 0) return false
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
    deposit: DEPOSIT,
    depositStatus: 'unpaid',
    amount: totalAmount,
    balanceDue: Math.max(0, totalAmount - DEPOSIT),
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
