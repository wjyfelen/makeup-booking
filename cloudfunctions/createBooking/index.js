// 云函数：创建预约订单（上云方案 §云函数）
// 四项安全整改中的两项在此落地：
//   1. 订单号服务端生成，客户端不可指定
//   2. 金额/时长/占格按服务端价目表计算，不信任端上传参。
//      价目表权威源是云集合 services（老板可改），services-data.js 是它读不到时的安全网
// 调用：wx.cloud.callFunction({ name: 'createBooking', data: {
//   serviceIds, artistId, artistName, artistTitle, date, dateLabel, startTime, remark,
//   customerName, customerPhone } })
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

// ===== 时段规则（doc/金额与时段规则方案.md）=====
// 🔴 与端上 utils/amount.js 必须同源。云函数不能 require ../../utils，只能各写一份；
//    一致性由 test/lifecycle-test.js 测试76 的「云函数里有时段规则的同源实现」守着。
//
// 🔴 为什么服务端必须自己算：端上传来的任何金额字段一律不信。
//    否则顾客改一个参数就能把定金改成 0、把加价抹掉。

function ruleMinutes (hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim())
  if (!m) return -1
  const h = Number(m[1]); const mi = Number(m[2])
  if (h < 0 || h > 24 || mi < 0 || mi > 59) return -1
  return h * 60 + mi
}

/** 读涵涵配的时段规则。没配过 / 配坏了都退回「全天一档、定金 DEPOSIT、不加价」= 现有行为 */
async function loadTimeRules () {
  const fallback = { breakpoints: [], segments: [{ deposit: DEPOSIT, surcharge: 0 }] }
  try {
    const res = await db.collection('settings').doc('timeRules').get()
    const d = res && res.data
    if (!d || !Array.isArray(d.breakpoints) || !Array.isArray(d.segments)) return fallback
    // 段数必须比分割点恰好多一个，否则有时段算不出钱 —— 宁可退回默认，不能算错钱
    if (d.segments.length !== d.breakpoints.length + 1) return fallback
    return { breakpoints: d.breakpoints, segments: d.segments }
  } catch (e) {
    // 集合不存在 / 文档不存在都会抛 —— 涵涵还没配过，走默认
    return fallback
  }
}

/**
 * 按**订单开始时间**命中哪一段。左闭右开：分割点 09:00 那一单归后段
 * （涵涵说「9 点到 18 点定金 50」，9:00 整要收 50）。一单只命中一段，不叠加。
 */
function segmentOf (startTime, rules) {
  const t = ruleMinutes(startTime)
  const bps = rules.breakpoints || []
  const segs = rules.segments || [{ deposit: DEPOSIT, surcharge: 0 }]
  let idx = 0
  if (t >= 0) {
    for (let i = 0; i < bps.length; i++) {
      if (t >= ruleMinutes(bps[i])) idx = i + 1
    }
  }
  if (idx >= segs.length) idx = segs.length - 1
  const seg = segs[idx] || {}
  const dep = Number(seg.deposit); const sur = Number(seg.surcharge)
  return {
    from: idx === 0 ? '00:00' : bps[idx - 1],
    to: idx === bps.length ? '24:00' : bps[idx],
    deposit: (isFinite(dep) && dep >= 0) ? Math.round(dep) : DEPOSIT,
    surcharge: (isFinite(sur) && sur >= 0) ? Math.round(sur) : 0
  }
}

/** 算一单的完整明细。落到订单的 bill 字段作快照——之后改规则不影响已下的单 */
function computeBill (itemsSubtotal, startTime, rules) {
  const sub = Math.max(0, Math.round(Number(itemsSubtotal) || 0))
  const seg = segmentOf(startTime, rules)
  const total = sub + seg.surcharge
  // min(定金, 合计)：¥38 的卷发不收 ¥50 定金（2026-08-28 拍板，09-01 用户确认保留）
  const prepaid = Math.max(0, Math.min(seg.deposit, total))
  return {
    itemsSubtotal: sub,
    surcharge: seg.surcharge,
    surchargeNote: seg.surcharge > 0 ? (seg.from + '~' + seg.to + ' 加收 ¥' + seg.surcharge) : '',
    total: total,
    prepaid: prepaid,
    balanceDue: total - prepaid,
    depositRule: seg.deposit,
    ruleSegment: seg.from + '-' + seg.to,
    noPrepay: prepaid === 0,
    fullPrepay: prepaid > 0 && prepaid >= total
  }
}
const SLOT_MINUTES = 30
// 开工时刻的步进（分钟）。30 → 只能整点/半点；15 → 可以 10:15 开工。
// 🔴 与端上 config.js booking.startStepMinutes 同口径，由单测守护
const START_STEP_MINUTES = Number(process.env.START_STEP_MINUTES) || 15

/**
 * 一张订单占多少分钟。
 * 🔴 优先真实时长；老订单（2026-09-20 之前）没存 totalDuration 时回退到格数×30，
 *    这样不刷历史数据也能把档期算对。
 */
function bookedMinutes(b) {
  const d = Number(b && b.totalDuration)
  if (d > 0) return d
  return (Number(b && b.totalSlotCount) || 1) * SLOT_MINUTES
}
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
  const { serviceIds, artistId, artistName, artistTitle, date, dateLabel, startTime, remark, customerName, customerPhone } = event || {}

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
  // 🔴 2026-09-20「任意分钟」：开工时刻不再必须是 30 的倍数。
  //    只要求落在步进上（默认 15 分钟，START_STEP_MINUTES 可调）——
  //    完全不限会让「10:07 开工」这种进库，排班/对账都没法看。
  if (isNaN(startMin) || startMin % START_STEP_MINUTES !== 0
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
  // 🔴 占用区间 = 真实总时长，不再是 ceil 到 30 分钟的格数（2026-09-20「任意分钟」）。
  //    totalSlotCount 仍然存，但只作历史快照，不再参与任何判断。
  const endMin = startMin + totalDuration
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
      // 🔴 读失败要和「查到但为空」区分开。原来两种都返回 { data: [] }，
      //    于是「没排过班的人」和「排班表挂了」走同一条路 —— 都被当成
      //    「跳过排班校验」，等于谁都能约（2026-09-04 实测：artistId=999
      //    这个压根不存在的化妆师能成功下单）。
      console.log('排班表不可读，跳过排班校验:', e.errCode || e.message)
      return { data: [], failed: true }
    }
  }
  // 🔴 先确认这位化妆师真的存在。原来只校验 artistId 是正整数（第 177 行），
  //    不存在的人一样能下单 —— 那单没人做，而且改派/筛选都会出问题。
  //    「存在性 ≠ 有效性」：参数格式对不代表这个人在。
  const readArtist = async () => {
    try {
      const r = await db.collection('artists').where({ artistId: artistId }).limit(1).get()
      return { rows: r.data, failed: false }
    } catch (e) {
      // 集合不存在（首次使用还没导入）时不能把全店拦死，退回静态名单兜底
      console.log('化妆师表不可读:', e.errCode || e.message)
      return { rows: [], failed: true }
    }
  }
  const [schedDoc, existed, artistDoc] = await Promise.all([
    readSchedule(),
    fetchAll(db.collection('bookings').where({ artistId: artistId, date: date })),
    readArtist()
  ])

  if (!artistDoc.failed) {
    const a = artistDoc.rows[0]
    if (!a) return { code: -1, msg: '这位化妆师不存在，请重新选择' }
    if (a.active === false) return { code: -1, msg: '这位化妆师已停用，请选别人' }
  }

  // 排班校验：读失败才跳过；查到但为空说明**她没排过班**，该拦
  if (schedDoc.failed) {
    // 容错：排班表整个读不到时不拦，否则一次故障就让全店下不了单
  } else if (schedDoc.data.length === 0) {
    return { code: -1, msg: '该化妆师还没有排班，请选别人或联系店里' }
  } else {
    const weekday = new Date(dayStart.getTime() + 8 * 3600000).getUTCDay()
    const daySlots = (schedDoc.data[0].week || {})[String(weekday)] || []
    // 🔴 开工时刻可能落在格中间（10:15），所以要从**它所在那一格的起点**开始扫，
    //    扫到结束时刻压到的最后一格为止 —— 直接 m=startMin 步进 30 会漏掉尾格。
    const firstSlot = Math.floor(startMin / SLOT_MINUTES) * SLOT_MINUTES
    for (let m = firstSlot; m < endMin; m += SLOT_MINUTES) {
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
    const e = s + bookedMinutes(b)
    return startMin < e && s < endMin
  })
  if (clash) return { code: -1, msg: '该时段刚被约走，请重新选择' }

  const now = new Date()

  // 🔴 服务端自己算金额。端上传来的任何金额字段一律不采信。
  const rules = await loadTimeRules()
  const bill = computeBill(totalAmount, minutesToSlot(startMin), rules)

  const order = {
    id: 'BK' + now.getTime() + String(Math.floor(Math.random() * 900) + 100),
    _openid: OPENID,
    services: items,
    totalAmount: totalAmount,
    totalDuration: totalDuration,
    totalSlotCount: totalSlotCount,
    artistId: artistId,
    // 🔴 名字从服务端取，端上传的只兜底：顾客那边的化妆师列表可能是旧缓存，
    //    传来的名字和 artistId 对不上，订单卡上就显示成了另一个人。
    artistName: String((artistDoc.rows[0] && artistDoc.rows[0].name) || artistName || '').slice(0, 20),
    artistTitle: String((artistDoc.rows[0] && artistDoc.rows[0].title) || artistTitle || '').slice(0, 20),
    date: date,
    dateLabel: String(dateLabel || ''),
    startTime: minutesToSlot(startMin),
    endTime: minutesToSlot(endMin),
    remark: String(remark || '').slice(0, 200),
    // 顾客怎么称呼。老板订单页要靠它认人——只存 _openid 的话，
    // 一屏订单全是「化妆师：涵涵」，她根本不知道哪张是谁的（2026-08-30 用户报障）。
    // 选填：不能因为没填称呼就把生意拦下来。
    customerName: String(customerName || '').trim().slice(0, 20),
    // 手机号。选填（不能因为没填就把生意拦下来），但填了必须是有效的大陆号码
    // —— 存个错号比不存更坏：涵涵以为能联系上，真要改时间时才发现打不通。
    // 🔴 个人信息：不进日志、不返给别人。数据隔离靠 listBookings 的角色三档
    //    （老板看全表 / 化妆师只看指派给自己的 / 顾客只看自己的），
    //    手机号跟着订单走，不需要单独再过滤一层。
    customerPhone: (function (v) {
      const d = String(v || '').replace(/\D/g, '')
      return /^1[3-9]\d{9}$/.test(d) ? d : ''
    })(customerPhone),
    // 顶层这几个字段是**旧口径**，保留不动：utils/util.js:125、utils/refund.js:37,49
    // 都在读它们。由本函数保证与 bill 同值（单测守护），不要另算一遍。
    deposit: bill.prepaid,
    depositStatus: bill.noPrepay ? 'none' : 'unpaid',
    amount: bill.total,
    balanceDue: bill.balanceDue,
    // 金额明细快照。改规则、改价都不影响已下的单（与「改价只影响新单」同源）
    bill: bill,
    // 收款流水。「付尾款」就是往这里加一笔；到店给现金由涵涵登记，也进这里。
    // 一单一份账，不管钱从线上还是线下进来。
    payments: [],
    refundRecord: null,
    cancelBy: null,
    cancelReason: null,
    // 🔴 免定金的单直接进「待确认」，跳过「待支付」。
    //    否则会被 listBookings 的 3 分钟超时清理误杀（那条判据只看 status==='unpaid'），
    //    顾客约上 3 分钟后单就没了，理由还写着「超过 3 分钟未支付定金」。
    status: bill.noPrepay ? 'pending' : 'unpaid',
    payMode: null,             // 支付时由 updateBooking 记录 simulate/cloud，退款据此走模拟或真退
    createdAt: now.toISOString()
  }
  await db.collection('bookings').add({ data: order })
  return { code: 0, order: order }
}
