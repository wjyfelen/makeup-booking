// pages/detail/detail.js - 服务详情页（PRD 3.3）
const mock = require('../../data/mock.js');
const config = require('../../config.js');

Page({
  data: {
    service: null,
    categoryName: '',
    durationText: '',
    recommendArtists: [],
    deposit: config.deposit.amount
  },

  onLoad(options) {
    const id = Number(options.serviceId || options.id);
    const service = mock.services.find(s => s.id === id);
    if (!service) {
      wx.showToast({ title: '服务不存在', icon: 'none' });
      setTimeout(() => wx.navigateBack(), 1500);
      return;
    }
    const cat = mock.categories.find(c => c.id === service.categoryId);
    const categoryName = cat ? cat.name : '';
    this.setData({
      service,
      categoryName,
      durationText: mock.formatDuration(service.duration),
      recommendArtists: this.matchArtists(service, categoryName)
    });
    wx.setNavigationBarTitle({ title: service.name });
  },

  // 推荐擅长该服务分类的化妆师（PRD 3.3：擅长该服务的化妆师卡片）
  matchArtists(service, categoryName) {
    const artists = mock.artists.slice();
    if (!categoryName || categoryName === '全部') return artists;
    const matched = artists.filter(a => (a.specialties || []).some(s => categoryName.indexOf(s) >= 0 || s.indexOf(categoryName) >= 0));
    if (matched.length > 0) return matched;
    return artists;
  },

  goBooking() {
    wx.navigateTo({ url: '/pages/booking/booking?serviceId=' + this.data.service.id });
  },

  // 从推荐化妆师卡片点击，带预选化妆师进预约页
  goBookingWithArtist(e) {
    const artistId = e.detail.id;
    wx.navigateTo({
      url: '/pages/booking/booking?serviceId=' + this.data.service.id + '&artistId=' + artistId
    });
  }
});
