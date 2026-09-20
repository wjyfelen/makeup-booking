// 云函数：定时任务（PRD §3.15.1 ④ 服务前 24h 提醒 + §8.1 待支付超时清理）
//
// 🔴 定时触发，不接受端上调用参数决定行为。config.json 里配 timer。
//
// 为什么这两件事放一起：都是「没人操作也必须发生」的事。
//   · 24h 提醒：爬单是定金制最想防的，没有定时器就永远发不出去
//   · 超时清理：原来挂在 listBookings 里被动跑（有人查单才触发）——
//     顾客下单后关掉小程序，那单可能几小时后才被某个查单的人顺手清掉，
//     期间档期一直被占着，而「支付超时取消」这条通知的时机也就无从谈起。
//
// 🔴 防重发：定时任务重跑、并发触发、部署时手动跑一次，都会发生。
//    靠订单上的 remind24hAt / expireNotifiedAt 标记 + 条件更新（where 带原状态）保证只发一次。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const MP_STATE = process.env.MP_STATE || 'trial'
const SHOP_NAME = '拾妆'
const TMPL_REMIND = process.env.TMPL_REMIND24H || ''
const TMPL_EXPIRED = process.env.TMPL_EXPIRED || ''

const SLOT_MINUTES = 30
const UNPAID_EXPIRE_MINUTES = Number(process.env.UNPAID_EXPIRE_MINUTES || 3)
// 提醒窗口：距开始 24~25 小时的单。窗口 = 定时器间隔，配成每小时跑一次刚好不重不漏
const REMIND_AHEAD_HOURS = 24
const REMIND_WINDOW_HOURS = 1

function clip (str, n) {
  const s = String(str == null ? '' : str)
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

function servicesText (order) {
  const list = order.services || []
  if (!list.length) return '美妆服务'
  const first = list[0].name || '美妆服务'
  return list.length > 1 ? first + ' 等 ' + list.length + ' 项' : first
}

/** 订单开始时刻（东八区）→ 毫秒 */
function startMs (order) {
  const t = String(order.startTime || '00:00')
  return new Date(String(order.date) + 'T' + t + ':00+08:00').getTime()
}

async function send (templateId, toOpenid, data, page) {
  if (!templateId) { console.log('模板未配置，跳过'); return false }
  if (!toOpenid) return false
  try {
    await cloud.openapi.subscribeMessage.send({
      touser: toOpenid,
      templateId: templateId,
      page: page || 'pages/orders/orders',
      data: data,
      miniprogramState: MP_STATE
    })
    return true
  } catch (e) {
    // 最常见的是 43101（用户没授权 / 额度用完）—— 这不是故障，
    // 顾客只授权了 3 个模板里的几个，发不出去是预期内的
    console.log('通知未发出:', templateId, e.errCode || e.errMsg || e.message)
    return false
  }
}

/** 分页读全，避免单次 100 条上限漏单 */
async function fetchAll (query) {
  const out = []
  for (let i = 0; i < 50; i++) {
    const res = await query.skip(i * 100).limit(100).get()
    out.push(...res.data)
    if (res.data.length < 100) break
  }
  return out
}

/**
 * ④ 服务前 24 小时提醒 → 顾客
 *
 * 只发**已确认**的单：待确认的还没定下来，提醒了反而让顾客以为约成了。
 */
async function remind24h (now) {
  const from = now.getTime() + REMIND_AHEAD_HOURS * 3600000
  const to = from + REMIND_WINDOW_HOURS * 3600000
  // 日期粗筛（date 是字符串，只能按天筛），再在内存里按精确时刻过滤
  const days = new Set()
  ;[from, to].forEach((ms) => {
    const d = new Date(ms + 8 * 3600000)
    days.add(d.toISOString().slice(0, 10))
  })

  let sent = 0
  let scanned = 0
  for (const day of days) {
    let rows = []
    try {
      rows = await fetchAll(db.collection('bookings').where({ date: day, status: 'confirmed' }))
    } catch (e) {
      console.log('读订单失败:', day, e.errCode || e.message)
      continue
    }
    for (const b of rows) {
      scanned++
      if (b.remind24hAt) continue                      // 已发过
      const ms = startMs(b)
      if (!(ms >= from && ms < to)) continue           // 不在窗口内

      // 🔴 先占标记再发：反过来的话（先发后标）一旦标记写失败，下一轮会再发一次。
      //    条件更新 where(remind24hAt 不存在) 保证并发触发只有一个抢到。
      let claimed = false
      try {
        const r = await db.collection('bookings')
          .where({ _id: b._id, remind24hAt: _.exists(false) })
          .update({ data: { remind24hAt: now.toISOString() } })
        claimed = !!(r.stats && r.stats.updated > 0)
      } catch (e) {
        console.log('占标记失败:', b.id, e.errCode || e.message)
      }
      if (!claimed) continue

      const balance = (b.bill && Number(b.bill.balanceDue)) ||
        Math.max(0, (Number(b.amount) || 0) - (Number(b.deposit) || 0))
      await send(TMPL_REMIND, b._openid, {
        time1: { value: b.date + ' ' + b.startTime },
        thing2: { value: clip(b.artistName || SHOP_NAME, 20) },
        thing3: { value: clip(servicesText(b), 20) },
        amount4: { value: String(balance) + '元' },
        thing5: { value: clip(SHOP_NAME, 20) }
      })
      sent++
    }
  }
  return { scanned: scanned, sent: sent }
}

/**
 * 待支付超时清理 + ② 通知顾客
 *
 * 🔴 这件事原来挂在 listBookings 里（有人查单才被动跑）。放到定时器里之后
 *    listBookings 那份仍保留 —— 它让查单的人立刻看到正确状态，
 *    定时器保证「没人查单时也会发生」。两边都用条件更新，不会重复取消。
 */
async function expireUnpaid (now) {
  const limitMs = UNPAID_EXPIRE_MINUTES * 60000
  let rows = []
  try {
    rows = await fetchAll(db.collection('bookings').where({ status: 'unpaid' }))
  } catch (e) {
    console.log('读待支付单失败:', e.errCode || e.message)
    return { scanned: 0, cancelled: 0 }
  }

  let cancelled = 0
  for (const b of rows) {
    if (b.depositStatus === 'paid') continue
    const created = new Date(b.createdAt).getTime()
    if (!(created > 0 && now.getTime() - created >= limitMs)) continue

    // 条件更新：只推进仍是 unpaid 的单。从旧快照盲写会把「刚支付成功」的单
    // 覆盖成已取消（钱收了单没了）——listBookings 那边同一个坑，注释见那里
    let ok = false
    try {
      const r = await db.collection('bookings')
        .where({ _id: b._id, status: 'unpaid' })
        .update({ data: {
          status: 'cancelled',
          cancelBy: 'system',
          cancelReason: '超过 ' + UNPAID_EXPIRE_MINUTES + ' 分钟未支付定金，已自动取消并释放档期',
          expireNotifiedAt: now.toISOString()
        } })
      ok = !!(r.stats && r.stats.updated > 0)
    } catch (e) {
      console.log('取消失败:', b.id, e.errCode || e.message)
    }
    if (!ok) continue
    cancelled++

    await send(TMPL_EXPIRED, b._openid, {
      character_string1: { value: clip(b.id, 32) },
      thing2: { value: clip(servicesText(b), 20) },
      time3: { value: b.date + ' ' + b.startTime },
      thing4: { value: clip('超过 ' + UNPAID_EXPIRE_MINUTES + ' 分钟未付定金，档期已释放', 20) }
    })
  }
  return { scanned: rows.length, cancelled: cancelled }
}

exports.main = async (event) => {
  const now = new Date()
  // 🔴 支持只跑一件事，便于单独验证；默认两件都跑。
  //    定时触发时 event 里没有这些字段，走默认分支。
  const only = event && event.only

  const out = { at: now.toISOString() }
  if (!only || only === 'remind') out.remind = await remind24h(now)
  if (!only || only === 'expire') out.expire = await expireUnpaid(now)
  console.log('定时任务完成:', JSON.stringify(out))
  return Object.assign({ code: 0 }, out)
}
