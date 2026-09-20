// pages/profile/profile.js - 个人中心（PRD 3.7）
// 双角色：顾客 | 老板（涵涵），顶部胶囊切换
const app = getApp();
const mock = require('../../data/mock.js');
const util = require('../../utils/util.js');
const config = require('../../config.js');

Page({
  // role 与 shopInfo 不进 data：wxml 判角色用 isBoss，门店信息在弹窗里直接读 mock.shopInfo
  // （官方《合理使用 setData》§4「避免在 data 中包含 WXML 中用不到的数据字段」）。
  data: {
    // 头像与名字。🔴 不再用 wx.getUserProfile —— 那个接口 2022 年就被微信回收了，
    // 只返「微信用户」+ 灰头像，等于假装能登录（booking.js 的注释里早就写过这事，
    // 但这页一直没跟着改，2026-09-04 截图才发现：明明已经是老板了还显示「点击登录」）。
    displayName: '',
    avatarWord: '客',
    avatarUrl: '',
    isBoss: false,
    // 是不是化妆师视图（第三种角色）。她的菜单与老板/顾客都不同
    isArtist: false,
    // 能不能看到「切换视图」胶囊——只有服务端确认过的老板才有。
    // 🔴 化妆师只有一种身份，没有可切的视图，胶囊对她不显示
    canSwitchRole: false,
    bookingCount: 0,
    pendingCount: 0,
    unpaidCount: 0,
    menuList: []
  },

  onShow() {
    this.refreshIdentity();
    // tabBar 选中态按**路径**同步（三种角色的 tab 顺序不同，写死下标必然错位）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().refresh();
      this.getTabBar().setActive('/pages/profile/profile');
    }
    const isBoss = app.isBoss();
    // 身份没核实完就先按顾客渲染（云调用要 0.5~3s），核实回来再刷一次
    this.setData({ canSwitchRole: app.isVerifiedBoss(), isArtist: app.isArtist() });
    if (!app.globalData.roleVerified) {
      app.verifyRole()
        .then(() => this.setData({ canSwitchRole: app.isVerifiedBoss(), isBoss: app.isBoss() }))
        .then(() => this.renderCounts(app.isBoss()))
        .catch(() => {});
    }
    // 先用缓存渲染（菜单与计数立刻可见），云数据回来再刷一次
    this.renderCounts(isBoss);
    app.loadBookings()
      .then(() => this.renderCounts(app.isBoss()))
      .catch(() => {});
  },

  renderCounts(isBoss) {
    const bookings = app.getOrdersByRole();
    const pendingCount = bookings.filter(b => b.status === 'pending').length;
    const unpaidCount = bookings.filter(b => b.status === 'unpaid').length;

    // 菜单：门店管理仅**服务端确认过的**老板可见（PRD 3.7 / 3.8）。
    // 🔴 不能只看 isBoss()——那是本机开关，冷启动那几秒还没问到服务端，
    //    顾客残留的「老板模式」会把入口露出来（2026-08-30 测试抓到）
    const showBossMenu = app.isVerifiedBoss() && isBoss;
    // 化妆师的专属入口。🔴 她没有「门店管理」——那是店长的经营台，
    // 由 isBoss() 的定义自动挡掉，不需要在这里额外判（加第三种角色最省的做法）
    const isArtist = app.isArtist();
    const menuList = [
      { text: '我的订单', page: '/pages/orders/orders', isTab: true }
    ];
    if (isArtist) {
      // 化妆师：行程与排班是她每天要看的，除了 tabBar 也从「我的」给一条路
      menuList.push({ text: '我的行程', page: '/pages/today/today', isTab: true });
      menuList.push({ text: '我的排班', page: '/pages/my-schedule/my-schedule', isTab: true });
      // 🔴 化妆师也要能攒授权：她那两条通知（新单指派 / 订单有变动）
      //    没授权就永远发不出去，而她不上班就白等或白跑
      menuList.push({ text: '开启接单提醒', page: 'subscribe', isTab: false });
    }
    if (showBossMenu) {
      // 老板功能统一收进「门店管理」一个入口，明细在里面（2026-08-30 用户拍板：
      // 不占底部 tab、也不在「我的」里平铺一堆）。
      menuList.push({ text: '门店管理', page: '/pages/manage/manage', isTab: false });
    }
    menuList.push({ text: '我的收藏', page: '', isTab: false });
    menuList.push({ text: '优惠券', page: '', isTab: false });
    menuList.push({ text: '联系客服', page: 'contact', isTab: false });
    menuList.push({ text: '门店地址', page: 'shop', isTab: false });
    menuList.push({ text: '设置', page: '', isTab: false });

    this.setData({
      isBoss, isArtist, bookingCount: bookings.length, pendingCount, unpaidCount, menuList,
      canSwitchRole: app.isVerifiedBoss()
    });
  },

  // 双角色切换（PRD 3.7 身份切换）
  onRoleSwitch() {
    // 🔴 只有服务端确认过的老板能切。顾客硬调（比如改了 wxml）也切不动，
    //    真正的把关仍在云函数——这里只是不给入口，免得顾客困惑
    if (!app.isVerifiedBoss()) return;
    const current = this.data.isBoss ? 'boss' : 'customer';
    const itemList = current === 'boss'
      ? ['顾客模式', '老板模式（涵涵）']
      : ['老板模式（涵涵）', '顾客模式'];
    const roles = current === 'boss' ? ['customer', 'boss'] : ['boss', 'customer'];
    wx.showActionSheet({
      itemList,
      success: (res) => {
        const role = roles[res.tapIndex];
        const applied = app.setRole(role);
        this.setData({ isBoss: applied === 'boss' });
        util.showToast(role === 'boss' ? '已切换为老板模式（涵涵）' : '已切换为顾客模式');
      }
    });
  },

  /**
   * 算头像与名字。优先级：老板/化妆师的身份名 → 下单时填过的称呼 → 引导去填。
   * 🔴 一个字都不用 wx.getUserProfile（已被回收），全部用手上已有的信息。
   */
  refreshIdentity() {
    const isBoss = app.isVerifiedBoss() && app.isBoss();
    const isArtist = app.isArtist && app.isArtist();
    const saved = String(wx.getStorageSync('customerName') || '').trim();

    let name = '';
    if (isBoss) name = '涵涵';               // 老板名单里就她和 Felen，显示店主名
    else if (isArtist) name = saved || '化妆师';
    else name = saved;

    this.setData({
      displayName: name || '还没留称呼',
      avatarWord: name ? name.slice(-1) : '客',
      avatarUrl: '',
      isArtist: !!isArtist
    });
  },

  /**
   * 点名字。没有称呼时引导去改 —— 而不是弹一个假的「登录」。
   * 称呼在下单第 3 步填，填过就一直带着（storage）。
   */
  onNameTap() {
    const saved = String(wx.getStorageSync('customerName') || '').trim();
    wx.showModal({
      title: '怎么称呼你',
      content: saved ? '现在是「' + saved + '」，改一个？' : '留个称呼，店里好认人。下单时也会用到。',
      editable: true,
      placeholderText: saved || '比如：张小姐',
      confirmText: '保存',
      success: (res) => {
        if (!res.confirm) return;
        const v = String(res.content || '').trim().slice(0, 20);
        if (!v) return;
        wx.setStorageSync('customerName', v);
        this.refreshIdentity();
        util.showToast('已保存', 'success');
      }
    });
  },

  onMenuTap(e) {
    const { page, isTab } = e.currentTarget.dataset;
    // 「开启接单提醒」：为店长攒订阅授权次数。
    // 🔴 requestSubscribeMessage 必须在点击手势里同步调用（实测：放 onShow 里报
    // can only be invoked by user TAP gesture），所以只能做成显式入口。
    // 微信口径：一次授权只能发一条；首次弹窗勾「总是保持以上选择」后，
    // 之后每次点击静默 +1 次配额，不再弹窗。
    if (page === 'subscribe') {
      // 🔴 按角色请求对应的模板，单次最多 3 个：
      //    老板 2 条（新订单待接单 / 订单已改约）、化妆师 2 条（新单指派 / 有变动）。
      //    一次授权只能发一条，所以文案要告诉她「可多点几次攒次数」。
      const tmpls = config.subscribeTmpl || {};
      const keys = app.isArtist && app.isArtist()
        ? ['artistAssigned', 'artistChanged']
        : ['newOrder', 'bossRescheduled'];
      const ids = keys.map(k => tmpls[k]).filter(Boolean).slice(0, 3);
      const tmpl = ids[0];
      if (!ids.length) {
        wx.showModal({
          title: '提醒功能未开通',
          content: '订阅消息模板还在申请中，开通后这里即可开启新订单提醒。',
          showCancel: false, confirmText: '知道了'
        });
        return;
      }
      if (!wx.requestSubscribeMessage) {
        util.showToast('当前微信版本不支持订阅消息');
        return;
      }
      wx.requestSubscribeMessage({
        tmplIds: ids,
        success: (res) => {
          // 有一个同意就算开了 —— 部分同意也比没有好
          const ok = ids.some(id => res[id] === 'accept');
          util.showToast(ok ? '已开启，可多点几次攒提醒次数' : '未开启，来单不会有提醒', ok ? 'success' : 'none');
        },
        fail: (err) => util.showToast('开启失败：' + (err.errMsg || '请重试'))
      });
      return;
    }
    if (page === 'shop') {
      wx.showModal({
        title: mock.shopInfo.name,
        content: mock.shopInfo.address + '\n营业时间：' + mock.shopInfo.hours,
        showCancel: false, confirmText: '知道了'
      });
      return;
    }
    if (page === 'contact') {
      wx.showModal({
        title: '联系客服',
        content: mock.shopInfo.phone + '\n（示例号码，正式版请替换）',
        showCancel: false, confirmText: '知道了'
      });
      return;
    }
    if (page) {
      if (isTab) wx.switchTab({ url: page });
      else wx.navigateTo({ url: page });
    } else {
      wx.showToast({ title: '功能开发中', icon: 'none' });
    }
  },

  goOrders() { wx.switchTab({ url: '/pages/orders/orders' }); }
});
