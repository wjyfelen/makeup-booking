// 云函数：排班读写（上云方案第 3 步）
// 调用：
//   { action: 'list' }                          任何人可读——顾客端要靠它画可约时段
//   { action: 'save', artistId, week }          仅店长；week = { '0'..'6': ['07:00', ...] }
// 集合 schedules 每化妆师一条：{ artistId, week, updatedAt, updatedBy }
// 返回：{ code: 0, schedules: { artistId: week } } | { code: 0, saved: true } | { code: -1, msg }
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

// 与 data/mock.js 的时段模型一致（00:00~24:00，30 分钟一格，共 48 格）；单测守护
const SLOT_MINUTES = 30
const OPEN_MINUTES = 0           // 00:00 起（全时段）
const CLOSE_MINUTES = 24 * 60
const MAX_SLOTS_PER_DAY = (CLOSE_MINUTES - OPEN_MINUTES) / SLOT_MINUTES   // 34

function isValidSlot(t) {
  if (!/^\d{2}:\d{2}$/.test(String(t))) return false
  const [h, m] = String(t).split(':').map(Number)
  const min = h * 60 + m
  return min % SLOT_MINUTES === 0 && min >= OPEN_MINUTES && min < CLOSE_MINUTES
}

// 一周排班校验：键必须是 0..6，值是合法时段数组（去重、不超上限）
function validateWeek(week) {
  if (!week || typeof week !== 'object' || Array.isArray(week)) return '排班格式非法'
  const keys = Object.keys(week)
  if (keys.length > 7) return '排班天数非法'
  for (const k of keys) {
    if (!/^[0-6]$/.test(k)) return '星期键非法：' + k
    const list = week[k]
    if (!Array.isArray(list)) return '排班格式非法'
    if (list.length > MAX_SLOTS_PER_DAY) return '单日时段数超出上限'
    if (new Set(list).size !== list.length) return '单日时段重复'
    for (const t of list) if (!isValidSlot(t)) return '时段非法：' + t
  }
  return null
}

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

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const action = (event && event.action) || 'list'

  if (action === 'list') {
    // 排班是公开信息（顾客要据此看可约时段），不做角色限制。
    // 集合未建时返回空表 → 端上退回化妆师默认排班，不影响预约
    try {
      const res = await db.collection('schedules').limit(100).get()
      const map = {}
      res.data.forEach(d => { if (d.artistId) map[d.artistId] = d.week || {} })
      return { code: 0, schedules: map }
    } catch (e) {
      console.log('排班表不可读，返回空表:', e.errCode || e.message)
      return { code: 0, schedules: {} }
    }
  }

  if (action === 'save') {
    if (!await isBoss(OPENID)) return { code: -1, msg: '仅店长可修改排班' }
    const artistId = Number(event.artistId)
    if (!Number.isInteger(artistId) || artistId <= 0) return { code: -1, msg: '化妆师参数非法' }
    const err = validateWeek(event.week)
    if (err) return { code: -1, msg: err }

    const data = {
      artistId: artistId, week: event.week,
      updatedAt: new Date().toISOString(), updatedBy: OPENID
    }
    // upsert：有则更新，无则新增（每化妆师一条）
    const doSave = async () => {
      const existed = await db.collection('schedules').where({ artistId: artistId }).get()
      if (existed.data.length > 0) {
        // week 必须 _.set 整体替换：update 的合并语义会让「取消某天排班」不生效
        // （旧 week 里那天的时段残留下来，顾客还能约到已关闭的日子）
        const upd = Object.assign({}, data, { week: _.set(data.week) })
        await db.collection('schedules').doc(existed.data[0]._id).update({ data: upd })
      } else {
        await db.collection('schedules').add({ data: data })
      }
    }
    try {
      await doSave()
    } catch (e) {
      const code = String(e.errCode || e.code || '')
      const msg = String(e.message || '')
      // 🔴 集合不存在就**自己建**，别让涵涵去云开发控制台点。
      //    原来这里只返回「请在控制台新建集合 schedules 后重试」——
      //    她保存排班一直是失败的，而顾客侧当然也就没变化
      //    （2026-09-04 用户报障「调整了排班之后首页没有改过来」；
      //    当天实测云端 schedules 集合确实不存在，说明从来没写成功过）。
      //    artists / services / settings 三个云函数早就是自建的，只有这里没跟上。
      if (code.indexOf('502005') >= 0 || msg.indexOf('not exist') >= 0) {
        try { await db.createCollection('schedules') } catch (ignore) { /* 并发下可能已被建好 */ }
        try {
          await doSave()
          return { code: 0, saved: true, createdCollection: true }
        } catch (e2) {
          return { code: -1, msg: '保存失败：' + (e2.message || e2.errCode || '') }
        }
      }
      return { code: -1, msg: '保存失败：' + (msg || code) }
    }
    return { code: 0, saved: true }
  }

  return { code: -1, msg: '未知操作：' + action }
}
