// pages/manage/manage.js - 门店管理（老板专属二级页，从「我的」进）
//
// 老板本身也是化妆师，顾客那套入口她一样在用；这一页只放**比顾客多出来**的经营功能。
// 2026-08-30 用户拍板：不占底部 tab，收到「我的 → 门店管理」下面。
// 「我的」页里那几个菜单项保留不删——从哪进都行，不强迫她改习惯。
const app = getApp();
const util = require('../../utils/util.js');
const config = require('../../config.js');

Page({
  data: {
    isBoss: false,
    entries: []
  },

  onShow() {
    // tabBar 选中态按**路径**同步（三种角色的 tab 顺序不同，写死下标必然错位）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().refresh();
      this.getTabBar().setActive('/pages/manage/manage');
    }
    const isBoss = app.isBoss();
    this.setData({ isBoss: isBoss, entries: this.buildEntries() });
  },

  buildEntries() {
    return [
      { text: '排班管理', desc: '设置每位化妆师每周可约的时段', page: '/pages/schedule/schedule' },
      { text: '化妆师管理', desc: '改资料、换头像、加人、停用', page: '/pages/artist-admin/artist-admin' },
      { text: '服务管理', desc: '改价、上下架、换照片、新增项目', page: '/pages/service-admin/service-admin' },
      { text: '标签管理', desc: '维护店里统一的「擅长项目」标签', page: '/pages/tag-admin/tag-admin' },
      { text: '请假审批', desc: '化妆师提交的请假申请，批了就从排班里去掉', page: '/pages/leave-review/leave-review' },
      { text: '开启接单提醒', desc: '来新订单时收到微信通知', page: 'subscribe' }
    ];
  },

  onEntryTap(e) {
    const page = e.currentTarget.dataset.page;

    // 订阅授权必须在点击手势里同步调用（放 onShow 会报 can only be invoked by user TAP gesture）
    if (page === 'subscribe') {
      const tmpl = config.subscribeTmpl && config.subscribeTmpl.newOrder;
      if (!tmpl) {
        wx.showModal({
          title: '未开通',
          content: '订阅消息模板还在申请中，开通后这里即可开启新订单提醒。',
          showCancel: false, confirmText: '知道了'
        });
        return;
      }
      if (!wx.requestSubscribeMessage) { util.showToast('当前微信版本不支持订阅消息'); return; }
      wx.requestSubscribeMessage({
        tmplIds: [tmpl],
        success: (res) => {
          const ok = res[tmpl] === 'accept';
          util.showToast(ok ? '已开启，可多点几次攒提醒次数' : '未开启，来单不会有提醒', ok ? 'success' : 'none');
        },
        fail: (err) => util.showToast('开启失败：' + (err.errMsg || '请重试'))
      });
      return;
    }

    // 这里的都是二级页（非 tab 页），用 navigateTo
    if (page) wx.navigateTo({ url: page });
  }
});
