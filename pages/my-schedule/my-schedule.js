// pages/my-schedule/my-schedule.js - 我的排班（化妆师视图，只读 + 请假申请）
//
// 🔴 **只读**：PRD §2.5 明确「排班由老板统一维护，化妆师不可修改」。
//    本页没有、也不该有任何改排班的方法——她能做的只是**提交请假申请**，
//    店长批了才生效（生效方式是店长侧把那些格子摘掉，见 cloudfunctions/leave）。
const app = getApp();
const mock = require('../../data/mock.js');
const util = require('../../utils/util.js');

const WEEK_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 本机日期 → 'YYYY-MM-DD' */
function ymd(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
    + '-' + String(d.getDate()).padStart(2, '0');
}

Page({
  data: {
    days: [],          // 未来 7 天，每天 { date, label, weekday, slots, bookedSlots }
    leaves: [],        // 我的请假申请
    picking: false,    // 正在选请假时段
    pickDate: '',
    pickSlots: [],
    reason: ''
  },

  onShow() {
    // tabBar 选中态按路径同步（三种角色顺序不同）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().refresh();
      this.getTabBar().setActive('/pages/my-schedule/my-schedule');
    }
    // 先用缓存渲染，云数据回来再刷（测试31 §4.7）
    this.render();
    return Promise.all([
      app.loadSchedules().catch(() => {}),
      app.loadBookings().catch(() => {}),
      this.loadLeaves()
    ]).then(() => this.render());
  },

  loadLeaves() {
    return app.myLeaves()
      .then((list) => this.setData({ leaves: (list || []).map(this.decorateLeave) }))
      .catch(() => {});
  },

  decorateLeave(x) {
    const map = { pending: '待审批', approved: '已批准', rejected: '已驳回' };
    const color = { pending: '#A87F3D', approved: '#52C41A', rejected: '#C0654A' };
    return Object.assign({}, x, {
      statusText: map[x.status] || x.status,
      statusColor: color[x.status] || '#A89C8D',
      slotsText: (x.slots || []).join('、')
    });
  },

  /** 未来 7 天的排班（只读）。已被约的格子标出来——那些请不了假 */
  render() {
    const myId = app.myArtistId();
    const schedule = mock.getArtistSchedule(myId) || {};
    const orders = (app.getOrdersByRole() || []).filter(b => Number(b.artistId) === myId);
    const days = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.now() + i * 86400000);
      const date = ymd(d);
      const wd = d.getDay();
      const slots = (schedule[String(wd)] || []).slice().sort();
      const booked = mock.getBookedSlots(
        orders.map(b => Object.assign({}, b, { artistId: myId })), myId, date);
      days.push({
        date: date,
        label: i === 0 ? '今天' : i === 1 ? '明天' : (d.getMonth() + 1) + '月' + d.getDate() + '日',
        weekday: WEEK_NAMES[wd],
        count: slots.length,
        cells: slots.map(t => ({ time: t, booked: booked.indexOf(t) >= 0 }))
      });
    }
    this.setData({ days: days });
  },

  // ===== 请假 =====
  onLeaveTap(e) {
    const date = e.currentTarget.dataset.date;
    const day = (this.data.days || []).find(d => d.date === date);
    if (!day || !day.cells.length) { util.showToast('这天没有排班，不用请假'); return; }
    this.setData({ picking: true, pickDate: date, pickSlots: [], reason: '' });
  },

  onCancelPick() { this.setData({ picking: false, pickSlots: [], reason: '' }); },

  /** 点格子选/取消。已被约的格子点不动——那单有人在等 */
  onPickSlot(e) {
    const t = e.currentTarget.dataset.time;
    const booked = e.currentTarget.dataset.booked;
    if (booked) { util.showToast('这个时段已经被约了，请让店长改派或取消'); return; }
    const list = (this.data.pickSlots || []).slice();
    const i = list.indexOf(t);
    if (i >= 0) list.splice(i, 1); else list.push(t);
    this.setData({ pickSlots: list.sort() });
  },

  onReasonInput(e) { this.setData({ reason: e.detail.value }); },

  /** @returns {Promise<boolean>} */
  onSubmitLeave() {
    const slots = this.data.pickSlots || [];
    if (!slots.length) { util.showToast('请先选要请假的时段'); return Promise.resolve(false); }
    return app.submitLeave(this.data.pickDate, slots, this.data.reason)
      .then(() => {
        util.showToast('已提交，等店长审批', 'success');
        this.setData({ picking: false, pickSlots: [], reason: '' });
        return this.loadLeaves().then(() => true);
      })
      // 服务端拒绝的原因（已被约 / 不在排班内）原样透出来
      .catch((err) => { util.showToast((err && err.message) || '提交失败'); return false; });
  }
});
