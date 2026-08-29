// custom-tab-bar/index.js - 自定义 tabBar
//
// 为什么要自定义：老板**本身也是化妆师**，顾客那套入口一个不能少，
// 只是比顾客多一个「管理」（2026-08-29 用户口径）。原生 tabBar 做不到按角色变。
//
// 🔴 选中态一律按**路径**算，不能让页面传死下标 ——
//    「我的」在顾客模式是第 4 个、老板模式是第 5 个，传死下标切完模式就错位。
const app = getApp();

// 顾客的四个入口，老板同样都有
const CUSTOMER_TABS = [
  { pagePath: '/pages/index/index', text: '首页' },
  { pagePath: '/pages/services/services', text: '服务' },
  { pagePath: '/pages/orders/orders', text: '订单' },
  { pagePath: '/pages/profile/profile', text: '我的' }
];

// 老板多出来的那个，插在第 4 位（「我的」永远最右，符合使用习惯）
const BOSS_TAB = { pagePath: '/pages/manage/manage', text: '管理' };
const BOSS_TAB_INDEX = 3;

function buildTabs(isBoss) {
  if (!isBoss) return CUSTOMER_TABS.slice();
  const list = CUSTOMER_TABS.slice();
  list.splice(BOSS_TAB_INDEX, 0, BOSS_TAB);
  return list;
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
    /** 按当前角色重建入口。切换老板/顾客模式后要调一次，否则得重启小程序才生效 */
    refresh() {
      const isBoss = !!(app && app.isBoss && app.isBoss());
      this.setData({ list: buildTabs(isBoss) });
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
      // tabBar 页只能 switchTab 进，用 navigateTo 会静默失败（2026-08-28 踩过两次）
      wx.switchTab({ url: path });
    }
  }
});
