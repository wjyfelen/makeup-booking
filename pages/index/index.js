// pages/index/index.js - 首页（PRD 3.1）
// 纯顾客版：轮播 Banner + 6 大分类入口 + 4 个热门服务 + 化妆师推荐
const mock = require('../../data/mock.js');
const app = getApp();
const util = require('../../utils/util.js');

Page({
  data: {
    banners: [],
    categories: [],
    hotServices: [],
    // 首页模块顺序。WXML 按它循环渲染，所以改这个数组就换了版面顺序
    homeSections: ['services', 'artists'],
    featuredArtists: []
  },

  // 只在 onShow 取数：onShow 在首次进入时也会触发，且从详情页返回时需要刷新。
  // 原来 onLoad 与 onShow 各调一次 loadData，进首页时同一份 setData 白跑两遍
  // （官方《合理使用 setData》§2「避免不必要的数据更新调用」）。
  onShow() {
    // tabBar 选中态按**路径**同步（三种角色的 tab 顺序不同，写死下标必然错位）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().refresh();
      this.getTabBar().setActive('/pages/index/index');
    }
    // 先用缓存渲染（立刻可见）
    this.loadData();
    // 🔴 云数据回来后必须重渲染一次，**项目表尤其不能漏**：
    //    冷启动要 2~3.5s，这段时间首页用的是代码里的种子价格；
    //    老板改过价的话，顾客会一直看到旧价直到下次进页面——价格不一致是最不该出的问题。
    //    用非强制版：已经拉到过就直接返回，不会每次进页面都打云函数。
    Promise.all([
      app.loadArtists().catch(() => {}),
      app.loadServices().catch(() => {}),
      // 首页模块顺序也一起拉。拉不到就用现状（项目在上），不能让首页开不出来
      app.loadTimeRules().catch(() => {})
    ]).then(() => this.loadData());
  },

  loadData() {
    // 首页只出「上架」项目与「有上架项目」的分类（上下架配置见 data/service-catalog.js）。
    // 全量 mock.services 只留给历史订单查名字，浏览面不能用它，否则会露出已下架项目。
    const banners = mock.banners;
    const artists = mock.getArtists();
    const categories = mock.getActiveCategories();
    const services = mock.getServices();
    // 🔴 全部上架项目都列出来，不截断（用户 2026-09-02：「项目需要一直可以往下滑」）。
    //    原来是 hot.slice(0, 4) —— 只出 4 个，涵涵调了项目顺序也看不出效果，
    //    而且顾客在首页翻不到第 5 个项目。
    // 顺序：hot 的排前面，其余按涵涵在服务管理里排的 sort 走
    //    （mock.getServices() 已按 sort 排好，见 data/mock.js:377）
    const list = services.filter(s => s.hot).concat(services.filter(s => !s.hot));
    this.setData({
      banners,
      categories,
      // 首页模块顺序（化妆师 / 项目 谁在上面）。取涵涵配的，她没配过就是现状
      homeSections: (app.globalData.homeSections && app.globalData.homeSections.length)
        ? app.globalData.homeSections : ['services', 'artists'],
      hotServices: list.map(s => ({
        id: s.id, name: s.name, price: s.price, sales: s.sales, tags: s.tags, image: s.image, photo: s.photo,
        durationText: mock.formatDuration(s.duration), rating: s.rating
      })),
      featuredArtists: artists.map(a => ({
        id: a.id, name: a.name, title: a.title, avatar: a.avatar, avatarColor: a.avatarColor, avatarImage: a.avatarImage,
        rating: a.rating, isBoss: a.isBoss
      }))
    });
  },

  onBannerTap(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/detail/detail?serviceId=' + id });
  },

  // 服务页在 tabBar 里：navigateTo 进 tab 页会静默失败，且 switchTab 不能带 query，
  // 分类参数走 globalData 中转（services.onShow 消费后即清）
  onCategoryTap(e) {
    app.globalData.pendingCategoryId = Number(e.currentTarget.dataset.id);
    wx.switchTab({ url: '/pages/services/services' });
  },

  onServiceTap(e) {
    wx.navigateTo({ url: '/pages/detail/detail?serviceId=' + e.currentTarget.dataset.id });
  },

  viewAllServices() { wx.switchTab({ url: '/pages/services/services' }); },
  viewAllArtists() { wx.navigateTo({ url: '/pages/artists/artists' }); },

  // 首页主 CTA：直达预约（不用绕 服务→详情→立即预约）
  goBooking() { wx.navigateTo({ url: '/pages/booking/booking' }); },

  // 点化妆师小卡 = 预约 TA（原来跳列表页要再找一次人，反直觉）
  onArtistBook(e) {
    wx.navigateTo({ url: '/pages/booking/booking?artistId=' + e.currentTarget.dataset.id });
  },

  onPullDownRefresh() {
    this.loadData();
    wx.stopPullDownRefresh();
  }
});
