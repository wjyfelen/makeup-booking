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
    featuredArtists: []
  },

  // 只在 onShow 取数：onShow 在首次进入时也会触发，且从详情页返回时需要刷新。
  // 原来 onLoad 与 onShow 各调一次 loadData，进首页时同一份 setData 白跑两遍
  // （官方《合理使用 setData》§2「避免不必要的数据更新调用」）。
  onShow() {
    // tabBar 选中态按路径同步（自定义 tabBar：老板 5 个、顾客 4 个，写死下标会错位）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().refresh();
      this.getTabBar().setActive('/pages/index/index');
    }
    // 化妆师名单启动时预取；没取到（首启失败/还在路上）时补一次，回来再渲染
    app.loadArtists().then(() => this.loadData()).catch(() => {});
    this.loadData();
  },

  loadData() {
    // 首页只出「上架」项目与「有上架项目」的分类（上下架配置见 data/service-catalog.js）。
    // 全量 mock.services 只留给历史订单查名字，浏览面不能用它，否则会露出已下架项目。
    const banners = mock.banners;
    const artists = mock.getArtists();
    const categories = mock.activeCategories;
    const services = mock.activeServices;
    // 热门服务：hot=true 的优先，不足 4 个补满
    const hot = services.filter(s => s.hot);
    let list = hot.slice(0, 4);
    if (list.length < 4) {
      const rest = services.filter(s => !s.hot);
      list = list.concat(rest.slice(0, 4 - list.length));
    }
    this.setData({
      banners,
      categories,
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
