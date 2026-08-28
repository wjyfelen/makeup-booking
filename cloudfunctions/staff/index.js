// 云函数：员工/角色管理（上云方案）
// 调用：
//   { action: 'list' }                       仅店长：列出所有店长
//   { action: 'grantBoss', openid, name }     仅店长：授予某人店长
//   { action: 'revokeBoss', openid }          仅店长：收回店长（不能收回自己，避免锁死）
//   { action: 'whoami' }                      任何人：返回自己的 openid 与角色
//
// 🔴 为什么需要这个函数（2026-08-28 实测踩到两点）：
//   ① 客户端写 users 时 `_openid` 一律被系统设为调用者，**无法代他人授权**；
//      而官方文档明确：控制台/云函数创建的记录**不带 `_openid`**。
//      → 角色匹配改用业务字段 `openid`（管理端可设），`_openid` 仅作历史兼容。
//   ② users 集合若客户端可写，**任何顾客都能把自己插成店长**（提权漏洞）。
//      → 授权只能经本函数（要求调用者已是店长），并请把 users 集合权限设为
//        「所有用户不可读写」，彻底断掉客户端直写。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

/** 角色判定：优先业务字段 openid，兼容历史 _openid 记录 */
async function isBoss(openid) {
  const byField = await db.collection('users').where({ openid: openid, role: 'boss' }).get()
  if (byField.data.length > 0) return true
  const legacy = await db.collection('users').where({ _openid: openid, role: 'boss' }).get()
  return legacy.data.length > 0
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const action = (event && event.action) || 'whoami'

  if (action === 'whoami') {
    return { code: 0, openid: OPENID, role: (await isBoss(OPENID)) ? 'boss' : 'customer' }
  }

  if (!await isBoss(OPENID)) return { code: -1, msg: '仅店长可管理员工' }

  if (action === 'list') {
    const res = await db.collection('users').where({ role: 'boss' }).limit(100).get()
    return { code: 0, staff: res.data.map(d => ({
      openid: d.openid || d._openid, name: d.name || '', createdAt: d.createdAt || '' })) }
  }

  if (action === 'grantBoss') {
    const target = String(event.openid || '')
    if (!/^o[\w-]{10,}$/.test(target)) return { code: -1, msg: 'openid 格式非法' }
    if (await isBoss(target)) return { code: 0, already: true }
    await db.collection('users').add({ data: {
      openid: target, role: 'boss', name: String(event.name || '').slice(0, 20),
      grantedBy: OPENID, createdAt: new Date().toISOString()
    } })
    return { code: 0, granted: true }
  }

  if (action === 'revokeBoss') {
    const target = String(event.openid || '')
    // 不允许收回自己：否则一旦只剩一个店长就把自己锁死，没人能再授权
    if (target === OPENID) return { code: -1, msg: '不能收回自己的店长权限' }
    const res = await db.collection('users').where({ openid: target, role: 'boss' }).get()
    const legacy = await db.collection('users').where({ _openid: target, role: 'boss' }).get()
    const docs = res.data.concat(legacy.data)
    if (!docs.length) return { code: -1, msg: '该用户不是店长' }
    for (const d of docs) await db.collection('users').doc(d._id).remove()
    return { code: 0, revoked: docs.length }
  }

  return { code: -1, msg: '未知操作：' + action }
}
