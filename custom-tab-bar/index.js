// custom-tab-bar/index.js - 自定义 tabBar（三种角色三套入口）
//
// ⚠️ 这个组件 2026-08-30 曾被删掉退回原生，当时理由是「两种角色都是同样 4 个 tab，
//    自己维护纯负担」。08-31 加入化妆师视图后**三种角色的 tab 完全不同**
//    （PRD §2.2），那个理由不再成立——不是反复，是前提变了。
//
// 🔴 选中态一律按**页面路径**算，不接受数字下标：
//    「我的」在顾客是第 4 个、在老板是第 5 个、在化妆师是第 4 个；
//    三种角色顺序不同，页面传死下标必然错位（08-30 已踩过一次）。
const app = getApp();

// 顾客：首页 / 服务 / 订单 / 我的
const CUSTOMER_TABS = [
  { pagePath: '/pages/index/index', text: '首页' },
  { pagePath: '/pages/services/services', text: '服务' },
  { pagePath: '/pages/orders/orders', text: '订单' },
  { pagePath: '/pages/profile/profile', text: '我的' }
];

// 老板：顾客那套 + 「管理」插在第 4 位（我的永远最右）
const BOSS_TAB = { pagePath: '/pages/manage/manage', text: '管理' };
const BOSS_TAB_INDEX = 3;

// 化妆师：行程 / 订单 / 排班 / 我的（PRD §2.2）
// 🔴 没有「首页」——营销首屏对化妆师无意义（PRD §2.3 标 ❌）；
//    也没有「服务」，她不需要浏览项目去下单
const ARTIST_TABS = [
  { pagePath: '/pages/today/today', text: '行程' },
  { pagePath: '/pages/orders/orders', text: '订单' },
  { pagePath: '/pages/my-schedule/my-schedule', text: '排班' },
  { pagePath: '/pages/profile/profile', text: '我的' }
];

function buildTabs() {
  if (app && app.isArtist && app.isArtist()) return ARTIST_TABS.slice();
  if (app && app.isBoss && app.isBoss()) {
    const list = CUSTOMER_TABS.slice();
    list.splice(BOSS_TAB_INDEX, 0, BOSS_TAB);
    return list;
  }
  return CUSTOMER_TABS.slice();
}

Component({
  data: {
    list: [],
    selected: -1
  },

  lifetimes: {
    attached() { this.refresh(); }
  },

  methods: {
    /** 按当前角色重建入口。切换视图或身份核实回来后要调一次 */
    refresh() {
      this.setData({ list: buildTabs() });
      return this.data.list;
    },

    /**
     * 高亮某个页面对应的 tab。
     * @param {string} pagePath 形如 '/pages/profile/profile'
     */
    setActive(pagePath) {
      if (!this.data.list.length) this.refresh();
      const i = this.data.list.findIndex(t => t.pagePath === pagePath);
      this.setData({ selected: i });   // 找不到就是 -1：一个都不高亮，好过乱高亮一个
      return i;
    },

    onTabTap(e) {
      const path = e.currentTarget.dataset.path;
      if (!path) return;
      // tabBar 页只能 switchTab 进，navigateTo 会静默失败（2026-08-28 踩过两次）
      wx.switchTab({ url: path });
    }
  }
});
