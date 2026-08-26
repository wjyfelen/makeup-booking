// pages/services/services.js - 服务列表页
const mock = require('../../data/mock.js');

Page({
  data: {
    categories: [],
    activeCategory: 0,
    services: [],
    filteredServices: [],
    sortBy: 'default' // default | price-asc | price-desc | rating（评分最高）
  },

  onLoad(options) {
    const { categories, services } = mock;
    let activeCategory = 0;

    // 从首页分类入口跳转过来
    if (options.categoryId !== undefined) {
      activeCategory = Number(options.categoryId);
      if (options.name) {
        wx.setNavigationBarTitle({ title: options.name });
      }
    }

    const filteredServices = this.filterServices(services, activeCategory);

    this.setData({
      categories,
      services,
      activeCategory,
      filteredServices
    });
  },

  // 筛选服务
  filterServices(services, categoryId) {
    if (categoryId === 0) return services;
    return services.filter(s => s.categoryId === categoryId);
  },

  // 切换分类
  onCategoryChange(e) {
    const categoryId = e.currentTarget.dataset.id;
    const filteredServices = this.filterServices(this.data.services, categoryId);
    this.setData({
      activeCategory: categoryId,
      filteredServices
    });
  },

  // 排序
  onSortChange(e) {
    const sortBy = e.currentTarget.dataset.sort;
    let list = [...this.data.filteredServices];

    switch (sortBy) {
      case 'price-asc':
        list.sort((a, b) => a.price - b.price);
        break;
      case 'price-desc':
        list.sort((a, b) => b.price - a.price);
        break;
      case 'rating':
        list.sort((a, b) => b.rating - a.rating);
        break;
      default:
        list = this.filterServices(this.data.services, this.data.activeCategory);
    }

    this.setData({
      sortBy,
      filteredServices: list
    });
  }
});
