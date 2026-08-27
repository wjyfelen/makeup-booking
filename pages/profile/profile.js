// pages/profile/profile.js - 个人中心（PRD 3.7）
// 双角色：顾客（🙋）| 老板（👑 涵涵），顶部胶囊切换
const app = getApp();
const mock = require('../../data/mock.js');
const util = require('../../utils/util.js');

Page({
  // role 与 shopInfo 不进 data：wxml 判角色用 isBoss，门店信息在弹窗里直接读 mock.shopInfo
  // （官方《合理使用 setData》§4「避免在 data 中包含 WXML 中用不到的数据字段」）。
  data: {
    userInfo: null,
    isBoss: false,
    bookingCount: 0,
    pendingCount: 0,
    unpaidCount: 0,
    menuList: []
  },

  onShow() {
    const isBoss = app.isBoss();
    app.loadBookings().then(() => this.renderCounts(isBoss))
      .catch(() => this.renderCounts(isBoss));   // 拉取失败也渲染菜单，计数用缓存
  },

  renderCounts(isBoss) {
    const bookings = app.getOrdersByRole();
    const pendingCount = bookings.filter(b => b.status === 'pending').length;
    const unpaidCount = bookings.filter(b => b.status === 'unpaid').length;

    // 菜单：排班管理仅老板可见（PRD 3.7 / 3.8）
    const menuList = [
      { icon: '📋', text: '我的订单', page: '/pages/orders/orders', isTab: true }
    ];
    if (isBoss) {
      menuList.push({ icon: '🗓️', text: '排班管理', page: '/pages/schedule/schedule', isTab: false });
    }
    menuList.push({ icon: '⭐', text: '我的收藏', page: '', isTab: false });
    menuList.push({ icon: '🎟️', text: '优惠券', page: '', isTab: false });
    menuList.push({ icon: '📞', text: '联系客服', page: 'contact', isTab: false });
    menuList.push({ icon: '📍', text: '门店地址', page: 'shop', isTab: false });
    menuList.push({ icon: '⚙️', text: '设置', page: '', isTab: false });

    this.setData({ isBoss, bookingCount: bookings.length, pendingCount, unpaidCount, menuList });
  },

  // 双角色切换（PRD 3.7 身份切换）
  onRoleSwitch() {
    const current = this.data.isBoss ? 'boss' : 'customer';
    const itemList = current === 'boss'
      ? ['🙋 顾客模式', '👑 老板模式（涵涵）']
      : ['👑 老板模式（涵涵）', '🙋 顾客模式'];
    const roles = current === 'boss' ? ['customer', 'boss'] : ['boss', 'customer'];
    wx.showActionSheet({
      itemList,
      success: (res) => {
        const role = roles[res.tapIndex];
        app.setRole(role);
        this.setData({ isBoss: role === 'boss' });
        util.showToast(role === 'boss' ? '已切换为老板模式（涵涵）' : '已切换为顾客模式');
      }
    });
  },

  onLogin() {
    wx.getUserProfile({
      desc: '用于完善用户资料',
      success: (res) => { this.setData({ userInfo: res.userInfo }); app.globalData.userInfo = res.userInfo; },
      fail: () => { this.setData({ userInfo: { nickName: '美妆用户', avatarUrl: '' } }); }
    });
  },

  onMenuTap(e) {
    const { page, isTab } = e.currentTarget.dataset;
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
