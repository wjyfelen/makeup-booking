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
const _ = db.command

// 视为「未完成」的订单状态（停用化妆师前要拦的就是这些）。
// 🔴 必须与 cloudfunctions/createBooking/index.js 的 ACTIVE_STATUSES 逐字一致——
//    云函数各自独立打包没法共享模块，只能各存一份，
//    由 test/lifecycle-test.js 测试46 的守护断言盯着两处别走散。
const ACTIVE_STATUSES = ['unpaid', 'pending', 'confirmed']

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

const TITLES = ['店长', '高级化妆师']
// 字段上限口径见 doc/化妆师管理方案.md §5（用户 2026-08-29 拍板）。
// 端上 pages/artist-admin 也有一份同样的数字，那份只为少跑一趟网络；
// 真正的把关在这里——直接调云函数能绕过端上校验。
const LIMITS = {
  nameMax: 20, introMax: 40, descMax: 256,
  specialtyMax: 10, specialtyLenMax: 8,
  ratingMax: 5, experienceMax: 50, orderCountMax: 999999,
  tagMax: 100          // 标签库上限（2026-08-30 用户拍板）
}

/** 字段校验。通过返回 null，否则返回给店长看的错误文案 */
function validateArtist(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return '参数非法'
  const name = String(a.name === undefined || a.name === null ? '' : a.name).trim()
  if (!name) return '名字不能为空'
  if (name.length > LIMITS.nameMax) return '名字不能超过 ' + LIMITS.nameMax + ' 字'
  if (TITLES.indexOf(a.title) < 0) return '头衔只能是：' + TITLES.join(' / ')
  if (String(a.intro || '').length > LIMITS.introMax) return '一句话简介不能超过 ' + LIMITS.introMax + ' 字'
  if (String(a.desc || '').length > LIMITS.descMax) return '详细介绍不能超过 ' + LIMITS.descMax + ' 字'

  const sp = a.specialties
  if (sp !== undefined && sp !== null) {
    if (!Array.isArray(sp)) return '擅长项目格式非法'
    if (sp.length > LIMITS.specialtyMax) return '擅长项目最多 ' + LIMITS.specialtyMax + ' 个'
    const trimmed = sp.map(s => (typeof s === 'string' ? s.trim() : s))
    if (trimmed.some(s => typeof s !== 'string' || !s)) return '擅长项目不能为空'
    if (new Set(trimmed).size !== trimmed.length) return '擅长项目有重复'
    if (trimmed.some(s => s.length > LIMITS.specialtyLenMax)) {
      return '单个擅长项目不能超过 ' + LIMITS.specialtyLenMax + ' 字'
    }
  }

  // 战绩数字全部老板手填（方案 §4），但仍要挡住越界值——顾客端会照着渲染星级
  const rating = Number(a.rating)
  if (!isFinite(rating) || rating < 0 || rating > LIMITS.ratingMax) {
    return '评分需在 0~' + LIMITS.ratingMax + ' 之间'
  }
  if (Math.round(rating * 10) !== rating * 10) return '评分最多一位小数'
  const exp = Number(a.experience)
  if (!Number.isInteger(exp) || exp < 0 || exp > LIMITS.experienceMax) {
    return '从业年限需为 0~' + LIMITS.experienceMax + ' 的整数'
  }
  const oc = Number(a.orderCount)
  if (!Number.isInteger(oc) || oc < 0 || oc > LIMITS.orderCountMax) {
    return '接单数需为 0~' + LIMITS.orderCountMax + ' 的整数'
  }

  const fid = String(a.avatarFileId || '')
  if (fid && fid.indexOf('cloud://') !== 0) return '头像地址非法'
  return null
}

/**
 * 归一化：只取白名单字段落库。
 * 端上塞进来的杂字段（role / _openid / 前端临时态）一律丢弃，
 * 否则一次误传就能往集合里写进不该有的东西。
 */
function normalize(a) {
  return {
    name: String(a.name).trim(),
    title: a.title,
    intro: String(a.intro || '').trim(),
    desc: String(a.desc || '').trim(),
    specialties: (a.specialties || []).map(s => String(s).trim()),
    rating: Number(a.rating),
    experience: Number(a.experience),
    orderCount: Number(a.orderCount),
    certified: !!a.certified,
    isBoss: !!a.isBoss,
    avatarFileId: String(a.avatarFileId || ''),
    avatarColor: String(a.avatarColor || '')
  }
}

/**
 * 确保 artists 集合存在。
 * 🔴 2026-08-29 真机实测踩到：集合没建时 save 直接抛 -502005，
 *    店长点「一键导入」看到的是 "functions execute fail" 这种天书。
 *    云数据库不会自动建集合，但云函数可以自己建，就不用麻烦店长去控制台点。
 *    已存在时重复建会报错，忽略即可。
 */
async function ensureCollection(name) {
  try {
    await db.createCollection(name || 'artists')
  } catch (e) {
    const msg = String(e && (e.errMsg || e.message) || '')
    // 已存在（-501001 / already exist）是正常情况，其它错误才往上抛
    if (msg.indexOf('already exist') < 0 && String(e.errCode || '').indexOf('501001') < 0) {
      console.log('createCollection 返回:', e.errCode || msg)
    }
  }
}

/**
 * 取全表。化妆师是个位数量级，一次 100 条足够（真机单次 get 上限也是 100）。
 * 集合不存在时返回空数组——调用方自己决定是要降级还是先建集合。
 */
async function fetchAll() {
  try {
    const res = await db.collection('artists').limit(100).get()
    return res.data
  } catch (e) {
    if (isCollectionMissing(e)) return []
    throw e
  }
}

/** 取标签库；集合不存在时返回空数组 */
async function fetchTags() {
  try {
    const res = await db.collection('tags').limit(LIMITS.tagMax).get()
    return res.data.sort((a, b) => (a.tagId || 0) - (b.tagId || 0))
  } catch (e) {
    if (isCollectionMissing(e)) return []
    throw e
  }
}

function toPublicTag(d) {
  return { tagId: d.tagId, name: d.name || '' }
}

/**
 * 标签改名后，把引用旧名字的化妆师一并刷掉。
 * 不刷的话她们身上留着旧名字，跟标签库对不上，顾客端推荐匹配也会错。
 * @returns {number} 刷了几位
 */
async function renameOnArtists(oldName, newName) {
  const rows = await fetchAll()
  let n = 0
  for (const a of rows) {
    const list = a.specialties || []
    if (list.indexOf(oldName) < 0) continue
    // 万一新名字已经在她身上了，去重
    const next = []
    list.forEach(function (s) {
      const v = (s === oldName) ? newName : s
      if (next.indexOf(v) < 0) next.push(v)
    })
    await db.collection('artists').doc(a._id).update({ data: {
      specialties: next, updatedAt: new Date().toISOString()
    } })
    n++
  }
  return n
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const action = (event && event.action) || 'list'

  if (action === 'list') {
    // 公开：顾客端要靠它画列表，不做角色限制
    // fetchAll 自己兜了「集合不存在」→ 空表，端上会退回代码里的默认名单
    const rows = await fetchAll()
    // includeInactive 只有店长说了算：顾客不该看到已离职的人
    const wantAll = event.includeInactive === true && await isBoss(OPENID)
    const list = rows
      .filter(d => wantAll || d.active !== false)
      .map(toPublic)
      .sort((a, b) => (a.sort || 0) - (b.sort || 0))
    return { code: 0, artists: list }
  }

  // 以下动作一律仅店长。list 是唯一公开的动作，已在上面返回
  if (!await isBoss(OPENID)) return { code: -1, msg: '仅店长可管理化妆师' }

  if (action === 'save') {
    const input = event.artist
    const err = validateArtist(input)
    if (err) return { code: -1, msg: err }

    const rows = await fetchAll()
    const data = normalize(input)
    data.updatedAt = new Date().toISOString()
    data.updatedBy = OPENID

    const rawId = input.artistId
    const artistId = (rawId === undefined || rawId === null || rawId === '') ? null : Number(rawId)
    if (artistId !== null) {
      if (!Number.isInteger(artistId) || artistId <= 0) return { code: -1, msg: '化妆师参数非法' }
      const doc = rows.find(d => d.artistId === artistId)
      // 改不存在的人要拒。静默新建会让打错的 id 变成一条对不上号的幽灵记录
      if (!doc) return { code: -1, msg: '化妆师不存在' }
      await db.collection('artists').doc(doc._id).update({ data: data })
      return { code: 0, artistId: artistId, created: false }
    }

    // 新增：集合可能还没建（首次使用），云函数自己建掉，别让店长去控制台点
    await ensureCollection()
    // id 取 max+1。停用的人仍占号——回收 id 会让新人继承前任的历史排班
    const maxId = rows.reduce((m, d) => Math.max(m, Number(d.artistId) || 0), 0)
    const maxSort = rows.reduce((m, d) => Math.max(m, Number(d.sort) || 0), 0)
    data.artistId = maxId + 1
    data.sort = maxSort + 1
    data.active = true
    await db.collection('artists').add({ data: data })
    return { code: 0, artistId: data.artistId, created: true }
  }

  if (action === 'setActive') {
    const artistId = Number(event.artistId)
    if (!Number.isInteger(artistId) || artistId <= 0) return { code: -1, msg: '化妆师参数非法' }
    const active = event.active === true

    const rows = await fetchAll()
    const doc = rows.find(d => d.artistId === artistId)
    if (!doc) return { code: -1, msg: '化妆师不存在' }

    // 停用前查未完成订单：她还有活儿在身就不许停用，让店长先去改约或取消。
    // 恢复在职不受此限。
    // 🔴 必须用 count()，不能 get() 出来再数：单次 get 上限 100 条，
    //    历史订单多的化妆师，未完成的那单会掉出前 100 条 → 误判成「没有未完成订单」而放行。
    if (!active) {
      let pendingCount = 0
      try {
        const res = await db.collection('bookings').where({
          artistId: artistId,
          status: _.in(ACTIVE_STATUSES)
        }).count()
        pendingCount = res.total
      } catch (e) {
        // 订单集合还没建 = 一单都没有，可以停用
        if (!isCollectionMissing(e)) throw e
      }
      if (pendingCount > 0) {
        return {
          code: -1,
          msg: '她还有 ' + pendingCount + ' 单未完成，请先改约或取消',
          pendingCount: pendingCount
        }
      }
    }

    await db.collection('artists').doc(doc._id).update({ data: {
      active: active,
      updatedAt: new Date().toISOString(),
      updatedBy: OPENID
    } })
    return { code: 0, active: active }
  }

  if (action === 'reorder') {
    const order = event.order
    if (!Array.isArray(order) || order.length === 0) return { code: -1, msg: '排序参数非法' }
    const ids = order.map(Number)
    if (ids.some(id => !Number.isInteger(id) || id <= 0)) return { code: -1, msg: '排序参数非法' }
    if (new Set(ids).size !== ids.length) return { code: -1, msg: '排序里有重复的化妆师' }

    const rows = await fetchAll()
    const byId = {}
    rows.forEach(d => { byId[d.artistId] = d })
    // 先整体校验再写：写一半失败会留下半套顺序，比一条都不写更难排查
    for (const id of ids) if (!byId[id]) return { code: -1, msg: '化妆师不存在：' + id }
    // 必须给全量排序。只排一部分的话，没列出来的人还留着旧 sort，
    // 会和新写入的 1..n 撞号，最终顺序取决于并列时谁在前——那是没定义的行为。
    // 管理页本来就是拿整个列表调的（onMove 传全量 ids）。
    if (ids.length !== rows.length) {
      return { code: -1, msg: '排序需要包含全部化妆师（' + rows.length + ' 位）' }
    }

    const now = new Date().toISOString()
    for (let i = 0; i < ids.length; i++) {
      await db.collection('artists').doc(byId[ids[i]]._id).update({ data: {
        sort: i + 1, updatedAt: now, updatedBy: OPENID
      } })
    }
    return { code: 0, updated: ids.length }
  }

  // ===== 标签库（老板维护的候选池，化妆师的「擅长项目」从这里勾选）=====
  //
  // 🔴 化妆师身上存的是**标签名**不是 tagId：顾客端 components/artist-card 和
  //    pages/detail/detail.js 的推荐匹配都吃标签名，存 id 就得连它们一起改，
  //    改动面无谓地放大。代价是改标签名要批量刷引用它的化妆师——店里就几个人，
  //    一次循环的事（2026-08-30 用户拍板）。

  if (action === 'listTags') {
    return { code: 0, tags: (await fetchTags()).map(toPublicTag) }
  }

  if (action === 'saveTag') {
    const name = String((event.name === undefined || event.name === null) ? '' : event.name).trim()
    if (!name) return { code: -1, msg: '标签名不能为空' }
    if (name.length > LIMITS.specialtyLenMax) {
      return { code: -1, msg: '标签名不能超过 ' + LIMITS.specialtyLenMax + ' 字' }
    }

    const tags = await fetchTags()
    const rawTagId = event.tagId
    const tagId = (rawTagId === undefined || rawTagId === null || rawTagId === '') ? null : Number(rawTagId)

    // 同名去重（去空白后比）。改名时不跟自己比
    const clash = tags.find(t => String(t.name).trim() === name && t.tagId !== tagId)
    if (clash) return { code: -1, msg: '已经有「' + name + '」这个标签了' }

    if (tagId !== null) {
      if (!Number.isInteger(tagId) || tagId <= 0) return { code: -1, msg: '标签参数非法' }
      const doc = tags.find(t => t.tagId === tagId)
      if (!doc) return { code: -1, msg: '标签不存在' }
      const oldName = String(doc.name || '').trim()
      await db.collection('tags').doc(doc._id).update({ data: {
        name: name, updatedAt: new Date().toISOString(), updatedBy: OPENID
      } })
      // 改名要同步刷已引用它的化妆师，否则她们身上留着旧名字，标签库对不上
      const renamedOn = (oldName && oldName !== name) ? await renameOnArtists(oldName, name) : 0
      return { code: 0, tagId: tagId, created: false, renamedOn: renamedOn }
    }

    if (tags.length >= LIMITS.tagMax) {
      return { code: -1, msg: '标签最多 ' + LIMITS.tagMax + ' 个，先删掉不用的' }
    }
    await ensureCollection('tags')
    const maxTagId = tags.reduce((m, t) => Math.max(m, Number(t.tagId) || 0), 0)
    await db.collection('tags').add({ data: {
      tagId: maxTagId + 1, name: name,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), updatedBy: OPENID
    } })
    return { code: 0, tagId: maxTagId + 1, created: true }
  }

  if (action === 'deleteTag') {
    const tagId = Number(event.tagId)
    if (!Number.isInteger(tagId) || tagId <= 0) return { code: -1, msg: '标签参数非法' }
    const tags = await fetchTags()
    const doc = tags.find(t => t.tagId === tagId)
    if (!doc) return { code: -1, msg: '标签不存在' }

    const name = String(doc.name || '').trim()
    const users = (await fetchAll()).filter(a => (a.specialties || []).indexOf(name) >= 0)

    // 有人在用就先问一声，别闷声把标签从她们身上摘掉
    if (users.length > 0 && event.force !== true) {
      return {
        code: -1,
        msg: name + ' 还有 ' + users.length + ' 位化妆师在用',
        usedBy: users.length
      }
    }

    for (const a of users) {
      await db.collection('artists').doc(a._id).update({ data: {
        specialties: (a.specialties || []).filter(s => s !== name),
        updatedAt: new Date().toISOString(), updatedBy: OPENID
      } })
    }
    await db.collection('tags').doc(doc._id).remove()
    return { code: 0, removedFrom: users.length }
  }

  return { code: -1, msg: '未知操作：' + action }
}
