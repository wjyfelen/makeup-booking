// 云函数：店铺设置（时段规则 + 定金/取消口径）
// 调用：
//   { action: 'get' }              任何人：读规则（顾客下单要看加价和该付多少）
//   { action: 'save', rules }      仅店长：存时段规则
//   { action: 'saveBasic', basic }  仅店长：定金上限、取消截止小时
//   { action: 'saveHome', sections } 仅店长：首页模块顺序（化妆师 / 项目 谁在上面）
//
// 🔴 读是公开的、写只有店长。规则决定收多少钱，顾客能改就等于自己定价。
//
// 🔴 存之前必须校验：段数和分割点数对不上会让某些时段算不出钱。
//    这份校验与端上 utils/amount.js normalizeRules 同源，两处一致由单测守着。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const DEPOSIT_DEFAULT = 50        // 与 config.js deposit.amount 一致
const CANCEL_HOURS_DEFAULT = 2    // 与 config.js deposit.cancelDeadlineHours 一致

const RULES_ID = 'timeRules'
const BASIC_ID = 'basic'
const HOME_ID = 'homeLayout'

// 首页可排的模块。🔴 白名单写死在服务端 —— 端上传个不认识的 key 进来，
// 首页会渲染出一块空白，而且没人知道为什么（用户 2026-09-02 要的是
// 「把化妆师提到项目上面」，两块的顺序可换，不是任意模块任意排）
const HOME_SECTIONS = ['services', 'artists']
const HOME_DEFAULT = ['services', 'artists']   // 现状：项目在上、化妆师在下

/** 角色判定：与 cloudfunctions/staff 同口径（业务字段 openid 优先，兼容历史 _openid） */
async function isBoss (openid) {
  const byField = await db.collection('users').where({ openid: openid, role: 'boss' }).get()
  if (byField.data.length > 0) return true
  const legacy = await db.collection('users').where({ _openid: openid, role: 'boss' }).get()
  return legacy.data.length > 0
}

function toMinutes (hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim())
  if (!m) return -1
  const h = Number(m[1]); const mi = Number(m[2])
  if (h < 0 || h > 24 || mi < 0 || mi > 59) return -1
  return h * 60 + mi
}

function toHHMM (mins) {
  const h = Math.floor(mins / 60); const m = mins % 60
  return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m
}

/**
 * 归一化首页模块顺序。
 * 🔴 缺的补回来、不认识的丢掉 —— 存量数据只有两块，以后加了第三块模块时，
 *    老配置里没有它，不补的话新模块在涵涵改过顺序的店里永远不显示。
 */
function normalizeHome (raw) {
  const out = []
  if (Array.isArray(raw)) {
    for (const k of raw) {
      const key = String(k || '')
      if (HOME_SECTIONS.indexOf(key) >= 0 && out.indexOf(key) < 0) out.push(key)
    }
  }
  for (const k of HOME_DEFAULT) if (out.indexOf(k) < 0) out.push(k)
  return out
}

const defaultRules = () => ({ breakpoints: [], segments: [{ deposit: DEPOSIT_DEFAULT, surcharge: 0 }] })

/**
 * 校验并归一化。错误文案是**给涵涵看的**，不是给开发看的——
 * 「segments length mismatch」她看不懂该怎么办。
 */
function normalizeRules (raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, msg: '没收到规则内容' }

  const bps = Array.isArray(raw.breakpoints) ? raw.breakpoints : []
  const segs = Array.isArray(raw.segments) ? raw.segments : []

  if (bps.length > 12) return { ok: false, msg: '时间点最多 12 个，分太细自己也记不住' }

  const mins = []
  for (let i = 0; i < bps.length; i++) {
    const v = toMinutes(bps[i])
    if (v < 0) return { ok: false, msg: '「' + bps[i] + '」不是有效时间，要像 09:00 这样' }
    if (v <= 0 || v >= 24 * 60) return { ok: false, msg: '时间点要在 00:00 和 24:00 之间' }
    if (mins.length && v <= mins[mins.length - 1]) {
      return { ok: false, msg: '时间点要从早到晚排：' + bps[i] + ' 排在了 ' + bps[i - 1] + ' 后面' }
    }
    mins.push(v)
  }

  // 🔴 段数必须恰好比分割点多一个
  if (segs.length !== mins.length + 1) {
    return { ok: false, msg: mins.length + ' 个时间点应该分成 ' + (mins.length + 1) + ' 段，收到的是 ' + segs.length + ' 段' }
  }

  const out = []
  for (let j = 0; j < segs.length; j++) {
    const s = segs[j] || {}
    const dep = Number(s.deposit)
    const sur = Number(s.surcharge)
    if (!isFinite(dep) || dep < 0) return { ok: false, msg: '第 ' + (j + 1) + ' 段的定金要填 0 或正数（0 表示不用交定金）' }
    if (!isFinite(sur) || sur < 0) return { ok: false, msg: '第 ' + (j + 1) + ' 段的加价要填 0 或正数' }
    if (dep > 9999 || sur > 9999) return { ok: false, msg: '第 ' + (j + 1) + ' 段的数字太大了，是不是多打了个 0' }
    out.push({ deposit: Math.round(dep), surcharge: Math.round(sur) })
  }

  return { ok: true, rules: { breakpoints: mins.map(toHHMM), segments: out } }
}

/** 读文档，不存在返回 null（集合没建、文档没建都会抛，一律当没配过） */
async function readDoc (id) {
  try {
    const res = await db.collection('settings').doc(id).get()
    return (res && res.data) || null
  } catch (e) {
    return null
  }
}

/**
 * 写文档。settings 集合可能还没建 —— 云函数自己建掉，
 * 不麻烦涵涵去控制台点（artists 那边踩过：她看到的是 "functions execute fail" 这种天书）。
 */
async function writeDoc (id, data) {
  try {
    await db.collection('settings').doc(id).set({ data: data })
  } catch (e) {
    const msg = String((e && e.message) || e)
    if (/collection not exists|not exist/i.test(msg)) {
      try { await db.createCollection('settings') } catch (ignore) {}
      await db.collection('settings').doc(id).set({ data: data })
    } else {
      throw e
    }
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const action = (event && event.action) || 'get'

  if (action === 'get') {
    // 公开：顾客下单要看这段时间加不加价、该付多少
    const r = await readDoc(RULES_ID)
    const b = await readDoc(BASIC_ID)
    const h = await readDoc(HOME_ID)
    const norm = r ? normalizeRules(r) : { ok: false }
    return {
      code: 0,
      // 配坏了也退默认值 —— 宁可按现有口径收，不能算错钱
      rules: norm.ok ? norm.rules : defaultRules(),
      rulesBroken: !!(r && !norm.ok),
      basic: {
        depositAmount: (b && Number(b.depositAmount) > 0) ? Number(b.depositAmount) : DEPOSIT_DEFAULT,
        cancelDeadlineHours: (b && Number(b.cancelDeadlineHours) >= 0) ? Number(b.cancelDeadlineHours) : CANCEL_HOURS_DEFAULT
      },
      // 首页模块顺序。配坏了退默认 —— 顺序错了顶多不好看，
      // 但少一块 / 多一块空白会让顾客以为页面挂了
      home: normalizeHome(h && h.sections)
    }
  }

  if (!await isBoss(OPENID)) return { code: -1, msg: '仅店长可改店铺设置' }

  if (action === 'save') {
    const norm = normalizeRules(event.rules)
    if (!norm.ok) return { code: -1, msg: norm.msg }
    await writeDoc(RULES_ID, Object.assign({}, norm.rules, {
      updatedBy: OPENID, updatedAt: new Date().toISOString()
    }))
    // 🔴 返回归一化后的结果，让页面拿服务端的版本刷新 ——
    //    不然页面显示的是她填的原始值，和实际生效的可能不一样
    return { code: 0, rules: norm.rules }
  }

  if (action === 'saveBasic') {
    const b = event.basic || {}
    const dep = Number(b.depositAmount)
    const hrs = Number(b.cancelDeadlineHours)
    if (!isFinite(dep) || dep <= 0 || dep > 9999) return { code: -1, msg: '定金上限要填正数' }
    if (!isFinite(hrs) || hrs < 0 || hrs > 168) return { code: -1, msg: '取消截止小时要填 0~168（一周）之间' }
    const data = {
      depositAmount: Math.round(dep),
      cancelDeadlineHours: Math.round(hrs * 10) / 10,
      updatedBy: OPENID, updatedAt: new Date().toISOString()
    }
    await writeDoc(BASIC_ID, data)
    return { code: 0, basic: { depositAmount: data.depositAmount, cancelDeadlineHours: data.cancelDeadlineHours } }
  }

  if (action === 'saveHome') {
    const sections = normalizeHome(event.sections)
    // normalizeHome 会把不认识的丢掉、缺的补回来，所以这里不会存出坏数据。
    // 但要挡住「传了个完全无效的数组」——那说明端上有 bug，别静默存成默认值
    if (!Array.isArray(event.sections) || event.sections.length === 0) {
      return { code: -1, msg: '首页模块顺序不能为空' }
    }
    await writeDoc(HOME_ID, {
      sections: sections, updatedBy: OPENID, updatedAt: new Date().toISOString()
    })
    return { code: 0, home: sections }
  }

  return { code: -1, msg: '未知操作：' + action }
}
