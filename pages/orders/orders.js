// pages/orders/orders.js - 订单管理页（PRD 3.6 / 4.1 / 4.4 / 5.4 / 5.5）
// 状态 Tab：全部/待支付/待确认/已确认/已完成/已取消
// 定金为主金额（¥50 · 未支付/已支付/已退还/未退还），尾款到店付
const app = getApp();
const util = require('../../utils/util.js');
const refund = require('../../utils/refund.js');

Page({
  data: {
    bookings: [],
    activeTab: 'all',
    isBoss: false,
    tabs: [
      { key: 'all', label: '全部' },
      { key: 'unpaid', label: '待支付' },
      { key: 'pending', label: '待确认' },
      { key: 'confirmed', label: '已确认' },
      { key: 'completed', label: '已完成' },
      { key: 'cancelled', label: '已取消' }
    ]
  },

  // 角色与订单列表合并为一次 setData
  // （官方《合理使用 setData》§2「对连续的 setData 调用尽可能的进行合并」）。
  onShow() {
    this.topUpBossQuota();
    // loadBookings 返回 Promise（云模式为异步拉取），渲染放在 then 里
    app.loadBookings().then(() => {
      this.setData(Object.assign({ isBoss: app.isBoss() }, this.buildBookingList(this.data.activeTab)));
    }).catch((err) => util.showToast(err.message || '订单加载失败'));
  },

  /**
   * 店长「新订单提醒」授权攒次数：一次授权只能发一条，老板每次进订单页静默请求一次。
   * 第一次弹窗时勾选「总是保持以上选择」后，之后调用不再弹窗、静默 +1 次配额。
   */
  topUpBossQuota() {
    const config = require('../../config.js');
    const tmpl = config.subscribeTmpl && config.subscribeTmpl.newOrder;
    if (!tmpl || !app.isBoss() || !wx.requestSubscribeMessage) return;
    wx.requestSubscribeMessage({ tmplIds: [tmpl], complete: () => {} });
  },

  loadBookings() {
    app.loadBookings().then(() => this.filterBookings())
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
   * 组装订单列表补丁 —— 纯计算，不碰 setData（规范 §2.1）
   * @param {string} activeTab 当前状态 Tab
   * @returns {Object} { bookings }
   */
  buildBookingList(activeTab) {
    const all = app.getOrdersByRole();
    const filtered = activeTab === 'all' ? all : all.filter(b => b.status === activeTab);

    const list = filtered.map(b => ({
      ...b,
      statusText: util.getStatusText(b.status),
      statusColor: util.getStatusColor(b.status),
      depositText: util.getDepositText(b.depositStatus, b.payMode),
      depositColor: util.getDepositColor(b.depositStatus, b.payMode),
      refundDesc: util.getRefundDesc(b),
      // 项目清单与金额口径统一走 util（兼容多项目与旧单结构，PRD 5.4 定金抵扣尾款）
      servicesText: util.orderServicesText(b),
      serviceItems: util.orderServices(b),
      orderAmount: util.orderAmount(b),
      balanceDue: util.orderBalanceDue(b)
    }));

    return { bookings: list };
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
    const id = e.currentTarget.dataset.id;
    const order = (app.globalData.bookings || []).find(b => b.id === id);
    if (!order) return;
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
