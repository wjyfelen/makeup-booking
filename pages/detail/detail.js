// pages/detail/detail.js - 服务详情页（PRD 3.3）
const mock = require('../../data/mock.js');
const config = require('../../config.js');
const util = require('../../utils/util.js');
const amount = require('../../utils/amount.js');   // 定金上限跟涵涵配的走
const app = getApp();   // 🔴 漏了这行 → depositCap() 里 app 未定义，onLoad 抛错、setData 不执行、详情页全空（2026-09-20）

Page({
  data: {
    service: null,
    offline: false,          // 该项目已下架：只读展示，不给预约入口
    durationText: '',
    recommendArtists: [],
    deposit: config.deposit.amount,   // onLoad 里按该项目价格重算（低价全额预收）
    fullPrepay: false
  },

  /** 涵涵配的定金上限；她没配过就用 config 的默认值 */
  depositCap() {
    const basic = app.globalData.shopBasic;
    const v = basic && Number(basic.depositAmount);
    return (v > 0) ? v : config.deposit.amount;
  },

  /** 该项目的预收：min(上限, 项目价) —— 与 utils/amount.js 同口径 */
  depositCapOf(price) {
    const p = Number(price) || 0;
    if (p <= 0) return 0;
    return Math.min(this.depositCap(), p);
  },

  /**
   * 定金上限可能被涵涵改过，进页面时拉一次。
   * 🔴 不阻塞渲染：拉到了再刷那一个数字。规则拉不到不能让顾客看不了详情。
   */
  onShow() {
    app.loadTimeRules()
      .then(() => {
        const svc = this.data.service;
        if (!svc) return;
        this.setData({
          deposit: this.depositCapOf(svc.price),
          fullPrepay: svc.price > 0 && svc.price <= this.depositCap()
        });
      })
      .catch(() => {});
  },

  onLoad(options) {
    const id = Number(options.serviceId || options.id);
    // 用含下架的全量：详情页要能展示已下架项目（顾客从历史订单点进来），页面自己会标「已下架」
    const service = mock.getServices(true).find(s => s.id === id);
    if (!service) {
      wx.showToast({ title: '服务不存在', icon: 'none' });
      setTimeout(() => wx.navigateBack(), 1500);
      return;
    }
    const cat = mock.categories.find(c => c.id === service.categoryId);
    const categoryName = cat ? cat.name : '';
    // 已下架项目仍允许看（老分享卡片会点进来），但不能再约——下架判断只有一处真源：
    // data/service-catalog.js。这里只读结果，不重复写规则。
    const offline = service.enabled === false;
    this.setData({
      service,
      offline,
      // 低价项目收定金比项目还贵 → 全额预收（口径见 utils/util.js calcDeposit）
      // 🔴 定金上限取涵涵配的值，不是 config 里写死的 50 —— 她在收费设置里
      //    改成 30 之后，详情页还显示 50 就是错的（2026-09-01 核对清单时发现）。
      //    ⚠️ 这里只能显示**上限**：详情页还没选时间，时段定金算不出来。
      //    真正收多少在预约页选完时间后才定（pages/booking moneyForTime）。
      deposit: this.depositCapOf(service.price),
      fullPrepay: service.price > 0 && service.price <= this.depositCap(),
      durationText: mock.formatDuration(service.duration),
      recommendArtists: this.matchArtists(service, categoryName)
    });
    wx.setNavigationBarTitle({ title: service.name });
  },

  // 推荐擅长该服务分类的化妆师（PRD 3.3：擅长该服务的化妆师卡片）
  matchArtists(service, categoryName) {
    const artists = mock.getArtists().slice();
    if (!categoryName || categoryName === '全部') return artists;
    const matched = artists.filter(a => (a.specialties || []).some(s => categoryName.indexOf(s) >= 0 || s.indexOf(categoryName) >= 0));
    if (matched.length > 0) return matched;
    return artists;
  },

  goBooking() {
    // 双保险：按钮已按 offline 隐藏，这里再挡一次（老页面栈/自动化调用会绕过 wxml 条件）
    if (this.data.offline) { wx.showToast({ title: '该项目已下架', icon: 'none' }); return; }
    wx.navigateTo({ url: '/pages/booking/booking?serviceId=' + this.data.service.id });
  },

  // 从推荐化妆师卡片点击，带预选化妆师进预约页
  goBookingWithArtist(e) {
    if (this.data.offline) { wx.showToast({ title: '该项目已下架', icon: 'none' }); return; }
    const artistId = e.detail.id;
    wx.navigateTo({
      url: '/pages/booking/booking?serviceId=' + this.data.service.id + '&artistId=' + artistId
    });
  }
});
