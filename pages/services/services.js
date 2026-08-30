// pages/services/services.js - 服务列表页
const mock = require('../../data/mock.js');

Page({
  // wxml 只渲染 filteredServices，全量项目表不进 data
  // （官方《合理使用 setData》§4「data 应只包括渲染相关的数据」）。
  data: {
    categories: [],
    activeCategory: 0,
    filteredServices: [],
    sortBy: 'default' // default | price-asc | price-desc | rating（评分最高）
  },

  // 全量项目表：仅用于筛选与排序，渲染无关，不进 data
  allServices: [],

  onLoad(options) {
    // 只列上架项目与有上架项目的分类（配置见 data/service-catalog.js）
    const categories = mock.activeCategories;
    const services = mock.activeServices;
    let activeCategory = 0;

    // 从首页分类入口跳转过来
    if (options.categoryId !== undefined) {
      activeCategory = Number(options.categoryId);
      if (options.name) {
        wx.setNavigationBarTitle({ title: options.name });
      }
    }

    this.allServices = services;
    const filteredServices = this.filterServices(services, activeCategory);

    this.setData({
      categories,
      activeCategory,
      filteredServices
    });
  },

  // 首页分类格跳转的参数经 globalData 中转（tab 页收不到 query），消费后即清
  onShow() {
    // tabBar 选中态按路径同步（自定义 tabBar：老板 5 个、顾客 4 个，写死下标会错位）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().refresh();
      this.getTabBar().setActive('/pages/services/services');
    }
    const app = getApp();
    const pending = app && app.globalData ? app.globalData.pendingCategoryId : null;
    if (pending === null || pending === undefined) return;
    app.globalData.pendingCategoryId = null;
    this.setData({
      activeCategory: pending,
      filteredServices: this.filterServices(this.allServices, pending),
      sortBy: 'default'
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
    const filteredServices = this.filterServices(this.allServices, categoryId);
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
        list = this.filterServices(this.allServices, this.data.activeCategory);
    }

    this.setData({
      sortBy,
      filteredServices: list
    });
  }
});
