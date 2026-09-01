// utils/amount.js — 一单钱怎么算，唯一实现在这里
//
// 覆盖三件事（doc/金额与时段规则方案.md）：
//   ① 时段加价     价目表注 4，按订单开始时间命中某一段
//   ② 时段定金     「9 点到 18 点定金 50，18 点之后定金 0」（用户 2026-09-01）
//   ③ 金额明细     项目小计 / 加价 / 应收合计 / 预收 / 尾款应收 —— 落在订单上
//
// 🔴 云函数 cloudfunctions/createBooking 不能 require ../utils，那边有一份同源实现，
//    两边一致由 test/lifecycle-test.js 断言守着。改这里必须改那里。

/**
 * 时段规则的默认值 —— 全天一档，定金走 config 的上限，不加价。
 * 涵涵没配过时就是这个（等于现在的行为，上线不改变任何既有口径）。
 */
function defaultRules(depositAmount) {
  return {
    breakpoints: [],                                  // 空 = 全天一段
    segments: [{ deposit: Number(depositAmount) || 0, surcharge: 0 }]
  };
}

/** 'HH:MM' → 当天第几分钟。非法返回 -1 */
function toMinutes(hhmm) {
  var m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return -1;
  var h = Number(m[1]);
  var min = Number(m[2]);
  if (h < 0 || h > 24 || min < 0 || min > 59) return -1;
  return h * 60 + min;
}

/** 当天第几分钟 → 'HH:MM'（用于把段边界显示给人看） */
function toHHMM(mins) {
  var h = Math.floor(mins / 60);
  var m = mins % 60;
  return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
}

/**
 * 校验并归一化规则。**存之前和读之后都要过一遍**——
 * 云端存的东西可能被手改过，段数和分割点数对不上就会算错钱。
 *
 * @returns {{ok: boolean, msg?: string, rules?: object}}
 */
function normalizeRules(raw, depositAmount) {
  var fallback = defaultRules(depositAmount);
  if (!raw || typeof raw !== 'object') return { ok: true, rules: fallback };

  var bps = Array.isArray(raw.breakpoints) ? raw.breakpoints.slice() : [];
  var segs = Array.isArray(raw.segments) ? raw.segments.slice() : [];

  // 分割点：格式合法、严格升序、不含首尾
  var mins = [];
  for (var i = 0; i < bps.length; i++) {
    var v = toMinutes(bps[i]);
    if (v < 0) return { ok: false, msg: '时间点「' + bps[i] + '」格式不对，要 HH:MM' };
    if (v <= 0 || v >= 24 * 60) return { ok: false, msg: '分割点要在 00:00 和 24:00 之间' };
    if (mins.length && v <= mins[mins.length - 1]) {
      return { ok: false, msg: '时间点要从早到晚排，' + bps[i] + ' 排在了 ' + bps[i - 1] + ' 后面' };
    }
    mins.push(v);
  }

  // 🔴 段数必须恰好比分割点多一个。少一个就有时段算不出钱，多一个就有段永远命中不到
  if (segs.length !== mins.length + 1) {
    return { ok: false, msg: '有 ' + mins.length + ' 个分割点就该有 ' + (mins.length + 1) + ' 段，现在是 ' + segs.length + ' 段' };
  }

  var out = [];
  for (var j = 0; j < segs.length; j++) {
    var s = segs[j] || {};
    var dep = Number(s.deposit);
    var sur = Number(s.surcharge);
    if (!isFinite(dep) || dep < 0) return { ok: false, msg: '第 ' + (j + 1) + ' 段的定金要是 0 或正数' };
    if (!isFinite(sur) || sur < 0) return { ok: false, msg: '第 ' + (j + 1) + ' 段的加价要是 0 或正数' };
    out.push({ deposit: Math.round(dep), surcharge: Math.round(sur) });
  }

  return { ok: true, rules: { breakpoints: mins.map(toHHMM), segments: out } };
}

/**
 * 按订单开始时间找命中哪一段。
 *
 * 🔴 判据是**开始时间**，不是订单覆盖到的所有时段。价目表原文「**预约**早 9:00-10:00 加收 20 元」,
 *    「预约」指的就是预约的那个时刻。一单只命中一段，不叠加。
 *    （按覆盖时段判会让 9:30 起做到 11:00 的单同时命中两段，凭空需要定义叠加或优先级。）
 *
 * 段的边界是**左闭右开**：分割点 09:00 意味着 09:00 那一单属于后一段。
 * 涵涵说「9 点到 18 点定金 50」，9:00 整那单要收 50，所以 09:00 归后段——符合她的说法。
 *
 * @param {string} startTime 'HH:MM'
 * @param {object} rules 已归一化的规则
 * @returns {{index: number, from: string, to: string, deposit: number, surcharge: number}}
 */
function segmentOf(startTime, rules) {
  var t = toMinutes(startTime);
  var bps = (rules && rules.breakpoints) || [];
  var segs = (rules && rules.segments) || [{ deposit: 0, surcharge: 0 }];

  var idx = 0;
  if (t >= 0) {
    for (var i = 0; i < bps.length; i++) {
      if (t >= toMinutes(bps[i])) idx = i + 1;
    }
  }
  if (idx >= segs.length) idx = segs.length - 1;

  var seg = segs[idx] || { deposit: 0, surcharge: 0 };
  return {
    index: idx,
    from: idx === 0 ? '00:00' : bps[idx - 1],
    to: idx === bps.length ? '24:00' : bps[idx],
    deposit: Number(seg.deposit) || 0,
    surcharge: Number(seg.surcharge) || 0
  };
}

/**
 * 算出一单的完整金额明细。**这份结果要原样落到订单上作为快照**——
 * 之后涵涵改规则、改价，已下的单按快照执行（和「改价只影响新单」同源）。
 *
 * @param {number} itemsSubtotal 项目小计（多项目累加，用下单时的价格）
 * @param {string} startTime 订单开始时间 'HH:MM'
 * @param {object} rules 时段规则（未归一化也行，这里会兜）
 * @param {number} depositFallback 没有规则时的定金上限（config.deposit.amount）
 */
function computeAmount(itemsSubtotal, startTime, rules, depositFallback) {
  var sub = Math.max(0, Math.round(Number(itemsSubtotal) || 0));
  var norm = normalizeRules(rules, depositFallback);
  var r = norm.ok ? norm.rules : defaultRules(depositFallback);
  var seg = segmentOf(startTime, r);

  var total = sub + seg.surcharge;

  // 🔴 min(定金, 合计) —— 2026-08-28 拍板：¥38 的卷发不该收 ¥50 定金，低价直接全额预收。
  //    用户 2026-09-01 确认保留这条口径。
  var prepaid = Math.min(seg.deposit, total);
  if (prepaid < 0) prepaid = 0;

  return {
    itemsSubtotal: sub,
    surcharge: seg.surcharge,
    surchargeNote: seg.surcharge > 0
      ? (seg.from + '~' + seg.to + ' 加收 ¥' + seg.surcharge)
      : '',
    total: total,
    prepaid: prepaid,
    balanceDue: total - prepaid,
    // 事后对账用：命中的是哪一段、那段配的定金是多少（≠ prepaid，prepaid 被 min 夹过）
    depositRule: seg.deposit,
    ruleSegment: seg.from + '-' + seg.to,
    // 派生标记，端上文案要用，存下来省得每处重算
    noPrepay: prepaid === 0,          // 免定金：直接约上，不走待支付
    fullPrepay: prepaid > 0 && prepaid >= total   // 全额预收：没有尾款
  };
}

/**
 * 老订单没有 amount 字段时，从既有字段现推一份出来。
 * 🔴 只在读取时兜底，**不回写老数据**——没有必须改的理由，
 *    而且改数据得在代码上线之后（不然刷完又被旧代码写回去）。
 */
function amountOf(order, depositFallback) {
  // 🔴 字段名是 `bill` 不是 `amount`：`order.amount` 早已被占用为「订单金额」的**数字**
  //    （cloudfunctions/createBooking/index.js:208 写入，utils/util.js:125 靠
  //    `typeof order.amount === 'number'` 读它）。拿 amount 装明细对象会让那行返回一个对象。
  if (order && order.bill && typeof order.bill === 'object') return order.bill;

  var total = Math.max(0, Math.round(Number(order && order.totalPrice) || 0));
  var prepaid = Number(order && order.deposit);
  if (!isFinite(prepaid) || prepaid < 0) prepaid = Math.min(Number(depositFallback) || 0, total);
  if (prepaid > total) prepaid = total;

  return {
    itemsSubtotal: total,      // 老单没有加价，小计就等于合计
    surcharge: 0,
    surchargeNote: '',
    total: total,
    prepaid: prepaid,
    balanceDue: total - prepaid,
    depositRule: prepaid,
    ruleSegment: '',
    noPrepay: prepaid === 0,
    fullPrepay: prepaid > 0 && prepaid >= total,
    legacy: true               // 标记：这是推出来的，不是下单时算的
  };
}

/**
 * 一单收了几笔、还差多少 —— 收款记录的唯一解读入口。
 *
 * 用户 2026-09-01 问「怎么在 0 元或 50 元基础上继续付款」。答案是：
 * 一个订单存**多笔**收款记录，「付尾款」就是往里加一笔。两种途径进同一个数组：
 *   · 顾客在小程序点「付尾款」→ 走 utils/pay.js，method 'wechat'，by 'customer'
 *   · 到店给现金 / 扫个人码  → 涵涵登记，method 'cash' | 'transfer' | 'waived'，by 'boss'
 * 所以账只有一份，不管钱从哪条路进来。
 *
 * @param {object} order 订单（读 order.bill 与 order.payments）
 * @param {number} depositFallback 老单兜底用的定金上限
 */
function settlementOf(order, depositFallback) {
  var amt = amountOf(order, depositFallback);
  var list = (order && Array.isArray(order.payments)) ? order.payments : [];

  var paid = 0;
  var waived = 0;
  for (var i = 0; i < list.length; i++) {
    var v = Number(list[i] && list[i].amount) || 0;
    if (v <= 0) continue;
    // 免收的钱不是收入，但它同样让这单「不欠了」——两个数分开记。
    // 合在一起会让涵涵以后看营收时把送出去的当成收到的。
    if (list[i].method === 'waived') waived += v;
    else paid += v;
  }

  var settled = paid + waived;
  var due = amt.total - settled;
  if (due < 0) due = 0;                    // 多收了不算负债，差额由 note 说明

  return {
    total: amt.total,
    paid: paid,                            // 真收到的钱
    waived: waived,                        // 免收 / 抹零掉的
    settled: settled,                      // 已了结 = 收到 + 免收
    due: due,                              // 还差多少
    isSettled: settled >= amt.total,
    overpaid: Math.max(0, settled - amt.total),
    count: list.length,
    // 🔴 免定金的单一开始 payments 是空的、due = total，但它**不是**「待支付」——
    //    没有任何钱是下单时必须付的。这个标记给端上判文案用。
    noPrepayRequired: amt.prepaid === 0
  };
}

module.exports = {
  defaultRules: defaultRules,
  settlementOf: settlementOf,
  normalizeRules: normalizeRules,
  segmentOf: segmentOf,
  computeAmount: computeAmount,
  amountOf: amountOf,
  toMinutes: toMinutes,
  toHHMM: toHHMM
};
