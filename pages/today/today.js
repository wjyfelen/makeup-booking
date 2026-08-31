// pages/today/today.js - 今日行程（PRD §2.3：化妆师看自己、老板看全店）
//
// 🔴 同一页两种数据范围。**过滤在服务端做**——化妆师调 listBookings 时
//    服务端按 users 集合里的绑定关系只返她自己的单（云函数 resolveRole）。
//    这里再按日期筛一次，是为了「今日」这个视角，不是安全边界。
const app = getApp();
const util = require('../../utils/util.js');

/** 本机日期 → 'YYYY-MM-DD'（用本地时区，顾客和化妆师看的是同一个「今天」） */
function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
    + '-' + String(d.getDate()).padStart(2, '0');
}

Page({
  data: {
    isArtist: false,
    list: [],
    today: '',
    doneCount: 0,
    todoCount: 0
  },

  onShow() {
    // tabBar 选中态按**路径**同步（三种角色的 tab 顺序不同，写死下标必然错位）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().refresh();
      this.getTabBar().setActive('/pages/today/today');
    }
    // 先用缓存渲染（立刻可见），云数据回来再刷一次（测试31 §4.7）
    this.render();
    return app.loadBookings()
      .then(() => this.render())
      .catch(() => {});
  },

  render() {
    const day = todayStr();
    // 云模式下 getOrdersByRole 拿到的已经是服务端裁剪过的集合（云函数 resolveRole）。
    // 🔴 但**本地演示模式没有服务端**，globalData.bookings 是全量——所以这里按
    //    myArtistId() 再筛一次。云模式下这一筛是幂等的（服务端已经筛过），
    //    不是安全边界（安全边界在服务端），只是让演示模式的行为与线上一致。
    const myId = app.myArtistId();
    const all = app.getOrdersByRole() || [];
    const list = all
      .filter(b => myId <= 0 || Number(b.artistId) === myId)
      .filter(b => b.date === day)
      // 取消/未到店的不占今天的行程视图——她不用为这些单出工
      .filter(b => ['unpaid', 'pending', 'confirmed', 'completed'].indexOf(b.status) >= 0)
      .map(b => Object.assign({}, b, {
        statusText: util.getStatusText(b.status),
        statusColor: util.getStatusColor(b.status),
        servicesText: util.orderServicesText(b),
        // 顾客称呼：老板/化妆师都要认人，没填时用 openid 尾号兜底
        customerLabel: String(b.customerName || '').trim()
          || (b._openid ? ('顾客 ' + String(b._openid).slice(-6)) : '未留称呼'),
        arrived: !!b.arrivedAt
      }))
      .sort((a, b) => String(a.startTime).localeCompare(String(b.startTime)));

    this.setData({
      isArtist: app.isArtist(),
      today: day,
      list: list,
      doneCount: list.filter(b => b.status === 'completed').length,
      todoCount: list.filter(b => b.status !== 'completed').length
    });
  },

  /** 标记顾客已到店。状态不变——到店不等于做完 */
  onArrived(e) {
    const id = e.currentTarget.dataset.id;
    return new Promise((resolve) => {
      wx.showModal({
        // 🔴 标题 4 字上限（commit 6d4c758）
        title: '已到店',
        content: '标记这位顾客已经到店了？',
        confirmColor: '#A2664A',
        success: (res) => resolve(!!res.confirm),
        fail: () => resolve(false)
      });
    }).then((ok) => {
      if (!ok) return;
      return app.markArrived(id)
        .then(() => { util.showToast('已标记到店', 'success'); return this.reload(); })
        .catch((err) => util.showToast((err && err.message) || '操作失败'));
    });
  },

  /** 标记服务完成 */
  onComplete(e) {
    const id = e.currentTarget.dataset.id;
    return new Promise((resolve) => {
      wx.showModal({
        title: '完成',
        content: '这一单做完了？完成后顾客可以看到已完成。',
        confirmColor: '#A2664A',
        success: (res) => resolve(!!res.confirm),
        fail: () => resolve(false)
      });
    }).then((ok) => {
      if (!ok) return;
      return app.completeBooking(id)
        .then(() => { util.showToast('已完成', 'success'); return this.reload(); })
        .catch((err) => util.showToast((err && err.message) || '操作失败'));
    });
  },

  /**
   * 操作后强制重拉。
   * 🔴 不 force 会复用「操作之前」发出的在途请求（loadBookings 的并发合流），
   *    拿回旧数据覆盖本地 → 界面看着像「点了没反应」（2026-08-28 踩过）。
   */
  reload() {
    return app.loadBookings(true).then(() => this.render()).catch(() => this.render());
  }
});
