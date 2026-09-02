// 云函数：服务项目管理（doc/服务管理方案.md）
// 调用：
//   { action: 'list', includeDisabled }        list 公开——顾客端要靠它画项目列表；
//                                              includeDisabled 仅对店长生效
//   { action: 'save', service }                仅店长：带 serviceId 改，不带即新增。
//                                              改已有项目时，时长/分类不传就不动、传了才生效
//   { action: 'setEnabled', serviceId, enabled } 仅店长：上下架（不物理删）
//
// 🔴 集合权限必须设「所有用户不可读写」：项目价格是钱的事，
//    客户端能直写等于任何顾客都能把价格改成 0。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const SLOT_MINUTES = 30            // 与 data/mock.js 的时段模型一致；时长必须是它的整数倍
const VALID_CATEGORY_IDS = [1, 2, 3, 4, 5, 6]   // 化妆/套餐/发型/睫毛/修眉/教学（0=全部，不是真分类）
const LIMITS = {
  nameMax: 20, descMax: 100,
  priceMax: 99999, durationMax: 240,
  listMax: 10, listItemMax: 30
}

/** 角色判定：与 staff/artists 同一口径（业务字段 openid 优先，_openid 兼容历史） */
async function isBoss(openid) {
  const byField = await db.collection('users').where({ openid: openid, role: 'boss' }).get()
  if (byField.data.length > 0) return true
  const legacy = await db.collection('users').where({ _openid: openid, role: 'boss' }).get()
  return legacy.data.length > 0
}

function isCollectionMissing(e) {
  const code = String(e.errCode || e.code || '')
  return code.indexOf('502005') >= 0 || String(e.message || '').indexOf('not exist') >= 0
}

/** 集合不会自动建，云函数自己建掉，免得店长去控制台点（artists 踩过这个坑） */
async function ensureCollection(name) {
  try { await db.createCollection(name) } catch (e) { /* 已存在，忽略 */ }
}

async function fetchAll() {
  try {
    const res = await db.collection('services').limit(100).get()
    return res.data.sort((a, b) => (a.sort || 0) - (b.sort || 0))
  } catch (e) {
    if (isCollectionMissing(e)) return []
    throw e
  }
}

function toPublic(d) {
  return {
    serviceId: d.serviceId, name: d.name || '',
    price: d.price, originalPrice: d.originalPrice,
    duration: d.duration, slotCount: d.slotCount,
    categoryId: d.categoryId,
    desc: d.desc || '', content: d.content || [], notice: d.notice || [],
    tags: d.tags || [], hot: !!d.hot,
    rating: d.rating, sales: d.sales,
    photoFileId: d.photoFileId || '',
    enabled: d.enabled !== false, sort: d.sort || 0
  }
}

/** 字符串数组校验（服务内容 / 温馨提示） */
function checkList(v, label) {
  if (v === undefined || v === null) return null
  if (!Array.isArray(v)) return label + '格式非法'
  if (v.length > LIMITS.listMax) return label + '最多 ' + LIMITS.listMax + ' 条'
  for (const x of v) {
    if (typeof x !== 'string' || !x.trim()) return label + '不能有空条目'
    if (x.length > LIMITS.listItemMax) return label + '单条不能超过 ' + LIMITS.listItemMax + ' 字'
  }
  return null
}

/**
 * 校验。
 * 🔴 时长与分类**允许改**（2026-08-30 用户拍板放开）。
 *    我最初以为改时长会重算已排的档期所以砍掉了，核实后发现判断有误：
 *    cloudfunctions/createBooking/index.js 的撞单检测用的是订单里存的
 *    `b.totalSlotCount` 快照，不是现查项目表 —— 改时长动不到已有订单，只影响新单。
 *    唯一副作用：顾客正开着预约页时改，他那次下单可能被服务端拒（重进即可），
 *    与「下架」本来就有的特性一致。
 * `existing` 非空表示改已有项目：时长/分类**不传就不动**，传了才校验并生效。
 */
function validate(s, existing) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return '参数非法'

  const name = String(s.name === undefined || s.name === null ? '' : s.name).trim()
  if (!name) return '项目名不能为空'
  if (name.length > LIMITS.nameMax) return '项目名不能超过 ' + LIMITS.nameMax + ' 字'

  const price = Number(s.price)
  if (!Number.isInteger(price) || price < 0 || price > LIMITS.priceMax) {
    return '价格需为 0~' + LIMITS.priceMax + ' 的整数'
  }
  const orig = s.originalPrice === undefined || s.originalPrice === null ? price : Number(s.originalPrice)
  if (!Number.isInteger(orig) || orig < 0 || orig > LIMITS.priceMax) return '划线价需为整数'
  if (orig < price) return '划线价不能低于售价'

  if (String(s.desc || '').length > LIMITS.descMax) return '简介不能超过 ' + LIMITS.descMax + ' 字'
  const e1 = checkList(s.content, '服务内容'); if (e1) return e1
  const e2 = checkList(s.notice, '温馨提示'); if (e2) return e2

  const fid = String(s.photoFileId || '')
  if (fid && fid.indexOf('cloud://') !== 0) return '照片地址非法'

  const duration = Number(s.duration)
  const categoryId = Number(s.categoryId)

  // null 与 undefined 同等对待——JSON 序列化会把 undefined 变成 null 或丢掉键，
  // 只判 undefined 的话传 null 的调用方会被误判（2026-08-30 真机实测踩到）
  const sentDuration = s.duration !== undefined && s.duration !== null
  const sentCategory = s.categoryId !== undefined && s.categoryId !== null

  // 改已有项目时不传 = 不动它们（端上只改个名字是常态）；新增时必填
  if (sentDuration || !existing) {
    if (!Number.isInteger(duration) || duration <= 0 || duration > LIMITS.durationMax) {
      return '时长需为 1~' + LIMITS.durationMax + ' 的整数（分钟）'
    }
    if (duration % SLOT_MINUTES !== 0) {
      return '时长必须是 ' + SLOT_MINUTES + ' 分钟的整数倍（它决定占几格档期）'
    }
  }
  if (sentCategory || !existing) {
    if (VALID_CATEGORY_IDS.indexOf(categoryId) < 0) return '分类不存在'
  }
  return null
}

/** 只取白名单字段落库，端上塞的杂字段不污染集合 */
function normalize(s) {
  const price = Number(s.price)
  return {
    name: String(s.name).trim(),
    price: price,
    originalPrice: (s.originalPrice === undefined || s.originalPrice === null) ? price : Number(s.originalPrice),
    desc: String(s.desc || '').trim(),
    content: (s.content || []).map(x => String(x).trim()),
    notice: (s.notice || []).map(x => String(x).trim()),
    tags: (s.tags || []).map(x => String(x).trim()),
    hot: !!s.hot,
    photoFileId: String(s.photoFileId || '')
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const action = (event && event.action) || 'list'

  if (action === 'list') {
    const rows = await fetchAll()
    // includeDisabled 只有店长说了算：顾客不该看到已下架的项目
    const wantAll = event.includeDisabled === true && await isBoss(OPENID)
    return {
      code: 0,
      services: rows.filter(d => wantAll || d.enabled !== false).map(toPublic)
    }
  }

  if (!await isBoss(OPENID)) return { code: -1, msg: '仅店长可管理项目' }

  if (action === 'save') {
    const input = event.service
    const rows = await fetchAll()
    const rawId = input && input.serviceId
    const serviceId = (rawId === undefined || rawId === null || rawId === '') ? null : Number(rawId)

    let existing = null
    if (serviceId !== null) {
      if (!Number.isInteger(serviceId) || serviceId <= 0) return { code: -1, msg: '项目参数非法' }
      existing = rows.find(d => d.serviceId === serviceId)
      if (!existing) return { code: -1, msg: '项目不存在' }
    }

    const err = validate(input, existing)
    if (err) return { code: -1, msg: err }

    const data = normalize(input)
    data.updatedAt = new Date().toISOString()
    data.updatedBy = OPENID

    if (existing) {
      // 传了才动：时长变了 slotCount 要跟着重算（它决定占几格档期，不接受端上传参）
      if (input.duration !== undefined && input.duration !== null) {
        data.duration = Number(input.duration)
        data.slotCount = Math.max(1, Math.ceil(data.duration / SLOT_MINUTES))
      }
      if (input.categoryId !== undefined && input.categoryId !== null) {
        data.categoryId = Number(input.categoryId)
      }
      // 🔴 先写改价流水再改价：反过来的话写流水失败就丢了记录，
      //    而价格是钱的事，出纠纷要查得到谁什么时候改的（2026-08-30 用户拍板）
      if (data.price !== Number(existing.price)) {
        await ensureCollection('service_price_logs')
        await db.collection('service_price_logs').add({ data: {
          serviceId: serviceId, name: data.name,
          oldPrice: Number(existing.price), newPrice: data.price,
          operator: OPENID, at: new Date().toISOString()
        } })
      }
      await db.collection('services').doc(existing._id).update({ data: data })
      return { code: 0, serviceId: serviceId, created: false }
    }

    await ensureCollection('services')
    const maxId = rows.reduce((m, d) => Math.max(m, Number(d.serviceId) || 0), 0)
    const maxSort = rows.reduce((m, d) => Math.max(m, Number(d.sort) || 0), 0)
    data.serviceId = maxId + 1
    data.sort = maxSort + 1
    data.enabled = true
    data.duration = Number(input.duration)
    data.categoryId = Number(input.categoryId)
    // 占格数由时长推导，不接受端上传参——它决定档期怎么占
    data.slotCount = Math.max(1, Math.ceil(data.duration / SLOT_MINUTES))
    data.rating = Number(input.rating) || 5
    data.sales = Number(input.sales) || 0
    await db.collection('services').add({ data: data })
    return { code: 0, serviceId: data.serviceId, created: true }
  }

  if (action === 'setEnabled') {
    const serviceId = Number(event.serviceId)
    if (!Number.isInteger(serviceId) || serviceId <= 0) return { code: -1, msg: '项目参数非法' }
    const rows = await fetchAll()
    const doc = rows.find(d => d.serviceId === serviceId)
    if (!doc) return { code: -1, msg: '项目不存在' }
    // 下架不拦未完成订单：项目下架只影响「还能不能新约」，
    // 已有订单存的是快照，照常履约（与停用化妆师的口径不同，那里拦是因为要有人去做那单）
    await db.collection('services').doc(doc._id).update({ data: {
      enabled: event.enabled === true,
      updatedAt: new Date().toISOString(), updatedBy: OPENID
    } })
    return { code: 0, enabled: event.enabled === true }
  }

  if (action === 'reorder') {
    // 涵涵调项目在顾客那边的展示顺序（用户 2026-09-02）。
    // 🔴 与 cloudfunctions/artists 的 reorder 同口径 —— 那边的判据全部适用，
    //    改一处要想到另一处（两边都是「全量排序 + 先校验再写」）。
    const order = event.order
    if (!Array.isArray(order) || order.length === 0) return { code: -1, msg: '排序参数非法' }
    const ids = order.map(Number)
    if (ids.some(id => !Number.isInteger(id) || id <= 0)) return { code: -1, msg: '排序参数非法' }
    if (new Set(ids).size !== ids.length) return { code: -1, msg: '排序里有重复的项目' }

    const rows = await fetchAll()
    const byId = {}
    rows.forEach(d => { byId[d.serviceId] = d })
    // 先整体校验再写：写一半失败会留下半套顺序，比一条都不写更难排查
    for (const id of ids) if (!byId[id]) return { code: -1, msg: '项目不存在：' + id }
    // 必须给全量排序。只排一部分的话，没列出来的项目还留着旧 sort，会和新写入的
    // 1..n 撞号，最终顺序取决于并列时谁在前 —— 那是没定义的行为。
    // 管理页本来就是拿整个列表调的（onMove 传全量 ids）。
    if (ids.length !== rows.length) {
      return { code: -1, msg: '排序需要包含全部项目（' + rows.length + ' 个）' }
    }

    const now = new Date().toISOString()
    for (let i = 0; i < ids.length; i++) {
      await db.collection('services').doc(byId[ids[i]]._id).update({ data: {
        sort: i + 1, updatedAt: now, updatedBy: OPENID
      } })
    }
    return { code: 0, reordered: ids.length }
  }

  return { code: -1, msg: '未知操作：' + action }
}
