// 云函数：请假申请与审批（doc/化妆师视图方案.md §4.2 / §5.4）
// 调用：
//   { action: 'submit', date, slots, reason }   化妆师本人：提交请假申请
//   { action: 'myList' }                        化妆师本人：看自己的申请与结果
//   { action: 'pendingList' }                   仅店长：待审批列表
//   { action: 'review', id, approve, rejectReason }  仅店长：通过 / 驳回
//
// 🔴 请假是**申请**，不是直接改排班（PRD §2.5：化妆师不可修改排班）。
//    店长审批通过后才生效，生效方式是把那些格子从她当周排班里**摘掉**，
//    而不是给排班加「请假」状态位——加状态位要改预约页的可约判定，牵动面大得多；
//    摘格子则复用现有全部逻辑（顾客那边自动就约不到了）。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const SLOT_MINUTES = 30
// 占用档期的订单状态。🔴 与 createBooking 的 ACTIVE_STATUSES 逐字一致——
// 云函数独立打包没法共享模块，靠测试守护断言盯着
const ACTIVE_STATUSES = ['unpaid', 'pending', 'confirmed']

function isCollectionMissing(e) {
  const code = String(e.errCode || e.code || '')
  return code.indexOf('502005') >= 0 || String(e.message || '').indexOf('not exist') >= 0
}

async function ensureCollection(name) {
  try { await db.createCollection(name) } catch (e) { /* 已存在，忽略 */ }
}

async function safeGet(name, where) {
  try {
    const q = where ? db.collection(name).where(where) : db.collection(name)
    const res = await q.limit(100).get()
    return res.data
  } catch (e) {
    if (isCollectionMissing(e)) return []
    throw e
  }
}

async function isBoss(openid) {
  const byField = await safeGet('users', { openid: openid, role: 'boss' })
  if (byField.length > 0) return true
  const legacy = await safeGet('users', { _openid: openid, role: 'boss' })
  return legacy.length > 0
}

/**
 * 查这个 openid 绑的是哪位化妆师。
 * 🔴 请假的 artistId 只从这里取，**绝不接受端上传参**——否则能替别人请假。
 */
async function artistIdOf(openid) {
  const rows = await safeGet('users', { openid: openid, role: 'artist' })
  if (rows.length === 0) return 0
  return Number(rows[0].artistId) || 0
}

/** 'HH:MM' → 从 00:00 起的分钟数 */
function slotToMinutes(t) {
  const p = String(t || '').split(':')
  const h = parseInt(p[0], 10), m = parseInt(p[1] || '0', 10)
  if (isNaN(h)) return NaN
  return h * 60 + (isNaN(m) ? 0 : m)
}

/** 那天是周几（东八区口径，与 createBooking 一致） */
function weekdayOf(date) {
  const dayStart = new Date(date + 'T00:00:00+08:00')
  return new Date(dayStart.getTime() + 8 * 3600000).getUTCDay()
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const action = (event && event.action) || 'myList'
  const boss = await isBoss(OPENID)
  const myArtistId = boss ? 0 : await artistIdOf(OPENID)

  if (action === 'submit') {
    if (myArtistId <= 0) return { code: -1, msg: '只有化妆师可以提交请假' }

    const date = String(event.date || '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { code: -1, msg: '日期格式不对' }
    const dayStart = new Date(date + 'T00:00:00+08:00')
    if (isNaN(dayStart.getTime())) return { code: -1, msg: '日期不存在' }
    const todayStart = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00+08:00')
    if (dayStart.getTime() < todayStart.getTime()) return { code: -1, msg: '不能请过去的假' }

    const slots = Array.isArray(event.slots) ? event.slots.map(String) : []
    if (slots.length === 0) return { code: -1, msg: '请选择要请假的时段' }
    if (slots.length > 48) return { code: -1, msg: '时段数超出上限' }
    if (new Set(slots).size !== slots.length) return { code: -1, msg: '时段有重复' }
    for (const t of slots) {
      const m = slotToMinutes(t)
      if (isNaN(m) || m % SLOT_MINUTES !== 0) return { code: -1, msg: '时段格式不对：' + t }
    }

    // ① 请假的格子必须在自己那天的排班内——没排班的时段本来就不用请假
    const sched = await safeGet('schedules', { artistId: myArtistId })
    if (sched.length > 0) {
      const daySlots = (sched[0].week || {})[String(weekdayOf(date))] || []
      const outside = slots.filter(t => daySlots.indexOf(t) < 0)
      if (outside.length > 0) {
        return { code: -1, msg: '这些时段本来就没排班，不用请假：' + outside.join('、') }
      }
    }

    // ② 🔴 已经被约的格子不许请假——那单已经有人在等，
    //    要走「改派」（换人做）或「取消」，不是请假
    const dayBookings = (await safeGet('bookings', { artistId: myArtistId, date: date }))
      .filter(b => ACTIVE_STATUSES.indexOf(b.status) >= 0)
    const busy = []
    for (const b of dayBookings) {
      const s = slotToMinutes(b.startTime)
      const e = s + (Number(b.totalSlotCount) || 1) * SLOT_MINUTES
      slots.forEach(t => {
        const m = slotToMinutes(t)
        if (m >= s && m < e && busy.indexOf(t) < 0) busy.push(t)
      })
    }
    if (busy.length > 0) {
      return { code: -1, msg: '这些时段已经被约了：' + busy.join('、') + '，请让店长改派或取消那几单' }
    }

    await ensureCollection('leave_requests')
    const id = 'LV' + Date.now() + String(Math.floor(Math.random() * 900) + 100)
    await db.collection('leave_requests').add({ data: {
      id: id, artistId: myArtistId, date: date, slots: slots,
      reason: String(event.reason || '').slice(0, 100),
      status: 'pending', createdBy: OPENID, createdAt: new Date().toISOString(),
      reviewedBy: '', reviewedAt: '', rejectReason: ''
    } })
    return { code: 0, id: id, status: 'pending' }
  }

  if (action === 'myList') {
    if (myArtistId <= 0) return { code: -1, msg: '只有化妆师可以查看自己的请假' }
    const rows = await safeGet('leave_requests', { artistId: myArtistId })
    return { code: 0, list: rows.map(toPublic).sort(byCreatedDesc) }
  }

  if (!boss) return { code: -1, msg: '仅店长可审批请假' }

  if (action === 'pendingList') {
    const rows = await safeGet('leave_requests', { status: 'pending' })
    return { code: 0, list: rows.map(toPublic).sort(byCreatedDesc) }
  }

  if (action === 'review') {
    const id = String(event.id || '')
    const rows = await safeGet('leave_requests', { id: id })
    if (rows.length === 0) return { code: -1, msg: '找不到这条请假申请' }
    const rec = rows[0]
    if (rec.status !== 'pending') return { code: -1, msg: '这条已经处理过了（' + rec.status + '）' }

    const approve = event.approve === true
    if (!approve) {
      await db.collection('leave_requests').doc(rec._id).update({ data: {
        status: 'rejected', reviewedBy: OPENID, reviewedAt: new Date().toISOString(),
        rejectReason: String(event.rejectReason || '').slice(0, 100)
      } })
      return { code: 0, status: 'rejected' }
    }

    // 🔴 先改排班，再标已通过。反过来的话改排班失败就出现
    //    「显示已批准但班还在」——化妆师以为准了，顾客还能约到她。
    const sched = await safeGet('schedules', { artistId: rec.artistId })
    let removed = 0
    if (sched.length > 0) {
      const week = Object.assign({}, sched[0].week || {})
      const key = String(weekdayOf(rec.date))
      const before = (week[key] || []).length
      week[key] = (week[key] || []).filter(t => (rec.slots || []).indexOf(t) < 0)
      removed = before - week[key].length
      await db.collection('schedules').doc(sched[0]._id).update({ data: {
        week: db.command.set(week),   // 整体替换：update 的合并语义会让删除不生效
        updatedAt: new Date().toISOString(), updatedBy: OPENID
      } })
    }
    await db.collection('leave_requests').doc(rec._id).update({ data: {
      status: 'approved', reviewedBy: OPENID, reviewedAt: new Date().toISOString()
    } })
    return { code: 0, status: 'approved', removedSlots: removed }
  }

  return { code: -1, msg: '未知操作：' + action }
}

function toPublic(d) {
  return {
    id: d.id, artistId: Number(d.artistId) || 0, date: d.date || '',
    slots: d.slots || [], reason: d.reason || '', status: d.status || '',
    createdAt: d.createdAt || '', reviewedAt: d.reviewedAt || '',
    rejectReason: d.rejectReason || ''
  }
}

function byCreatedDesc(a, b) {
  return String(b.createdAt).localeCompare(String(a.createdAt))
}
