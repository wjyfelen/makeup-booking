// pages/artists/artists.js - 化妆师列表页
const app = getApp();
const mock = require('../../data/mock.js');

Page({
  data: {
    artists: [],
    sortBy: 'default' // default | rating | experience | orders
  },

  onLoad() {
    // 先用缓存渲染（立刻可见），启动预取没成功时再补拉一次。
    // 注意用非强制版：已经拉到过就直接返回，不会每次进页面都打云函数。
    this.setData({ artists: mock.getArtists() });
    app.loadArtists()
      .then(() => this.setData({ artists: mock.getArtists(), sortBy: 'default' }))
      .catch(() => {});
  },

  // 排序
  onSortChange(e) {
    const sortBy = e.currentTarget.dataset.sort;
    let list = [...this.data.artists];

    switch (sortBy) {
      case 'rating':
        list.sort((a, b) => b.rating - a.rating);
        break;
      case 'experience':
        list.sort((a, b) => b.experience - a.experience);
        break;
      case 'orders':
        list.sort((a, b) => b.orderCount - a.orderCount);
        break;
      default:
        list = mock.getArtists();
    }

    this.setData({ sortBy, artists: list });
  },

  // 点击化妆师 - 带入预约页预选该化妆师（PRD 3.5 步骤2）
  onArtistTap(e) {
    const artistId = e.detail.id;
    wx.navigateTo({ url: `/pages/booking/booking?artistId=${artistId}` });
  }
});
