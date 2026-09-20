// pages/orders/orders.js - 订单管理页（PRD 3.6 / 4.1 / 4.4 / 5.4 / 5.5）
// 状态 Tab：全部/待支付/待确认/已确认/已完成/已取消
// 定金为主金额（¥50 · 未支付/已支付/已退还/未退还），尾款到店付
const app = getApp();
const util = require('../../utils/util.js');
const amount = require('../../utils/amount.js');   // 金额明细 / 收款流水
const mock = require('../../data/mock.js');   // 改派要列在职化妆师
const config = require('../../config.js');   // 改约要读可约天数
const refund = require('../../utils/refund.js');

Page({
  data: {
    bookings: [],
    activeTab: 'all',
    isBoss: false,
    tabs: [
      { key: 'all', label: '全部' },
      { key: 'unpaid', label: '待支付' },   // 正常流程不会留下待支付单；仅付款中断网/闪退时出现
      { key: 'pending', label: '待确认' },
      { key: 'confirmed', label: '已确认' },
      { key: 'completed', label: '已完成' },
      { key: 'cancelled', label: '已取消' },
      { key: 'no_show', label: '未到店' }
    ],
    // 按化妆师筛（仅老板）。0 = 全部。涵涵要回答「今天我自己做哪几单」，
    // 原来只能在全店订单里一条条翻（2026-08-30 用户提出）
    artistFilter: 0,
    artistOptions: [],
    artistIndex: 0
  },

  // 角色与订单列表合并为一次 setData
  // （官方《合理使用 setData》§2「对连续的 setData 调用尽可能的进行合并」）。
  /**
   * 先用本地缓存立即渲染，再等云数据回来更新（官方《首屏渲染优化》§6「缓存请求数据」）。
   * 原来把渲染放在 then 里 → 云函数冷启动那 0.5~1s 页面全白，切页面像卡住。
   */
  onShow() {
    // tabBar 选中态按**路径**同步（三种角色的 tab 顺序不同，写死下标必然错位）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().refresh();
      this.getTabBar().setActive('/pages/orders/orders');
    }
    this.setData(Object.assign({ isBoss: app.isBoss() }, this.buildBookingList(this.data.activeTab)));
    app.loadBookings()
      .then(() => this.setData(Object.assign({ isBoss: app.isBoss() }, this.buildBookingList(this.data.activeTab))))
      .catch((err) => util.showToast(err.message || '订单加载失败'));
  },

  /**
   * 操作（支付/取消/接单/完成/退款）后的刷新：**必须强制重新拉**。
   * 🔴 不 force 会复用「操作之前」发出的在途请求（app.loadBookings 的并发合流），
   * 拿回旧数据覆盖本地 → 界面看着像「点了没反应」（2026-08-28 用户报「取消不生效」的根因）。
   */
  loadBookings() {
    app.loadBookings(true).then(() => this.filterBookings())
      .catch((err) => util.showToast(err.message || '订单加载失败'));
  },

  // 切 Tab 是高频操作：Tab 与列表一次传完，不拆成两次
  switchTab(e) {
    const activeTab = e.currentTarget.dataset.tab;
    this.setData(Object.assign({ activeTab }, this.buildBookingList(activeTab)));
  },

  filterBookings() {
    this.setData(this.buildBookingList(this.data.activeTab));
  },

  /**
   * 这单该显示成哪个顾客。
   * 🔴 没填称呼时必须兜一个能区分的标识，不能空着——老板一屏订单全是
   * 「化妆师：涵涵」，认不出谁是谁就等于没这功能（2026-08-30 用户报障）。
   * 历史订单没有 customerName 字段，全靠 openid 尾号兜底。
   */
  customerLabelOf(b) {
    const name = String((b && b.customerName) || '').trim();
    if (name) return name;
    const oid = String((b && b._openid) || '');
    return oid ? ('顾客 ' + oid.slice(-6)) : '未留称呼';
  },

  /**
   * 组装订单列表补丁 —— 纯计算，不碰 setData（规范 §2.1）
   * @param {string} activeTab 当前状态 Tab
   * @returns {Object} { bookings }
   */
  buildBookingList(activeTab) {
    const all = app.getOrdersByRole();
    // 两个筛选是「与」关系：状态 × 化妆师
    const aid = Number(this.data.artistFilter) || 0;
    const filtered = all
      .filter(b => activeTab === 'all' || b.status === activeTab)
      .filter(b => aid === 0 || Number(b.artistId) === aid);
    // 只有老板需要看「这单是谁的」；顾客看自己的单，这一行没意义
    const isBoss = app.isBoss();

    const list = filtered.map(b => ({
      ...b,
      showCustomer: isBoss,
      customerLabel: this.customerLabelOf(b),
      // 手机号：老板和该单化妆师要靠它联系顾客（改派、改时间、没到店）。
      // 数据隔离已经在 listBookings 做了（角色三档），这里只管显示。
      customerPhone: String(b.customerPhone || ''),
      statusText: util.getStatusText(b.status),
      statusColor: util.getStatusColor(b.status),
      depositText: util.getDepositText(b.depositStatus, b.payMode),
      depositColor: util.getDepositColor(b.depositStatus, b.payMode),
      refundDesc: util.getRefundDesc(b),
      // 项目清单与金额口径统一走 util（兼容多项目与旧单结构，PRD 5.4 定金抵扣尾款）
      servicesText: util.orderServicesText(b),
      serviceItems: util.orderServices(b),
      orderAmount: util.orderAmount(b),
      balanceDue: util.orderBalanceDue(b),
      // 卡片头那行只说项目本身。金额一律看下面的明细块 ——
      // 原来这里写「订单金额 ¥X · 定金抵扣后尾款 ¥Y」，既和明细重复，
      // 又对免定金的单表述错误（没有定金可抵扣）。08-31 截图实测发现。
      headSub: (util.orderServices(b) || []).length > 1
        ? (util.orderServices(b).length + ' 个项目 · 共 ' + (b.totalDuration || 0) + ' 分钟')
        : ((b.totalDuration || 0) + ' 分钟'),
      // 金额明细与收款流水（doc/金额与时段规则方案.md）。
      // 老单没有 bill 字段，amountOf 会现推一份兜底，不回写老数据。
      ...this.moneyOf(b)
    }));

    return { bookings: list, artistOptions: this.buildArtistOptions(all) };
  },

  /**
   * 顺手补订阅授权。
   *
   * 🔴 必须在 bindtap 处理函数里**同步**调用第一句：微信要求
   *    requestSubscribeMessage 由用户点击手势触发（放异步回调里报
   *    "can only be invoked by user TAP gesture"，booking.js 踩过）。
   *
   * 为什么这里也要请求：一次授权只能发一条。下单时占了 3 个额度
   * （接单结果/退款结果/24h 提醒），顾客每做一次操作就是一次补额度的机会 ——
   * 不补的话她后面的通知就真的发不出去了。
   *
   * 同意/拒绝/没配模板都不影响后续流程：通知是增值，不是门槛。
   */
  topUpSubscribe(keys) {
    if (!wx.requestSubscribeMessage) return;
    const tmpls = config.subscribeTmpl || {};
    const ids = (keys || []).map(k => tmpls[k]).filter(Boolean).slice(0, 3);
    if (!ids.length) return;
    wx.requestSubscribeMessage({ tmplIds: ids, complete: () => {} });
  },

  /**
   * 打给顾客。老板和该单化妆师都能打 —— 改派、改时间、没到店都要联系人。
   * 🔴 顾客那边不显示这个按钮：她自己的号码没必要打给自己，
   *    而别人的单她压根拿不到（listBookings 只返她自己的）。
   */
  onCallCustomer(e) {
    const phone = String(e.currentTarget.dataset.phone || '');
    if (!phone) return;
    wx.makePhoneCall({ phoneNumber: phone, fail: () => {} });
  },

  /**
   * 一单的钱：明细 + 收了几笔 + 还差多少。
   *
   * 🔴 「免定金」和「未支付」要分清楚：前者不用交钱（灰色），
   *    后者是待办（红色）。混在一起会让顾客以为自己欠钱、
   *    或者让涵涵以为顾客还没付。
   */
  moneyOf(b) {
    const dep = (app.globalData.shopBasic && app.globalData.shopBasic.depositAmount) || config.deposit.amount;
    const bill = amount.amountOf(b, dep);
    const st = amount.settlementOf(b, dep);
    const isBoss = app.isBoss();

    return {
      bill: bill,
      paidTotal: st.paid,
      waivedTotal: st.waived,
      dueTotal: st.due,
      isSettled: st.isSettled,
      // 流水给人看的形态
      payRows: (b.payments || []).map(p => ({
        amount: p.amount,
        label: this.methodLabel(p.method) + (p.by === 'boss' ? '（店长登记）' : ''),
        note: p.note || '',
        at: util.formatDateTime ? util.formatDateTime(p.at) : String(p.at || '').slice(5, 16).replace('T', ' '),
        isWaived: p.method === 'waived'
      })),
      // 顾客：还差钱且单没取消 → 能付尾款。免定金的单一开始就能付（她想提前付清）
      canPayBalance: !isBoss && st.due > 0 && ['pending', 'confirmed', 'completed'].indexOf(b.status) >= 0,
      // 老板：还差钱 → 能登记到店收的
      canSettle: isBoss && st.due > 0 && ['pending', 'confirmed', 'completed', 'no_show'].indexOf(b.status) >= 0,
      // 尾款未结的提示：不强制结清才能完成（涵涵可能先点完成再补登记），
      // 但得让她看得见，否则「不强制」等于「永远不登记」
      showUnsettled: st.due > 0 && ['completed', 'no_show'].indexOf(b.status) >= 0
    };
  },

  methodLabel(m) {
    return { wechat: '微信支付', simulate: '模拟支付', cash: '现金', transfer: '转账', waived: '免收' }[m] || '收款';
  },

  /** 顾客付尾款 */
  onPayBalance(e) {
    const id = e.currentTarget.dataset.id;
    const row = (this.data.bookings || []).find(b => b.id === id);
    if (!row) return;
    wx.showModal({
      title: '付尾款',
      content: '还差 ¥' + row.dueTotal + '，现在付掉？',
      confirmText: '去支付',
      success: (res) => {
        if (!res.confirm) return;
        app.payBalance(id)
          .then(() => { util.showToast('已付清', 'success'); this.loadBookings(); })
          .catch((err) => util.showToast((err && err.message) || '支付失败'));
      }
    });
  },

  /**
   * 老板登记到店收的钱。
   * 先选方式，再确认金额 —— 大多数时候就是「还差多少」原样收掉，
   * 所以默认值给足，少让她打字。
   */
  onSettleTap(e) {
    const id = e.currentTarget.dataset.id;
    const row = (this.data.bookings || []).find(b => b.id === id);
    if (!row) return;
    const due = row.dueTotal;

    wx.showActionSheet({
      itemList: ['收现金 ¥' + due, '扫码/转账 ¥' + due, '收了别的金额…', '这单免收 ¥' + due],
      success: (res) => {
        const i = res.tapIndex;
        if (i === 0) return this.doSettle(id, 'cash', due, '');
        if (i === 1) return this.doSettle(id, 'transfer', due, '');
        if (i === 3) {
          wx.showModal({
            title: '免收 ¥' + due,
            content: '这单不收了，写一句原因（对账时要用）',
            editable: true,
            placeholderText: '比如：老客送的 / 做坏了',
            success: (r) => {
              if (!r.confirm) return;
              const note = String(r.content || '').trim();
              if (!note) { util.showToast('免收要写原因'); return; }
              this.doSettle(id, 'waived', due, note);
            }
          });
          return;
        }
        // 收了别的金额：金额和原因分两步问（一个弹窗塞不下两个输入框）
        wx.showModal({
          title: '实收多少',
          content: '应收 ¥' + due + '，实际收了多少？',
          editable: true,
          placeholderText: '只填数字',
          success: (r) => {
            if (!r.confirm) return;
            const v = Number(String(r.content || '').replace(/[^\d.]/g, ''));
            if (!isFinite(v) || v <= 0) { util.showToast('金额要填数字'); return; }
            if (v === due) return this.doSettle(id, 'cash', v, '');
            wx.showModal({
              title: '和应收不一样',
              content: '应收 ¥' + due + '，实收 ¥' + v + '。写一句原因，不然以后对不上账。',
              editable: true,
              placeholderText: '比如：抹零 / 老客优惠 / 补收',
              success: (r2) => {
                if (!r2.confirm) return;
                const note = String(r2.content || '').trim();
                if (!note) { util.showToast('差额要写原因'); return; }
                this.doSettle(id, 'cash', v, note);
              }
            });
          }
        });
      }
    });
  },

  doSettle(id, method, amt, note) {
    return app.settleBalance(id, method, amt, note)
      .then(() => { util.showToast('已登记', 'success'); this.loadBookings(); })
      .catch((err) => util.showToast((err && err.message) || '登记失败'));
  },

  /**
   * 化妆师筛选的候选。
   * 🔴 只列**订单里真出现过的**人：没单的人列出来是干扰；
   *    已停用但有历史单的要保留（否则那些单筛不出来）。
   * 带上各自单数，老板一眼看出谁忙。
   */
  buildArtistOptions(all) {
    const seen = [];
    (all || []).forEach((b) => {
      const id = Number(b.artistId);
      if (!id) return;
      const hit = seen.find(x => x.id === id);
      if (hit) { hit.count += 1; return; }
      seen.push({ id: id, name: b.artistName || ('化妆师 ' + id), count: 1 });
    });
    seen.sort((a, b) => b.count - a.count);
    // pickerLabel 给下拉里显示（picker 的 range-key 只认一个字段，拼好带上单数）
    return [{ id: 0, name: '全部化妆师', count: (all || []).length }].concat(seen)
      .map(o => Object.assign({}, o, { pickerLabel: o.name + '（' + o.count + ' 单）' }));
  },

  /** picker 只给出下标，转成 id 后交给同一套筛选逻辑——事件适配与业务逻辑分开 */
  onArtistPickerChange(e) {
    const i = Number(e.detail.value) || 0;
    const opt = (this.data.artistOptions || [])[i];
    if (!opt) return;
    this.onArtistFilterChange({ currentTarget: { dataset: { id: opt.id } } });
  },

  /** 切换化妆师筛选。状态筛选保持不动（两个维度独立） */
  onArtistFilterChange(e) {
    const id = Number(e.currentTarget.dataset.id) || 0;
    this.data.artistFilter = id;   // buildBookingList 读的是 this.data，先就位
    const patch = this.buildBookingList(this.data.activeTab);
    const idx = Math.max(0, (patch.artistOptions || []).findIndex(o => Number(o.id) === id));
    this.setData(Object.assign({ artistFilter: id, artistIndex: idx }, patch));
  },

  // 顾客：支付定金（待支付 → 已支付待确认，PRD 3.6）
  onPayBooking(e) {
    const id = e.currentTarget.dataset.id;
    util.showLoading('拉起支付中...');
    app.payDeposit(id)
      .then(() => {
        util.hideLoading();
        util.showToast('定金支付成功', 'success');
        this.loadBookings();
      })
      .catch((err) => { util.hideLoading(); util.showToast(err.message || '支付未完成'); });
  },

  // 顾客/老板：取消预约（PRD 3.6：取消前弹窗明示退款结果，确认后执行）
  onCancelBooking(e) {
    // 🔴 贴着点击手势补授权：这一单马上要发「退款结果」，没额度就发不出去
    this.topUpSubscribe(['refundResult']);
    const id = e.currentTarget.dataset.id;
    const order = (app.globalData.bookings || []).find(b => b.id === id);
    // 不再静默返回：找不到订单时给出提示并刷新，否则用户只看到「点了没反应」
    if (!order) { util.showToast('订单信息已更新，请重试'); this.loadBookings(); return; }
    const tips = refund.buildCancelTips(order);
    wx.showModal({
      title: tips.title,
      content: tips.content,
      confirmText: tips.actionText,
      cancelText: '再想想',
      confirmColor: tips.danger ? '#FF4D4F' : '#A2664A',
      success: (res) => {
        if (!res.confirm) return;
        const by = this.data.isBoss ? 'boss' : 'customer';
        util.showLoading('处理中...');
        app.cancelOrder(id, { by: by, reason: by === 'boss' ? '老板取消' : '顾客取消' })
          .then(() => {
            util.hideLoading();
            this.loadBookings();
            util.showToast('已取消', 'success');
          })
          .catch((err) => { util.hideLoading(); util.showToast(err.message || '取消失败'); });
      }
    });
  },

  // 老板：接单（待确认 → 已确认，PRD 4.4）
  onAcceptOrder(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: '确认接单',
      content: '确认接下此单？',
      confirmColor: '#A2664A',
      success: (res) => {
        if (!res.confirm) return;
        app.acceptOrder(id)
          .then(() => { util.showToast('已接单', 'success'); this.loadBookings(); })
          .catch((err) => util.showToast(err.message || '接单失败'));
      }
    });
  },

  /**
   * 改约：只改时间不换人（换人走改派）。两步——先选日期、再选时段。
   *
   * 🔴 可用时段必须走服务端 occupancy：顾客只看得到自己的单，
   *    本地算的话别人占的格子看不见，会让她选到已经被约走的时间
   *    （提交时服务端会拒，但让用户白选一次很差）。
   * 顾客和老板都能发起（用户拍板 A）；距开始不足 2 小时时服务端只放行老板（拍板 C），
   * 顾客点了会收到「请联系店家」的提示。
   */
  onReschedule(e) {
    // 改约后会给老板发「订单已改约」、给化妆师发「有变动」——那两条不占顾客额度；
    // 顾客自己要收的是改约后的确认，顺手补一次 confirm 的额度
    this.topUpSubscribe(['confirm']);
    const id = e.currentTarget.dataset.id;
    const order = (app.getOrdersByRole() || []).find(b => b.id === id);
    if (!order) return Promise.resolve();

    // getFutureDates 返回 { date, month, day, weekDay, isToday, isTomorrow }，没有 label，自己拼
    const label = (d) => d.isToday ? ('今天 ' + d.month + '月' + d.day + '日')
      : d.isTomorrow ? ('明天 ' + d.month + '月' + d.day + '日')
      : (d.month + '月' + d.day + '日 ' + d.weekDay);
    const dates = util.getFutureDates(config.booking.futureDays).map(d => Object.assign({}, d, { label: label(d) }));
    return new Promise((resolve) => {
      wx.showActionSheet({
        itemList: dates.slice(0, 10).map(d => d.label),
        success: (res) => resolve(dates[res.tapIndex]),
        fail: () => resolve(null)
      });
    }).then((day) => {
      if (!day) return null;
      // 拉那天该化妆师的占用，算出还能排下这单的起始格
      return this.loadFreeSlots(order, day).then((slots) => ({ day, slots }));
    }).then((picked) => {
      if (!picked) return;
      const { day, slots } = picked;
      if (!slots.length) { util.showToast('这天没有能排下的时段了'); return; }
      return new Promise((resolve) => {
        wx.showActionSheet({
          itemList: slots.map(s => s + ' ~ ' + mock.calcEndTime(s, order.totalSlotCount || 1)),
          success: (res) => resolve(slots[res.tapIndex]),
          fail: () => resolve(null)
        });
      }).then((startTime) => {
        if (!startTime) return;
        return app.rescheduleOrder(id, { date: day.date, startTime: startTime, dateLabel: day.label })
          .then(() => { util.showToast('已改约', 'success'); this.loadBookings(); })
          // 服务端拒绝的原因（临期 / 没排班 / 被约走）原样透出来
          .catch((err) => util.showToast((err && err.message) || '改约失败'));
      });
    });
  },

  /**
   * 算某天该化妆师还能排下这一单的起始格。
   * 云模式走服务端 occupancy（脱敏占用，任何人可查）；本地模式用本机订单。
   * @returns {Promise<string[]>} 可选的起始时段
   */
  loadFreeSlots(order, day) {
    const artistId = Number(order.artistId);
    const need = Number(order.totalSlotCount) || 1;
    const schedule = mock.getArtistSchedule(artistId);
    const weekday = new Date(day.date + 'T00:00:00+08:00').getDay();
    const daySlots = (schedule || {})[String(weekday)] || [];

    // getBookedSlots(bookings, artistId, date)——先把自己这一单排除掉，
    // 否则改约时会把自己现在占的格子当成「被占」，改不到附近的时段
    const toBooked = (list) => mock.getBookedSlots(
      (list || []).filter(b => b.id !== order.id).map(b => Object.assign({}, b, { artistId: Number(b.artistId) })),
      artistId, day.date);

    if (!app.isCloudData()) {
      return Promise.resolve(mock.getAvailableSlots(daySlots, toBooked(app.globalData.bookings || []), need));
    }
    return app.callData('listBookings', { scope: 'occupancy', date: day.date })
      .then((r) => (r.occupancy || []).map(o => ({
        id: o.id, artistId: o.artistId, date: day.date,
        startTime: o.startTime, totalSlotCount: o.totalSlotCount, status: o.status
      })))
      .then((list) => mock.getAvailableSlots(daySlots, toBooked(list), need))
      .catch(() => mock.getAvailableSlots(daySlots, [], need));
  },

  /**
   * 老板：改派（换化妆师）。只换人不动时间，改时间走改约。
   * 候选人排除当前这位——改派给自己没意义，服务端也会拒。
   */
  onReassign(e) {
    const id = e.currentTarget.dataset.id;
    const order = (app.getOrdersByRole() || []).find(b => b.id === id);
    if (!order) return Promise.resolve();
    const others = mock.getArtists().filter(a => Number(a.id) !== Number(order.artistId));
    if (!others.length) { util.showToast('没有别的化妆师可改派'); return Promise.resolve(); }

    return new Promise((resolve) => {
      wx.showActionSheet({
        itemList: others.map(a => a.name + '（' + a.title + '）'),
        success: (res) => resolve(others[res.tapIndex]),
        fail: () => resolve(null)
      });
    }).then((picked) => {
      if (!picked) return;
      return app.reassignOrder(id, {
        artistId: Number(picked.id), artistName: picked.name, artistTitle: picked.title
      })
        .then(() => { util.showToast('已改派给' + picked.name, 'success'); this.loadBookings(); })
        // 服务端会告诉你为什么不行（没排班 / 被约走了），原样透出来
        .catch((err) => util.showToast((err && err.message) || '改派失败'));
    });
  },

  /** 老板：拒单。定金全额退，所以文案要把这句说清楚，免得老板以为定金还留着 */
  onRejectOrder(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      // 🔴 标题 4 字上限（commit 6d4c758）
      title: '拒单',
      content: '拒绝这一单？定金会全额退还给顾客。',
      confirmText: '确认拒单',
      confirmColor: '#A2664A',
      success: (res) => {
        if (!res.confirm) return;
        app.rejectOrder(id)
          .then(() => { util.showToast('已拒单，定金已退', 'success'); this.loadBookings(); })
          .catch((err) => util.showToast(err.message || '拒单失败'));
      }
    });
  },

  /** 老板：标记未到店。定金不退，这是不可逆的，文案要说明白 */
  onNoShow(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: '未到店',
      content: '标记顾客未到店？定金不退还，之后仍可手动退。',
      confirmText: '确认',
      confirmColor: '#A2664A',
      success: (res) => {
        if (!res.confirm) return;
        app.markNoShow(id)
          .then(() => { util.showToast('已标记未到店', 'success'); this.loadBookings(); })
          .catch((err) => util.showToast(err.message || '操作失败'));
      }
    });
  },

  // 顾客：确认完成（PRD 4.1：到店服务后顾客确认完成，尾款到店付清）
  onCompleteBooking(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: '确认完成',
      content: '服务已完成？确认后订单完成，尾款已到店付清。',
      confirmColor: '#A2664A',
      success: (res) => {
        if (!res.confirm) return;
        app.completeOrder(id)
          .then(() => { util.showToast('已完成', 'success'); this.loadBookings(); })
          .catch((err) => util.showToast(err.message || '操作失败'));
      }
    });
  },

  // 老板：手动退定金（已取消且定金未退，不受 2 小时规则限制，PRD 5.4）
  onRefundDeposit(e) {
    const id = e.currentTarget.dataset.id;
    const order = (app.globalData.bookings || []).find(b => b.id === id);
    if (!order) return;
    wx.showModal({
      title: '老板退定金',
      content: '确认将定金 ¥' + (order.deposit || 50) + ' 退还给顾客？\n（老板手动操作，不受 2 小时规则限制）',
      confirmColor: '#A87F3D',
      confirmText: '确认退还',
      success: (res) => {
        if (!res.confirm) return;
        util.showLoading('退还定金中...');
        app.refundDeposit(id)
          .then(() => { util.hideLoading(); this.loadBookings(); util.showToast('定金已退还', 'success'); })
          .catch((err) => { util.hideLoading(); util.showToast(err.message || '退款失败'); });
      }
    });
  }
});
