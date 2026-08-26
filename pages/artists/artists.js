// pages/artists/artists.js - 化妆师列表页
const mock = require('../../data/mock.js');

Page({
  data: {
    artists: [],
    sortBy: 'default' // default | rating | experience | orders
  },

  onLoad() {
    this.setData({ artists: mock.artists });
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
        list = mock.artists;
    }

    this.setData({ sortBy, artists: list });
  },

  // 点击化妆师 - 带入预约页预选该化妆师（PRD 3.5 步骤2）
  onArtistTap(e) {
    const artistId = e.detail.id;
    wx.navigateTo({ url: `/pages/booking/booking?artistId=${artistId}` });
  }
});
