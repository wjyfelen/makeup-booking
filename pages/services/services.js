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
    const categories = mock.getActiveCategories();
    const services = mock.getServices();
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
  /**
   * 云端项目表回来后重新取数并保持当前筛选/排序。
   * 抽出来是因为 onLoad 与 onShow 都要用——onLoad 那次用缓存立刻渲染，
   * onShow 这次等云数据回来纠正价格（老板可能刚改过）。
   */
  reloadServices() {
    const services = mock.getServices();
    this.allServices = services;
    this.setData({
      categories: mock.getActiveCategories(),
      filteredServices: this.applySort(this.filterServices(services, this.data.activeCategory), this.data.sortBy)
    });
  },

  onShow() {
    // tabBar 选中态按**路径**同步（三种角色的 tab 顺序不同，写死下标必然错位）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().refresh();
      this.getTabBar().setActive('/pages/services/services');
    }
    const app = getApp();
    // 🔴 项目表（含价格）云端回来后要重新取一次——冷启动那 2~3.5s 里
    //    这页用的是代码里的种子价，老板改过价就会显示旧价（同首页）。
    app.loadServices().then(() => this.reloadServices()).catch(() => {});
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

  /** 排序纯函数——onSortChange 与 reloadServices 共用，别各写一份（口径会走散） */
  applySort(list, sortBy) {
    const out = list.slice();
    switch (sortBy) {
      case 'price-asc': out.sort((a, b) => a.price - b.price); break;
      case 'price-desc': out.sort((a, b) => b.price - a.price); break;
      case 'rating': out.sort((a, b) => b.rating - a.rating); break;
      default: break;   // default 用传进来的原顺序（调用方已按当前分类过滤好）
    }
    return out;
  },

  // 排序
  onSortChange(e) {
    const sortBy = e.currentTarget.dataset.sort;
    const base = this.filterServices(this.allServices, this.data.activeCategory);
    this.setData({
      sortBy,
      filteredServices: this.applySort(base, sortBy)
    });
  }
});
