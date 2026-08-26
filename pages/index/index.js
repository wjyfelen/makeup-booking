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

  onLoad() {
    this.loadData();
  },

  onShow() {
    this.loadData();
  },

  loadData() {
    const { banners, categories, services, artists } = mock;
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
        id: s.id, name: s.name, price: s.price, sales: s.sales, tags: s.tags, image: s.image,
        durationText: mock.formatDuration(s.duration), rating: s.rating
      })),
      featuredArtists: artists.map(a => ({
        id: a.id, name: a.name, title: a.title, avatar: a.avatar, avatarColor: a.avatarColor,
        rating: a.rating, isBoss: a.isBoss
      }))
    });
  },

  onBannerTap(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/detail/detail?serviceId=' + id });
  },

  onCategoryTap(e) {
    const id = e.currentTarget.dataset.id;
    const name = e.currentTarget.dataset.name;
    wx.navigateTo({ url: '/pages/services/services?categoryId=' + id + '&name=' + name });
  },

  onServiceTap(e) {
    wx.navigateTo({ url: '/pages/detail/detail?serviceId=' + e.currentTarget.dataset.id });
  },

  viewAllServices() { wx.switchTab({ url: '/pages/services/services' }); },
  viewAllArtists() { wx.navigateTo({ url: '/pages/artists/artists' }); },

  onPullDownRefresh() {
    this.loadData();
    wx.stopPullDownRefresh();
  }
});
