// 云函数：化妆师资料管理（doc/化妆师管理方案.md）
// 调用：
//   { action: 'list', includeInactive }        list 公开——顾客端要靠它画化妆师列表；
//                                              includeInactive 仅对店长生效
//   { action: 'save', artist }                 仅店长：带 artistId 改资料，不带即新增
//   { action: 'setActive', artistId, active }  仅店长：停用/恢复，停用前查未完成订单
//   { action: 'reorder', order }               仅店长：order = [artistId, ...]，按序写 sort
//
// 集合 artists 每人一条，字段见方案 §4。
// 🔴 集合权限必须设「所有用户不可读写」：客户端直写等于任何顾客都能改店里资料
//    （users 集合踩过同样的坑，见 cloudfunctions/staff/index.js 开头注释）。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

/**
 * 角色判定：优先业务字段 `openid`（管理端/云函数可设），兼容历史 `_openid` 记录。
 * 与 cloudfunctions/staff/index.js、cloudfunctions/schedules/index.js 同一口径——
 * 客户端写入时 `_openid` 一律被系统设为调用者，只看它就无法代他人授权。
 */
async function isBoss(openid) {
  const byField = await db.collection('users').where({ openid: openid, role: 'boss' }).get()
  if (byField.data.length > 0) return true
  const legacy = await db.collection('users').where({ _openid: openid, role: 'boss' }).get()
  return legacy.data.length > 0
}

/** 集合未建（-502005）视为空表：端上退回代码里的默认化妆师，小程序照常可用 */
function isCollectionMissing(e) {
  const code = String(e.errCode || e.code || '')
  return code.indexOf('502005') >= 0 || String(e.message || '').indexOf('not exist') >= 0
}

/** 去掉 _id / _openid 等库内字段，只回业务字段 */
function toPublic(d) {
  return {
    artistId: d.artistId,
    name: d.name || '',
    title: d.title || '',
    intro: d.intro || '',
    desc: d.desc || '',
    specialties: d.specialties || [],
    rating: d.rating,
    experience: d.experience,
    orderCount: d.orderCount,
    certified: !!d.certified,
    isBoss: !!d.isBoss,
    avatarFileId: d.avatarFileId || '',
    avatarColor: d.avatarColor || '',
    sort: d.sort || 0,
    active: d.active !== false
  }
}

/** 取全表。化妆师是个位数量级，一次 100 条足够（真机单次 get 上限也是 100） */
async function fetchAll() {
  const res = await db.collection('artists').limit(100).get()
  return res.data
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const action = (event && event.action) || 'list'

  if (action === 'list') {
    // 公开：顾客端要靠它画列表，不做角色限制
    let rows = []
    try {
      rows = await fetchAll()
    } catch (e) {
      if (isCollectionMissing(e)) {
        console.log('artists 集合不可读，返回空表:', e.errCode || e.message)
        return { code: 0, artists: [] }
      }
      throw e
    }
    // includeInactive 只有店长说了算：顾客不该看到已离职的人
    const wantAll = event.includeInactive === true && await isBoss(OPENID)
    const list = rows
      .filter(d => wantAll || d.active !== false)
      .map(toPublic)
      .sort((a, b) => (a.sort || 0) - (b.sort || 0))
    return { code: 0, artists: list }
  }

  return { code: -1, msg: '未知操作：' + action }
}
