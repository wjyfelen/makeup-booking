// 云函数：订单状态流转（上云方案 §云函数）
// 四项安全整改之一在此落地：退款资格（距开始 ≥2 小时）用服务端时间判定，
// 端上时间只做展示，改手机时间无法绕过。
// 状态机与端上 app.js 同口径：unpaid → pending → confirmed → completed / cancelled。
// 钱的顺序不变：先退款成功、再落「已取消」（退款走已有 refund 云函数）。
// 调用：wx.cloud.callFunction({ name: 'updateBooking', data: { id, action, reason } })
//   action: 'payBalance'    顾客本人，在小程序里付尾款（金额由服务端算，端上传的不采信）
//   action: 'settleBalance' 仅老板，登记到店收的钱（现金/转账/抹零免收）
//   action: 'pay'      顾客本人，unpaid → pending（真实支付场景由 payCallback 置 paid，
//                      此动作供 simulate 收款模式在云数据下同步状态）
//           'accept'   老板，pending → confirmed
//           'complete' 本人或老板，confirmed → completed
//           'cancel'   本人或老板；服务端时间判退款资格，规则内先退款再取消
//           'reassign' 老板，换化妆师（只换人不动时间）；校验新化妆师排班与档期
//           'reschedule' 本人或老板，改时间（不换人）；临期<2h 只有老板能改
//           'arrived'  老板或**本单化妆师**，标记顾客已到店（状态不变）
//           'refund'   老板手动退定金：已取消且 unrefunded，不受 2 小时规则限制
// 返回：{ code: 0, order } | { code: -1, msg }
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

// ===== 订阅消息 =====
// 模板 ID 与字段编号来自 mp.weixin.qq.com「我的模板」（2026-08-28 经
// subscribeMessage.getTemplateList 实拉核对，非人工抄录）：
//
//   新订单提醒 → 店长  Ty2X-qPcz...
//     character_string1 订单号 | thing2 商品信息 | thing8 姓名 | time11 预约时间 | thing12 预约店铺
//   预约提醒（确认）→ 顾客  DpsmSvot...
//     thing31 客户姓名 | time2 预约时间 | thing7 预约项目 | phrase11 预约状态 | thing18 预约老师
//
// 🔴 云调用必须在云函数 config.json 声明 permissions.openapi（否则报 -604101，
//    权限有 10 分钟缓存）——本函数已声明 subscribeMessage.send。
// 环境变量可覆盖模板 ID（换模板不必改代码）。
const TMPL_NEW_ORDER = process.env.TMPL_NEW_ORDER || 'Ty2X-qPczxu2ZuQdhTPKoP7Ga2cGBAkfstnkjNIACw0'
const TMPL_CONFIRM = process.env.TMPL_CONFIRM || 'DpsmSvotOqW1DjxSQWmdHFfxmT9X6weizkRrSWiwfmw'
// PRD §3.15.1 剩下 7 条。🔴 **默认空**：还没在公众平台申请的，sendNotify 会直接跳过，
//    不报错也不影响订单流转。申请完把 template_id 配成环境变量即可，不用改代码。
//    与 config.js subscribeTmpl 一一对应（端上靠那份决定请求哪些授权）。
const TMPL_REFUND = process.env.TMPL_REFUND || ''              // 取消与退款结果 → 顾客
const TMPL_EXPIRED = process.env.TMPL_EXPIRED || ''            // 支付超时取消 → 顾客
const TMPL_REASSIGNED = process.env.TMPL_REASSIGNED || ''      // 化妆师已调整 → 顾客
const TMPL_BOSS_RESCHEDULED = process.env.TMPL_BOSS_RESCHEDULED || ''  // 订单已改约 → 老板
const TMPL_ARTIST_ASSIGNED = process.env.TMPL_ARTIST_ASSIGNED || ''    // 新订单指派给我 → 化妆师
const TMPL_ARTIST_CHANGED = process.env.TMPL_ARTIST_CHANGED || ''      // 我的订单有变动 → 化妆师
// 正式发布后改 'formal'；体验版/开发版分别 'trial' / 'developer'
const MP_STATE = process.env.MP_STATE || 'trial'
const SHOP_NAME = '拾妆'
// 🔴 店长接单是**必经步骤**（2026-08-28 用户确认保留）：
// 系统只知道排班表，不知道店长临时有事、身体不适或不想接这个妆；
// 「已确认」必须由店长的真实动作产生，不能因为收了钱就默认接受
// （否则责任反转：变成她必须主动取消退款）。
// 环境变量 AUTO_CONFIRM=1 才开启支付即确认，默认关闭。
const AUTO_CONFIRM = process.env.AUTO_CONFIRM === '1'

// thing 类型限 20 字符、phrase 限 5 个汉字，超长会被微信判参数错误（47003）
// ===== 改派用的校验（口径与 createBooking 保持一致，改一处要同步另一处）=====
const SLOT_MINUTES = 30
// 开工时刻步进（分钟）。🔴 与 createBooking / config.js booking.startStepMinutes 同口径
const START_STEP_MINUTES = Number(process.env.START_STEP_MINUTES) || 15

/**
 * 一张订单占多少分钟。🔴 与 cloudfunctions/createBooking/index.js 的同名函数逐字一致。
 * 老订单（2026-09-20 之前）没存 totalDuration，回退到格数×30，不用刷历史数据。
 */
function bookedMinutes(b) {
  const d = Number(b && b.totalDuration)
  if (d > 0) return d
  return (Number(b && b.totalSlotCount) || 1) * SLOT_MINUTES
}
const UNPAID_EXPIRE_MINUTES = 3
// 占用档期的订单状态。🔴 必须与 cloudfunctions/createBooking/index.js 的
// ACTIVE_STATUSES 逐字一致——云函数独立打包没法共享模块，靠测试守护断言盯着
const ACTIVE_STATUSES = ['unpaid', 'pending', 'confirmed']

function slotToMinutes(t) {
  const parts = String(t || '').split(':')
  const h = parseInt(parts[0], 10)
  const m = parseInt(parts[1] || '0', 10)
  if (isNaN(h)) return NaN
  return h * 60 + (isNaN(m) ? 0 : m)
}

function minutesToSlot(m) {
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0')
}

const OPEN_MINUTES = 0            // 00:00（全时段开放，可约与否由排班决定）
const CLOSE_MINUTES = 24 * 60     // 24:00（最后一格 23:30 的结束时刻）
const FUTURE_DAYS = 14            // 可约未来 N 天（含今天）
const DEADLINE_HOURS = 2          // 临期界线，与 config.js 的 deposit.cancelDeadlineHours 一致

/**
 * 改约的日期与时段校验。口径与 createBooking 一致（那边是下单时校验，这边是改约时）。
 * @returns {string|null} 不通过时返回给用户看的话
 */
function checkDateTime(date, startTime, durationMin) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '日期格式不对'
  const dayStart = new Date(date + 'T00:00:00+08:00')
  if (isNaN(dayStart.getTime())) return '日期不存在'
  const todayStart = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00+08:00')
  const diffDays = Math.round((dayStart.getTime() - todayStart.getTime()) / 86400000)
  if (diffDays < 0) return '不能改到过去的日期'
  if (diffDays >= FUTURE_DAYS) return '只能改到未来 ' + FUTURE_DAYS + ' 天内的日期'

  const startMin = slotToMinutes(startTime)
  // 🔴 2026-09-20「任意分钟」：开工时刻按步进校验，不再要求整 30 分
  if (isNaN(startMin) || startMin % START_STEP_MINUTES !== 0
      || startMin < OPEN_MINUTES || startMin >= CLOSE_MINUTES) {
    return '时间不是有效的可约时段'
  }
  if (startMin + (Number(durationMin) || SLOT_MINUTES) > CLOSE_MINUTES) {
    return '所选项目在当天时间内排不下'
  }
  return null
}

/**
 * 查这个 openid 绑的是哪位化妆师（users 集合 role='artist'）。
 * 🔴 化妆师的写权限只有三项（PRD §2.5）：请假、标记到店、标记完成。
 *    其余（接单/拒单/退款/改派/改约/标未到店）一律只有店长——
 *    尤其「标未到店」涉及定金归属，是店长的判定，不能让化妆师自己决定顾客的钱。
 * @returns {number} 绑定的 artistId；没绑返回 0
 */
async function artistIdOf(openid) {
  try {
    const res = await db.collection('users').where({ openid: openid, role: 'artist' }).get()
    if (res.data.length === 0) return 0
    return Number(res.data[0].artistId) || 0
  } catch (e) {
    return 0
  }
}

/** 分页读全（单次 get 上限 100 条，同人同日历史单够多时会漏检） */
async function fetchAllDocs(query) {
  const out = []
  for (let skip = 0; ; skip += 100) {
    const res = await query.skip(skip).limit(100).get()
    out.push(...res.data)
    if (res.data.length < 100) break
  }
  return out
}

/**
 * 改派前的两道校验：新化妆师那天有没有排班、该时段有没有被占。
 * 🔴 排班读不到一律降级为「未配置排班」跳过那道校验——
 *    加固项不能让改派整条路不可用（createBooking 踩过：集合没建直接抛 -502005）。
 * @returns {'no_schedule'|'occupied'|string|null} 不通过时返回**原因码**，通过返回 null。
 *   🔴 返回原因码而不是现成文案：改派和改约共用这个函数，各自的话术不一样
 *   （2026-08-30 真机实测踩到：改约复用改派文案，弹出「这个时段 TA 这个时段已经被约走了，改派不了」）
 */
/** 按 artistId 读化妆师。读不到（集合不存在 / 无此人）返回 null */
async function artistOf (artistId) {
  try {
    const r = await db.collection('artists').where({ artistId: Number(artistId) }).limit(1).get()
    return r.data[0] || null
  } catch (e) {
    console.log('化妆师表不可读:', e.errCode || e.message)
    return null
  }
}

async function checkArtistFree(artistId, order) {
  const startMin = slotToMinutes(order.startTime)
  const endMin = startMin + bookedMinutes(order)
  if (isNaN(startMin)) return 'bad_time'

  const readSchedule = async () => {
    try {
      return await db.collection('schedules').where({ artistId: artistId }).get()
    } catch (e) {
      // 🔴 读失败要和「查到但为空」区分开 —— 见 createBooking 里同一处注释。
      //    混在一起会让「没排过班的人」和「不存在的人」都通过改派校验。
      console.log('排班表不可读，跳过排班校验:', e.errCode || e.message)
      return { data: [], failed: true }
    }
  }
  /** 这位化妆师存在且在职吗。不存在就没什么可校验的，直接拒 */
  const readArtist = async () => {
    try {
      const r = await db.collection('artists').where({ artistId: artistId }).limit(1).get()
      return { rows: r.data, failed: false }
    } catch (e) {
      console.log('化妆师表不可读:', e.errCode || e.message)
      return { rows: [], failed: true }
    }
  }
  const readBookings = async () => {
    try {
      return await fetchAllDocs(db.collection('bookings').where({ artistId: artistId, date: order.date }))
    } catch (e) {
      console.log('订单表读取失败:', e.errCode || e.message)
      return []
    }
  }
  const [schedDoc, existed, artistDoc] = await Promise.all([readSchedule(), readBookings(), readArtist()])

  // 🔴 2026-09-04 实测：改派给 artistId=999（不存在）竟然通过。
  //    根因是下面那句原来写的是 `if (schedDoc.data.length > 0)` ——
  //    没排班记录就整段跳过，于是判定「有空」。
  if (!artistDoc.failed) {
    if (!artistDoc.rows[0]) return 'no_artist'
    if (artistDoc.rows[0].active === false) return 'inactive'
  }

  // ① 新化妆师那天的排班要放得下。
  //    读失败才跳过；查到但为空说明她没排过班，该拦
  if (schedDoc.failed) {
    // 容错：排班表整个读不到时不拦
  } else if (schedDoc.data.length === 0) {
    return 'no_schedule'
  } else {
    const dayStart = new Date(order.date + 'T00:00:00+08:00')
    const weekday = new Date(dayStart.getTime() + 8 * 3600000).getUTCDay()
    const daySlots = (schedDoc.data[0].week || {})[String(weekday)] || []
    // 🔴 开工时刻可能落在格中间，要从它所在那一格的起点开始扫（同 createBooking）
    const firstSlot = Math.floor(startMin / SLOT_MINUTES) * SLOT_MINUTES
    for (let m = firstSlot; m < endMin; m += SLOT_MINUTES) {
      if (daySlots.indexOf(minutesToSlot(m)) < 0) return 'no_schedule'
    }
  }

  // ② 新化妆师该时段不能已经有别的活跃单
  const nowMs = Date.now()
  const clash = existed.some((b) => {
    if (b.id === order.id) return false                     // 自己不算
    if (ACTIVE_STATUSES.indexOf(b.status) < 0) return false  // 已取消/完成/未到店不占档期
    if (b.status === 'unpaid' && b.depositStatus !== 'paid') {
      const created = new Date(b.createdAt).getTime()
      if (created > 0 && nowMs - created >= UNPAID_EXPIRE_MINUTES * 60000) return false
    }
    const s = slotToMinutes(b.startTime)
    const e = s + bookedMinutes(b)
    return startMin < e && s < endMin
  })
  if (clash) return 'occupied'
  return null
}

function clip(str, n) {
  const v = String(str || '')
  return v.length > n ? v.slice(0, n - 1) + '…' : v
}

/** 订单里的项目名拼成一串，如「日常淡妆+修眉」 */
function servicesText(order) {
  const list = (order.services || []).map(x => x.name).filter(Boolean)
  return list.length ? list.join('+') : '美妆服务'
}

/** 状态码 → 顾客看得懂的短语（phrase 限 5 汉字） */
function statusPhrase(status) {
  const map = { unpaid: '待支付', pending: '待确认', confirmed: '已确认', completed: '已完成', cancelled: '已取消' }
  return map[status] || '已更新'
}

/** 新订单提醒（→ 店长）字段 */
function dataNewOrder(order) {
  return {
    character_string1: { value: clip(order.id, 32) },
    thing2: { value: clip(servicesText(order), 20) },
    thing8: { value: clip(order.artistName || '顾客', 20) },
    time11: { value: order.date + ' ' + order.startTime },
    thing12: { value: SHOP_NAME }
  }
}

/** 预约提醒/确认（→ 顾客）字段 */
function dataConfirm(order) {
  return {
    thing31: { value: clip(order.customerName || '您', 20) },
    time2: { value: order.date + ' ' + order.startTime },
    thing7: { value: clip(servicesText(order), 20) },
    phrase11: { value: statusPhrase(order.status) },
    thing18: { value: clip(order.artistName || SHOP_NAME, 20) }
  }
}

/**
 * ===== PRD §3.15.1 剩下 7 条的字段 =====
 *
 * 🔴 字段名（thing3 / amount5 / time2 …）由**申请到的模板决定**，不是我定的。
 *    下面这些是按 PRD 的「内容要点」拟的，申请模板时要照着选同名字段；
 *    对不上的话微信报 47003（参数不符合模板规则），sendNotify 会记日志跳过。
 *    模板申请清单见 doc/订阅消息模板清单.md。
 */

/** ③ 取消与退款结果 → 顾客。涉资金，必须写清退了多少 */
function dataRefund (order, refundText) {
  return {
    character_string1: { value: clip(order.id, 32) },
    thing2: { value: clip(servicesText(order), 20) },
    time3: { value: order.date + ' ' + order.startTime },
    amount4: { value: String(Number(order.deposit) || 0) + '元' },
    thing5: { value: clip(refundText || '已取消', 20) }
  }
}

/** ② 支付超时取消 → 顾客 */
function dataExpired (order, minutes) {
  return {
    character_string1: { value: clip(order.id, 32) },
    thing2: { value: clip(servicesText(order), 20) },
    time3: { value: order.date + ' ' + order.startTime },
    thing4: { value: clip('超过 ' + minutes + ' 分钟未付定金，档期已释放', 20) }
  }
}

/** ⑤ 化妆师已调整 → 顾客。要写明「时间金额都不变」，否则她以为整单变了 */
function dataReassigned (order, fromName) {
  return {
    character_string1: { value: clip(order.id, 32) },
    thing2: { value: clip(fromName || '原化妆师', 20) },
    thing3: { value: clip(order.artistName || '新化妆师', 20) },
    time4: { value: order.date + ' ' + order.startTime },
    thing5: { value: clip('时间与金额不变', 20) }
  }
}

/** ⑦ 订单已改约 → 老板。她要知道旧时间，否则按旧时间排了人力 */
function dataBossRescheduled (order, fromText) {
  return {
    character_string1: { value: clip(order.id, 32) },
    thing2: { value: clip(order.customerName || '顾客', 20) },
    time3: { value: clip(fromText || '原时间', 20) },
    time4: { value: order.date + ' ' + order.startTime },
    thing5: { value: clip(order.artistName || SHOP_NAME, 20) }
  }
}

/** ⑧ 新订单指派给我 → 化妆师。带顾客联系方式，她要能联系上人 */
function dataArtistAssigned (order) {
  return {
    time1: { value: order.date + ' ' + order.startTime + '~' + (order.endTime || '') },
    thing2: { value: clip(servicesText(order), 20) },
    thing3: { value: clip(order.customerName || '顾客', 20) },
    phone_number4: { value: clip(order.customerPhone || '未留', 17) },
    thing5: { value: clip(order.remark || '无', 20) }
  }
}

/** ⑨ 我的订单有变动 → 化妆师 */
function dataArtistChanged (order, changeText) {
  return {
    time1: { value: order.date + ' ' + order.startTime },
    thing2: { value: clip(servicesText(order), 20) },
    thing3: { value: clip(changeText || '有变动', 20) },
    thing4: { value: clip(order.customerName || '顾客', 20) }
  }
}

/**
 * 这一单的化妆师绑了哪个微信。没绑返回 ''（发不出去，但订单照常）。
 * 🔴 绑定关系是化妆师视图的唯一事实来源（cloudfunctions/staff），这里只读不猜。
 */
async function artistOpenid (artistId) {
  const id = Number(artistId)
  if (!id) return ''
  try {
    const r = await db.collection('users').where({ role: 'artist', artistId: id }).limit(1).get()
    return (r.data[0] && r.data[0].openid) || ''
  } catch (e) {
    return ''
  }
}

/**
 * 发订阅消息。失败只记日志不抛错——通知发不出去不能影响订单流转
 * （常见：43101 用户没授权/次数用尽、47003 字段格式不符，都属预期内）。
 */
async function sendNotify(templateId, toOpenid, data) {
  // 🔴 模板还没申请（空串）就直接跳过：省掉一次注定失败的云调用，
  //    也让「哪些通知还没上线」在日志里看得见（下面那行 log）。
  if (!templateId) {
    console.log('模板未配置，跳过通知（不影响订单）')
    return
  }
  if (!toOpenid) return
  try {
    await cloud.openapi.subscribeMessage.send({
      touser: toOpenid,
      templateId: templateId,
      page: 'pages/orders/orders',
      data: data,
      miniprogramState: MP_STATE
    })
  } catch (e) {
    console.log('订阅消息未发出（不影响订单）:', templateId, e.errCode || e.errMsg || e.message)
  }
}

async function bossOpenids() {
  const out = []
  for (let i = 0; i < 10; i++) {   // 分页兜底，店长数量远小于 100
    const res = await db.collection('users').where({ role: 'boss' }).skip(i * 100).limit(100).get()
    // 业务字段 openid 优先，兼容历史 _openid 记录；去重防同一人两条记录收到两条通知
    out.push(...res.data.map(d => d.openid || d._openid).filter(Boolean))
    if (res.data.length < 100) break
  }
  return out.filter((v, i, a) => a.indexOf(v) === i)
}

// 与 config.js deposit.cancelDeadlineHours 一致；由单测守护
const CANCEL_DEADLINE_HOURS = 2

/**
 * 角色判定：优先业务字段 `openid`（管理端/云函数可设），兼容历史 `_openid` 记录。
 * 🔴 不能只看 `_openid`：客户端写入时它一律被系统设为调用者，
 * 且控制台/云函数创建的记录不带 `_openid` —— 那样就永远无法代他人授权
 * （2026-08-28 给涵涵加店长时实测踩到）。
 */
async function isBoss(openid) {
  const byField = await db.collection('users').where({ openid: openid, role: 'boss' }).get()
  if (byField.data.length > 0) return true
  const legacy = await db.collection('users').where({ _openid: openid, role: 'boss' }).get()
  return legacy.data.length > 0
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

// ===== 收款流水（doc/金额与时段规则方案.md）=====
// 用户 2026-09-01：「200 元定金 50，之后付款 150 要在一个订单上，记清楚明细」。
// 一单一份账：顾客线上付的、到店给的现金、抹零免收的，全进 order.payments。
//
// 🔴 与端上 utils/amount.js 同源（云函数不能 require ../../utils），单测守着两处一致。

const DEPOSIT_FALLBACK = 50   // 老单没 bill 时兜底用，与 config.js deposit.amount 一致

/** 老订单没有 bill 字段（本功能上线前下的单），从既有字段现推一份。不回写老数据 */
function billOf (order) {
  if (order && order.bill && typeof order.bill === 'object') return order.bill
  const total = Math.max(0, Math.round(Number(order && (order.amount || order.totalAmount)) || 0))
  let prepaid = Number(order && order.deposit)
  if (!isFinite(prepaid) || prepaid < 0) prepaid = Math.min(DEPOSIT_FALLBACK, total)
  if (prepaid > total) prepaid = total
  return {
    itemsSubtotal: total, surcharge: 0, surchargeNote: '', total: total,
    prepaid: prepaid, balanceDue: total - prepaid,
    depositRule: prepaid, ruleSegment: '',
    noPrepay: prepaid === 0, fullPrepay: prepaid > 0 && prepaid >= total,
    legacy: true
  }
}

/** 这单收了几笔、还差多少。免收（waived）单独记——合进已收会让营收虚高 */
function settlementOf (order) {
  const bill = billOf(order)
  const list = Array.isArray(order && order.payments) ? order.payments : []
  let paid = 0; let waived = 0
  for (const p of list) {
    const v = Number(p && p.amount) || 0
    if (v <= 0) continue
    if (p.method === 'waived') waived += v
    else paid += v
  }
  const settled = paid + waived
  return {
    total: bill.total, paid: paid, waived: waived, settled: settled,
    due: Math.max(0, bill.total - settled),
    isSettled: settled >= bill.total,
    overpaid: Math.max(0, settled - bill.total)
  }
}

/**
 * 往流水里追加一笔，返回**整个新数组**。
 * 🔴 必须整体替换（配合 _.set）：云数据库对数组同样是合并语义，
 *    直接传数组会出现「按下标合并」的诡异结果（refundRecord 那处踩过同类坑）。
 */
function appendPayment (order, entry) {
  const list = Array.isArray(order && order.payments) ? order.payments.slice() : []
  list.push(entry)
  return list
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
  // 🔴 这单是不是指派给我的。artistId 从服务端绑定关系取，**不接受端上传参**——
  //    否则任何顾客传个 artistId 就能标记别人的单（PRD §2.5：数据隔离在服务端完成）。
  const myArtistId = boss ? 0 : await artistIdOf(OPENID)
  const isMyOrder = myArtistId > 0 && Number(order.artistId) === myArtistId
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
    // 🔴 定金也要进流水。不记的话订单上「已收 ¥50」无据可查，
    //    涵涵看到的就只有一个 depositStatus，对不出这单一共收了多少。
    patch.payments = appendPayment(order, {
      amount: billOf(order).prepaid,
      method: event.payMode === 'cloud' ? 'wechat' : 'simulate',
      type: 'deposit',
      by: 'customer',
      at: new Date().toISOString()
    })
    // 记录收款方式，退款按它决定真退还是模拟退（只认两个枚举值）
    patch.payMode = event.payMode === 'cloud' ? 'cloud' : 'simulate'
    // 默认不自动确认：支付后进入「待确认」，等店长接单（见 AUTO_CONFIRM 注释）
    if (AUTO_CONFIRM) patch.status = 'confirmed'

    // 通知**并行**发送：原来 for + await 串行，2 个店长就是 2×~700ms，
    // 全部算在用户点「支付」后的等待里（实测支付 2955ms vs 取消 509ms，差距就在这）。
    const notifyOrder = Object.assign({}, order, patch)
    const bosses = await bossOpenids()
    const jobs = bosses.map(openid => sendNotify(TMPL_NEW_ORDER, openid, dataNewOrder(notifyOrder)))
    // 自动确认时，顾客那条「预约已确认」也一并并行发出
    if (AUTO_CONFIRM) jobs.push(sendNotify(TMPL_CONFIRM, order._openid, dataConfirm(notifyOrder)))
    await Promise.all(jobs)

  } else if (action === 'abandon') {
    // 放弃支付：把这条「支付窗口期的占位单」直接删除，档期立刻释放。
    // 口径（2026-08-28 用户拍板「必须交钱才能占用档期」）：
    //   未付款的下单尝试不是业务事件（没承诺、没资金），不留痕，避免污染订单列表；
    //   而「超时未付」由服务端置 cancelled 保留（那是顾客下过单又走掉，是有价值的记录）。
    if (!owner) return { code: -1, msg: '只能放弃自己的订单' }
    if (order.depositStatus === 'paid') return { code: -1, msg: '已支付的订单请走取消流程' }
    if (order.status !== 'unpaid') return { code: -1, msg: '该订单不在待支付状态' }
    await db.collection('bookings').doc(order._id).remove()
    return { code: 0, abandoned: true }

  } else if (action === 'accept') {
    if (!boss) return { code: -1, msg: '仅老板可接单' }
    if (order.status !== 'pending') return { code: -1, msg: '仅待确认订单可接单' }
    patch.status = 'confirmed'
    // ① 预约确认 → 顾客（AUTO_CONFIRM 开启时正常流程走不到这里，
    //    保留是为了兼容历史待确认单与手动接单模式）
    // ⑧ 新订单指派给我 → 化妆师。🔴 挂在**接单**而不是下单：
    //    下单时还没确认，通知了她可能白准备；接单才是「这活儿定了」。
    {
      const after = Object.assign({}, order, patch)
      const aid = await artistOpenid(order.artistId)
      const jobs = [sendNotify(TMPL_CONFIRM, order._openid, dataConfirm(after))]
      if (aid) jobs.push(sendNotify(TMPL_ARTIST_ASSIGNED, aid, dataArtistAssigned(after)))
      await Promise.all(jobs)
    }

  } else if (action === 'complete') {
    // 顾客本人、店长、**或这单的化妆师**都能标完成（PRD §2.5 的三项写权限之一）
    if (!owner && !boss && !isMyOrder) return { code: -1, msg: '无权操作该订单' }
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

    // ③ 退款结果 → 顾客（涉资金，她要凭据）；⑨ 档期释放 → 化妆师（否则她白等）
    {
      const after = Object.assign({}, order, patch)
      const refundText = patch.depositStatus === 'refunded'
        ? '定金 ¥' + (Number(order.deposit) || 0) + ' 已全额退还'
        : (patch.depositStatus === 'unrefunded' ? '临期取消，定金不退' : '本单未收定金，无需退款')
      const aid = await artistOpenid(order.artistId)
      await Promise.all([
        sendNotify(TMPL_REFUND, order._openid, dataRefund(after, refundText)),
        aid ? sendNotify(TMPL_ARTIST_CHANGED, aid, dataArtistChanged(after, '这单取消了')) : null
      ].filter(Boolean))
    }

  } else if (action === 'reschedule') {
    // 改约：只改时间，不换人（换人走改派）。定金不动，还是同一单。
    if (!owner && !boss) return { code: -1, msg: '无权操作该订单' }
    if (['pending', 'confirmed'].indexOf(order.status) < 0) {
      return { code: -1, msg: '仅待确认或已确认的订单可改约' }
    }

    // 🔴 临期规则（2026-08-30 用户拍板 C）：距**原**预约开始不足 2 小时，只有老板能改。
    //    不设这道限制的话，顾客可以「临期改约到明天」来绕开「临期取消定金不退」——
    //    改约就成了退定金的后门。老板改是主动调度，不受此限。
    if (!boss) {
      const startAt = new Date((order.date || '') + 'T' + (order.startTime || '00:00') + ':00+08:00')
      const hoursLeft = (startAt.getTime() - Date.now()) / 3600000
      if (!(hoursLeft >= DEADLINE_HOURS)) {
        return { code: -1, msg: '距离预约开始不足 ' + DEADLINE_HOURS + ' 小时，改约请联系店家' }
      }
    }

    const newDate = String(event.date || '')
    const newStart = String(event.startTime || '')
    const err = checkDateTime(newDate, newStart, bookedMinutes(order))
    if (err) return { code: -1, msg: err }

    // 新时段对**原化妆师**要可用（改约不换人）；排除这一单自己
    const why = await checkArtistFree(Number(order.artistId), {
      id: order.id, date: newDate, startTime: newStart,
      // 🔴 totalDuration 必须一起传：checkArtistFree 优先按它算占用区间，
      //    漏传就退回格数口径，改约会按 ceil 后的时长占档期
      totalDuration: order.totalDuration, totalSlotCount: order.totalSlotCount
    })
    if (why) {
      return { code: -1, msg: {
        no_schedule: '这个时段化妆师没有排班，换一个时间试试',
        occupied: '这个时段已经被约走了，换一个时间试试',
        bad_time: '时间参数异常'
      }[why] || '这个时段约不了' }
    }

    const startMin = slotToMinutes(newStart)
    patch.date = newDate
    patch.dateLabel = event.dateLabel ? String(event.dateLabel).slice(0, 20) : newDate
    patch.startTime = newStart
    patch.endTime = minutesToSlot(startMin + (Number(order.totalSlotCount) || 1) * SLOT_MINUTES)
    patch.rescheduledFrom = (order.date || '') + ' ' + (order.startTime || '')
    patch.rescheduledBy = OPENID
    patch.rescheduledAt = new Date().toISOString()
    // 🔴 顾客改「已确认」的单要退回待接单——换了时间等于新的约，
    //    涵涵得重新看那天有没有空（用户拍板 B）。老板自己改的不用，她改就等于她确认了。
    if (!boss && order.status === 'confirmed') patch.status = 'pending'

    // ⑦ 改约 → 老板（她要知道旧时间，否则按旧时间排了人力）
    // ⑨ 改约 → 化妆师（不换人也要告诉她新时间，否则按旧时段到场）
    {
      const after = Object.assign({}, order, patch)
      const fromText = patch.rescheduledFrom
      const aid = await artistOpenid(order.artistId)
      const jobs = []
      // 顾客自己改的才通知老板；老板自己改的不用通知她自己
      if (!boss) {
        const bosses = await bossOpenids()
        bosses.forEach(o => jobs.push(sendNotify(TMPL_BOSS_RESCHEDULED, o, dataBossRescheduled(after, fromText))))
      }
      if (aid) jobs.push(sendNotify(TMPL_ARTIST_CHANGED, aid, dataArtistChanged(after, '时间改到 ' + after.startTime)))
      await Promise.all(jobs)
    }

  } else if (action === 'reassign') {
    // 改派：老板把这一单换给别的化妆师。**只换人，不动时间**（改时间走改约）。
    // 🔴 状态不变——老板改的等于她确认了，不用退回待接单（2026-08-30 用户拍板 B）。
    if (!boss) return { code: -1, msg: '仅老板可改派' }
    if (['pending', 'confirmed'].indexOf(order.status) < 0) {
      return { code: -1, msg: '仅待确认或已确认的订单可改派' }
    }
    const toId = Number(event.artistId)
    if (!Number.isInteger(toId) || toId <= 0) return { code: -1, msg: '化妆师参数非法' }
    if (toId === Number(order.artistId)) return { code: -1, msg: '已经是 TA 了，不用改派' }

    const why = await checkArtistFree(toId, order)
    if (why) {
      return { code: -1, msg: {
        no_schedule: 'TA 在这个时段没有排班，改派不了',
        occupied: 'TA 这个时段已经被约走了，改派不了',
        no_artist: '这位化妆师不存在，改派不了',
        inactive: '这位化妆师已停用，改派不了',
        bad_time: '订单时间异常，无法改派'
      }[why] || '改派不了' }
    }

    patch.artistId = toId
    // 🔴 名字与头衔是**快照**：订单卡片、通知文案都吃它，不更新的话
    //    换了人但卡片上还写着原来那位（artistName 的快照机制见 createBooking）。
    // 🔴 从**服务端**取名字，不用端上传的：老板那边的化妆师列表可能是旧缓存，
    //    传来的 artistName 和 artistId 对不上，订单卡上就显示成了另一个人。
    //    端上传的只在集合读不到时兜底。
    const to = await artistOf(toId)
    patch.artistName = String((to && to.name) || event.artistName || '').slice(0, 20)
    patch.artistTitle = String((to && to.title) || event.artistTitle || '').slice(0, 20)
    patch.reassignedFrom = Number(order.artistId)
    patch.reassignedBy = OPENID
    patch.reassignedAt = new Date().toISOString()

    // ⑤ 换人了 → 顾客（不通知的话她到店发现换人，容易起纠纷）
    // ⑧ 这单归你了 → 新化妆师（不通知她不知道要上班）
    // ⑨ 这单不归你了 → 原化妆师（不通知她白等一场）
    {
      const after = Object.assign({}, order, patch)
      const fromName = order.artistName || '原化妆师'
      const [toOpen, fromOpen] = await Promise.all([
        artistOpenid(toId), artistOpenid(order.artistId)
      ])
      const jobs = [sendNotify(TMPL_REASSIGNED, order._openid, dataReassigned(after, fromName))]
      if (toOpen) jobs.push(sendNotify(TMPL_ARTIST_ASSIGNED, toOpen, dataArtistAssigned(after)))
      if (fromOpen) jobs.push(sendNotify(TMPL_ARTIST_CHANGED, fromOpen, dataArtistChanged(order, '这单改派给了 ' + after.artistName)))
      await Promise.all(jobs)
    }

  } else if (action === 'arrived') {
    // 标记顾客已到店：化妆师的三项写权限之一（PRD §2.5）。
    // 🔴 状态不变——到店不等于做完，做完要另外点「完成」。
    //    顾客不能自己标，得由店里确认（否则没来也能标到店，绕开未到店的定金规则）。
    if (!boss && !isMyOrder) return { code: -1, msg: '只有店长或这单的化妆师可以标记到店' }
    if (order.status !== 'confirmed') return { code: -1, msg: '仅已确认订单可标记到店' }
    patch.arrivedAt = new Date().toISOString()
    patch.arrivedBy = OPENID

  } else if (action === 'reject') {
    // 拒单：老板不接这一单。
    // 🔴 定金**全额退**，不走 2 小时规则 —— 那条规则是约束顾客临期反悔的，
    //    拒单是店家的原因，顾客没做错任何事，临期拒单同样得全额退。
    if (!boss) return { code: -1, msg: '仅老板可拒单' }
    if (order.status !== 'pending') return { code: -1, msg: '仅待确认订单可拒单' }
    if (order.depositStatus === 'paid') {
      // 先退款成功再落终态；退款失败订单保持原状，档期不释放（同 cancel 的口径）
      try {
        Object.assign(patch, await doRefund(order, 'boss'))
      } catch (e) {
        return { code: -1, msg: e.message || '退款失败，订单未拒绝' }
      }
    }
    patch.status = 'cancelled'
    patch.cancelBy = 'boss'
    patch.rejectedBy = OPENID          // 与「顾客自己取消」「老板取消」区分开，事后能查
    patch.cancelReason = String(reason || '店家无法接单').slice(0, 100)

    // ① 拒单结果 → 顾客（PRD：拒单时要说明定金全额退还）
    // ⑨ 档期释放 → 化妆师
    {
      const after = Object.assign({}, order, patch)
      const aid = await artistOpenid(order.artistId)
      const jobs = [
        sendNotify(TMPL_CONFIRM, order._openid, dataConfirm(after)),
        sendNotify(TMPL_REFUND, order._openid, dataRefund(after,
          patch.depositStatus === 'refunded'
            ? '店家无法接单，定金 ¥' + (Number(order.deposit) || 0) + ' 已全额退还'
            : '店家无法接单，本单未收定金'))
      ]
      if (aid) jobs.push(sendNotify(TMPL_ARTIST_CHANGED, aid, dataArtistChanged(after, '这单被拒了，档期已释放')))
      await Promise.all(jobs)
    }

  } else if (action === 'noShow') {
    // 标记未到店：顾客没来。
    // 🔴 定金**不退，归店里** —— 这正是定金存在的意义。
    //    但老板可以事后走 refund 手动退（熟客、天气原因这些她自己判断，
    //    2026-08-30 用户拍板 D：留这个口子）。
    if (!boss) return { code: -1, msg: '仅老板可标记未到店' }
    if (order.status !== 'confirmed') return { code: -1, msg: '仅已确认订单可标记未到店' }
    patch.status = 'no_show'
    patch.noShowAt = new Date().toISOString()
    patch.noShowBy = OPENID
    // depositStatus 保持 paid：钱在店里，没有退款动作

  } else if (action === 'refund') {
    if (!boss) return { code: -1, msg: '仅老板可手动退定金' }
    if (order.depositStatus === 'refunded') return { code: -1, msg: '定金已退还，请勿重复操作' }
    if (order.depositStatus === 'refunding') return { code: -1, msg: '退款处理中，请勿重复操作' }
    // no_show 也允许手动退：定金默认归店里，但熟客/天气这些让老板自己判断
    // （2026-08-30 用户拍板 D）。已取消的要求 unrefunded；未到店的是 paid。
    const canRefundHere =
      (order.status === 'cancelled' && order.depositStatus === 'unrefunded') ||
      (order.status === 'no_show' && order.depositStatus === 'paid')
    if (!canRefundHere) {
      return { code: -1, msg: '仅已取消未退款、或已标记未到店的订单可手动退定金' }
    }
    try {
      Object.assign(patch, await doRefund(order, 'boss'))
    } catch (e) {
      return { code: -1, msg: e.message || '退款失败' }
    }

  } else if (action === 'payBalance') {
    // 顾客在小程序里把尾款付掉（用户 2026-09-01 问的「怎么在 50 元基础上继续付款」）。
    // 走的是和定金同一套支付通道，所以真实微信支付接上后这里自动就是真收钱。
    if (!owner) return { code: -1, msg: '只能支付自己的订单' }
    if (order.status === 'cancelled') return { code: -1, msg: '订单已取消' }

    const st = settlementOf(order)
    if (st.due <= 0) return { code: -1, msg: '这单已经结清了' }

    // 🔴 金额由服务端算，不采信端上传来的数
    //    （端上传 1 分钱就能把 170 的尾款结掉）
    const amount = st.due

    // 🔴 资金红线：与 action 'pay' 同口径 —— 真实收款以 payCallback 落的
    //    payBalanceVerified 为准，客户端声称付了不算数
    if (event.payMode === 'cloud' && !order.payBalanceVerified) {
      return { code: -1, msg: '未查到支付记录，请稍后重试（支付回调可能尚未到达）' }
    }
    if (event.payMode !== 'cloud' && process.env.ALLOW_SIMULATE_PAY === '0') {
      return { code: -1, msg: '当前不支持模拟支付' }
    }

    patch.payments = appendPayment(order, {
      amount: amount,
      method: event.payMode === 'cloud' ? 'wechat' : 'simulate',
      type: 'balance',
      by: 'customer',
      at: new Date().toISOString()
    })
    // 免定金的单在这里第一次收到钱，定金状态跟着走
    if (order.depositStatus === 'none') patch.depositStatus = 'paid'

  } else if (action === 'settleBalance') {
    // 涵涵登记到店收的钱（现金 / 扫她个人码 / 抹零免收）。
    // 和顾客线上付的进**同一个数组**，所以账只有一份。
    if (!boss) return { code: -1, msg: '仅老板可登记收款' }
    if (order.status === 'cancelled') return { code: -1, msg: '订单已取消' }

    const METHODS = ['cash', 'transfer', 'wechat', 'waived']
    const method = String(event.method || '')
    if (METHODS.indexOf(method) < 0) return { code: -1, msg: '收款方式不对' }

    const st2 = settlementOf(order)
    let amount = Number(event.amount)
    if (!isFinite(amount)) amount = st2.due       // 不传就按还差多少
    amount = Math.round(amount * 100) / 100
    if (amount <= 0) return { code: -1, msg: '金额要填正数' }
    if (amount > st2.total) return { code: -1, msg: '这笔比订单总额还大（订单 ¥' + st2.total + '），是不是填错了' }

    // 🔴 实收 ≠ 应收时必须填原因。现场抹零、老客优惠是真实存在的，
    //    但事后对不上账时得知道为什么 —— 不填就等于账上凭空少一笔。
    const note = String(event.note || '').trim().slice(0, 100)
    if (amount !== st2.due && !note) {
      return { code: -1, msg: '这笔和还差的 ¥' + st2.due + ' 不一样，写一句原因（抹零 / 老客优惠 / 补收）' }
    }

    patch.payments = appendPayment(order, {
      amount: amount,
      method: method,
      type: 'balance',
      by: 'boss',
      byOpenid: OPENID,
      note: note || '',
      at: new Date().toISOString()
    })
    if (order.depositStatus === 'none' && method !== 'waived') patch.depositStatus = 'paid'

  } else {
    return { code: -1, msg: '未知操作：' + action }
  }

  // 🔴 云数据库 update 对嵌套对象是**合并**语义（等价 $set: {"refundRecord.amount": ...}）：
  // refundRecord 原值为 null 时会报 Cannot create field 'amount' in element {refundRecord: null}
  // （2026-08-28 真机取消已支付订单必崩）。整对象字段必须用 _.set() 替换。
  const dbPatch = Object.assign({}, patch)
  if (dbPatch.refundRecord) dbPatch.refundRecord = _.set(dbPatch.refundRecord)
  // 数组同理：不用 _.set 会按下标合并，第二笔收款会覆盖第一笔而不是追加
  if (dbPatch.payments) dbPatch.payments = _.set(dbPatch.payments)
  await db.collection('bookings').doc(order._id).update({ data: dbPatch })
  return { code: 0, order: Object.assign({}, order, patch) }
}
