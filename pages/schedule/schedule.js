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
  data: {
    artists: mock.artists,
    selectedArtistId: null,
    selectedArtistName: '',
    weekDays: WEEK_DAYS,
    selectedDay: 1,
    slotsAM: mock.SLOT_AM,
    slotsPM: mock.SLOT_PM,
    slotsEVE: mock.SLOT_EVE,
    slotStates: {},
    dayOpenCount: 0,
    weekSummary: [],
    bookedMap: {},          // 时段 -> true 已被预约（未来 14 天）
    hasDraft: false
  },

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
    this.selectArtist(mock.artists[0].id, new Date().getDay());
  },

  onShow() {
    if (!app.isBoss()) return;
    if (this.data.selectedArtistId) this.refreshDay(this.data.selectedDay);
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
      confirmColor: '#D4768E',
      success: (res) => {
        if (res.confirm) { this.onSave(); next(); }
        else { this.setData({ hasDraft: false }); next(); }
      }
    });
  },

  selectArtist(id, day) {
    const artist = this.data.artists.find(a => a.id === id);
    const schedule = mock.getArtistSchedule(id);
    this.setData({
      selectedArtistId: id,
      selectedArtistName: artist ? artist.name : '',
      scheduleMap: schedule
    });
    this.refreshDay(day);
    this.setData({ weekSummary: this.buildWeekSummary(schedule, day), selectedDay: day });
  },

  onDayTap(e) {
    const day = Number(e.currentTarget.dataset.day);
    if (day === this.data.selectedDay) return;
    this.confirmDiscardDraft(() => {
      this.setData({ selectedDay: day, weekSummary: this.buildWeekSummary(this.data.scheduleMap, day) });
      this.refreshDay(day);
    });
  },

  refreshDay(day) {
    const schedule = this.data.scheduleMap;
    const daySlots = (schedule[day] || []).slice();
    const slotStates = {};
    mock.SLOT_ALL.forEach(t => { slotStates[t] = daySlots.indexOf(t) !== -1; });
    this.setData({
      slotStates,
      dayOpenCount: daySlots.length,
      bookedMap: this.getBookedMap(this.data.selectedArtistId, day)
    });
  },

  // 该化妆师在该星期几（未来 14 天内）已被预约的时段
  getBookedMap(artistId, day) {
    const bookings = app.globalData.bookings || [];
    const booked = {};
    const futureDates = util.getFutureDates(14);
    futureDates.forEach(d => {
      if (new Date(d.date.replace(/-/g, '/')).getDay() !== day) return;
      bookings.filter(b => b.artistId === artistId && b.date === d.date && b.status !== 'cancelled').forEach(b => {
        const startIdx = mock.SLOT_ALL.indexOf(b.startTime);
        const n = (b.service && b.service.slotCount) || 1;
        if (startIdx >= 0) {
          for (let i = 0; i < n; i++) {
            if (startIdx + i < mock.SLOT_ALL.length) booked[mock.SLOT_ALL[startIdx + i]] = true;
          }
        }
      });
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
        confirmColor: '#D4768E',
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
    const schedule = Object.assign({}, this.data.scheduleMap);
    schedule[this.data.selectedDay] = mock.SLOT_ALL.filter(t => this.data.slotStates[t]);
    mock.saveArtistSchedule(this.data.selectedArtistId, schedule);
    this.setData({
      scheduleMap: schedule,
      hasDraft: false,
      weekSummary: this.buildWeekSummary(schedule, this.data.selectedDay)
    });
    util.showToast('排班已保存，即时生效', 'success');
  }
});
