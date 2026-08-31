// 云函数：员工/角色管理（上云方案）
// 调用：
//   { action: 'list' }                       仅店长：列出所有店长
//   { action: 'grantBoss', openid, name }     仅店长：授予某人店长
//   { action: 'revokeBoss', openid }          仅店长：收回店长（不能收回自己，避免锁死）
//   { action: 'whoami' }                      任何人：返回自己的 openid 与角色（含 artistId）
//   { action: 'bindArtist', openid, artistId, name }  仅店长：把某个微信号绑成某位化妆师
//   { action: 'unbindArtist', openid }        仅店长：解绑（化妆师离职）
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

/**
 * 查这个 openid 绑的是哪位化妆师。
 * 🔴 这是化妆师视图数据隔离的**唯一事实来源**——所有「只看自己的」都从这里取 artistId，
 *    绝不接受端上传参（否则任何顾客传 artistId=1 就能看到店长的全部订单）。
 * @returns {number} 绑定的 artistId；没绑返回 0
 */
async function artistIdOf(openid) {
  const res = await db.collection('users').where({ openid: openid, role: 'artist' }).get()
  if (res.data.length === 0) return 0
  return Number(res.data[0].artistId) || 0
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const action = (event && event.action) || 'whoami'

  if (action === 'whoami') {
    // 三种身份：boss / artist / customer。boss 优先——店长兼首席化妆师时按店长算，
    // 她的老板视图本来就是化妆师视图的超集（PRD §2.3）
    if (await isBoss(OPENID)) return { code: 0, openid: OPENID, role: 'boss' }
    const aid = await artistIdOf(OPENID)
    if (aid > 0) return { code: 0, openid: OPENID, role: 'artist', artistId: aid }
    return { code: 0, openid: OPENID, role: 'customer' }
  }

  if (!await isBoss(OPENID)) return { code: -1, msg: '仅店长可管理员工' }

  if (action === 'list') {
    const res = await db.collection('users').where({ role: 'boss' }).limit(100).get()
    const art = await db.collection('users').where({ role: 'artist' }).limit(100).get()
    return { code: 0,
      staff: res.data.map(d => ({
        openid: d.openid || d._openid, name: d.name || '', createdAt: d.createdAt || '' })),
      // 化妆师绑定关系：管理页要靠它显示「小敏 已绑 / 小伟 未绑」
      artists: art.data.map(d => ({
        openid: d.openid, artistId: Number(d.artistId) || 0,
        name: d.name || '', createdAt: d.createdAt || '' })) }
  }

  if (action === 'bindArtist') {
    const target = String(event.openid || '')
    const artistId = Number(event.artistId)
    if (!/^o[\w-]{10,}$/.test(target)) return { code: -1, msg: 'openid 格式非法' }
    if (!Number.isInteger(artistId) || artistId <= 0) return { code: -1, msg: '化妆师参数非法' }

    // 🔴 双向唯一：一个微信只能绑一位化妆师，一位化妆师只能绑一个微信。
    //    不查重的话，两个人会看到同一份行程，或一个人看到两份——都会让人按错的信息干活。
    const byOpenid = await db.collection('users').where({ openid: target, role: 'artist' }).get()
    if (byOpenid.data.length > 0) {
      return { code: -1, msg: '这个微信已经绑过化妆师了，先解绑再重新绑' }
    }
    const byArtist = await db.collection('users').where({ role: 'artist', artistId: artistId }).get()
    if (byArtist.data.length > 0) {
      return { code: -1, msg: '这位化妆师已经绑过别的微信了，先解绑' }
    }
    // 已是店长的不再绑成化妆师——店长视图已经涵盖（whoami 里 boss 优先）
    if (await isBoss(target)) return { code: -1, msg: '这个微信是店长，不用再绑化妆师' }

    await db.collection('users').add({ data: {
      openid: target, role: 'artist', artistId: artistId,
      name: String(event.name || '').slice(0, 20),
      grantedBy: OPENID, createdAt: new Date().toISOString()
    } })
    return { code: 0, bound: true, artistId: artistId }
  }

  if (action === 'unbindArtist') {
    const target = String(event.openid || '')
    const res = await db.collection('users').where({ openid: target, role: 'artist' }).get()
    if (res.data.length === 0) return { code: -1, msg: '这个微信没有绑过化妆师' }
    for (const d of res.data) await db.collection('users').doc(d._id).remove()
    return { code: 0, unbound: res.data.length }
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
