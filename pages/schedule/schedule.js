// pages/schedule/schedule.js - 排班管理（PRD 3.8，仅老板）
// 34 个半小时时段（07:00~24:00）；已约时段红角标 + 二次确认；全天/清空快捷操作；保存即时生效
const mock = require('../../data/mock.js');
const util = require('../../utils/util.js');
const app = getApp();

const WEEK_DAYS = [
  { key: 0, name: '日' }, { key: 1, name: '一' }, { key: 2, name: '二' },
  { key: 3, name: '三' }, { key: 4, name: '四' }, { key: 5, name: '五' }, { key: 6, name: '六' }
];

Page({
  // data 只放 wxml 渲染要用的字段（官方《合理使用 setData》§4）。
  // 该化妆师的整张排班表（7 天 × 34 格）wxml 用不到，挂在 this.scheduleMap 上，
  // 不再随 setData 传到视图层。
  data: {
    artists: mock.artists,
    selectedArtistId: null,
    selectedDay: 1,
    slotsAM: mock.SLOT_AM,
    slotsPM: mock.SLOT_PM,
    slotsEVE: mock.SLOT_EVE,
    slotTotal: mock.SLOT_ALL.length,   // 每天可开放的时段总数，供「x/总数」展示
    slotStates: {},
    dayOpenCount: 0,
    weekSummary: [],
    bookedMap: {},          // 时段 -> true 已被预约（未来 14 天）
    hasDraft: false
  },

  // 该化妆师的排班表：{ 星期几: [时段...] }，渲染无关，不进 data
  scheduleMap: {},

  onLoad() {
    if (!app.isBoss()) {
      wx.showModal({
        title: '无权访问',
        content: '排班管理仅老板（涵涵）可操作',
        showCancel: false,
        confirmText: '知道了',
        success: () => wx.switchTab({ url: '/pages/profile/profile' })
      });
      return;
    }
    // 云模式下订单是异步拉的：不等它，bookedMap 会是空表，「该时段已有预约」的
    // 关闭保护会静默消失（review F10）。local 模式 loadBookings 同步返回，无感知。
    app.loadBookings()
      .catch(() => {})
      .then(() => this.selectArtist(mock.artists[0].id, new Date().getDay()));
  },

  onShow() {
    if (!app.isBoss()) return;
    if (!this.data.selectedArtistId) return;
    app.loadBookings()
      .catch(() => {})
      .then(() => this.refreshDay(this.data.selectedDay));
  },

  onArtistTap(e) {
    const id = Number(e.currentTarget.dataset.id);
    if (id === this.data.selectedArtistId) return;
    // 有未保存草稿时先确认，否则切换会静默丢弃老板刚点的改动
    this.confirmDiscardDraft(() => this.selectArtist(id, this.data.selectedDay));
  },

  /**
   * 若存在未保存草稿则二次确认；确认丢弃后清零 hasDraft 再执行 next
   * 原实现切换日期/化妆师时直接 refreshDay 覆盖 slotStates，改动无声消失，
   * 且 hasDraft 仍为 true —— 之后点「保存」会把没动过的那天存一遍并提示「已保存」。
   */
  confirmDiscardDraft(next) {
    if (!this.data.hasDraft) { next(); return; }
    wx.showModal({
      title: '有未保存的排班改动',
      content: '当前改动尚未保存，切换后将丢失。要先保存吗？',
      cancelText: '丢弃改动',
      confirmText: '先保存',
      confirmColor: '#A2664A',
      success: (res) => {
        if (res.confirm) { this.onSave(); next(); }
        else { this.setData({ hasDraft: false }); next(); }
      }
    });
  },

  /**
   * 切换化妆师：排班表、周概览、当天时段一次性 setData。
   * 原实现连续 setData 三次（基础字段 / refreshDay / 周概览）——
   * 官方《合理使用 setData》§2「对连续的 setData 调用尽可能的进行合并」。
   */
  selectArtist(id, day) {
    const schedule = mock.getArtistSchedule(id);
    this.scheduleMap = schedule;
    this.setData(Object.assign(
      {
        selectedArtistId: id,
        selectedDay: day,
        weekSummary: this.buildWeekSummary(schedule, day)
      },
      this.buildDayPatch(schedule, day, id)
    ));
  },

  onDayTap(e) {
    const day = Number(e.currentTarget.dataset.day);
    if (day === this.data.selectedDay) return;
    this.confirmDiscardDraft(() => {
      this.setData(Object.assign(
        { selectedDay: day, weekSummary: this.buildWeekSummary(this.scheduleMap, day) },
        this.buildDayPatch(this.scheduleMap, day, this.data.selectedArtistId)
      ));
    });
  },

  /**
   * 组装某天的时段视图补丁 —— 纯计算，不碰 setData（规范 §2.1）
   * @returns {Object} { slotStates, dayOpenCount, bookedMap }
   */
  buildDayPatch(schedule, day, artistId) {
    const daySlots = (schedule[day] || []).slice();
    const slotStates = {};
    mock.SLOT_ALL.forEach(t => { slotStates[t] = daySlots.indexOf(t) !== -1; });
    return {
      slotStates,
      dayOpenCount: daySlots.length,
      bookedMap: this.getBookedMap(artistId, day)
    };
  },

  refreshDay(day) {
    this.setData(this.buildDayPatch(this.scheduleMap, day, this.data.selectedArtistId));
  },

  // 该化妆师在该星期几（未来 14 天内）已被预约的时段
  getBookedMap(artistId, day) {
    const bookings = app.globalData.bookings || [];
    const booked = {};
    const futureDates = util.getFutureDates(14);
    futureDates.forEach(d => {
      if (new Date(d.date.replace(/-/g, '/')).getDay() !== day) return;
      // 统一走 mock.getBookedSlots，不在页面里重复实现占用计算
      mock.getBookedSlots(bookings, artistId, d.date).forEach(t => { booked[t] = true; });
    });
    return booked;
  },

  buildWeekSummary(schedule, activeDay) {
    return WEEK_DAYS.map(w => ({ key: w.key, name: w.name, count: (schedule[w.key] || []).length, active: w.key === activeDay }));
  },

  // 点击时段：已约时段需二次确认
  onSlotTap(e) {
    const time = e.currentTarget.dataset.time;
    const willOpen = !this.data.slotStates[time];
    if (!willOpen && this.data.bookedMap[time]) {
      wx.showModal({
        title: '该时段已有预约',
        content: '关闭后该时段将无法再预约，请确认不影响已有预约后再操作。确定关闭？',
        confirmText: '确定关闭',
        confirmColor: '#A2664A',
        success: (res) => { if (res.confirm) this.toggleSlot(time, false); }
      });
      return;
    }
    this.toggleSlot(time, willOpen);
  },

  toggleSlot(time, open) {
    const slotStates = Object.assign({}, this.data.slotStates);
    slotStates[time] = open;
    const count = mock.SLOT_ALL.filter(t => slotStates[t]).length;
    this.setData({ slotStates, dayOpenCount: count, hasDraft: true });
  },

  // 全天开放
  onOpenAll() {
    const slotStates = {};
    mock.SLOT_ALL.forEach(t => { slotStates[t] = true; });
    this.setData({ slotStates, dayOpenCount: mock.SLOT_ALL.length, hasDraft: true });
  },

  // 清空（休息）
  onClearAll() {
    const slotStates = {};
    mock.SLOT_ALL.forEach(t => { slotStates[t] = false; });
    this.setData({ slotStates, dayOpenCount: 0, hasDraft: true });
  },

  // 保存即生效（PRD 3.8）
  onSave() {
    if (!this.data.hasDraft) { util.showToast('排班没有改动'); return; }
    const schedule = Object.assign({}, this.scheduleMap);
    schedule[this.data.selectedDay] = mock.SLOT_ALL.filter(t => this.data.slotStates[t]);
    mock.saveArtistSchedule(this.data.selectedArtistId, schedule);
    this.scheduleMap = schedule;
    this.setData({
      hasDraft: false,
      weekSummary: this.buildWeekSummary(schedule, this.data.selectedDay)
    });
    util.showToast('排班已保存，即时生效', 'success');
  }
});
