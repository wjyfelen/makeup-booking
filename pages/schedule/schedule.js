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
    artists: mock.getArtists(true),
    selectedArtistId: null,
    selectedDay: 1,
    slotsDAWN: mock.SLOT_DAWN,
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
    // 先用缓存把界面画出来，云数据回来再刷一次——否则冷启动时页面白等 1s。
    // ⚠️ 「该时段已有预约」的关闭保护依赖 bookedMap，云数据未到时会暂时缺失，
    // 所以 onSlotTap 里对未加载完成的情况另有兜底（见 dataReady）。
    this.selectArtist(mock.getArtists(true)[0].id, new Date().getDay());
    Promise.all([app.loadBookings().catch(() => {}), app.loadSchedules().catch(() => {})])
      .then(() => {
        this.dataReady = true;
        this.selectArtist(this.data.selectedArtistId || mock.getArtists(true)[0].id, this.data.selectedDay);
      });
  },

  onShow() {
    if (!app.isBoss()) return;
    if (!this.data.selectedArtistId) return;
    Promise.all([app.loadBookings(true).catch(() => {}), app.loadSchedules(true).catch(() => {})])
      .then(() => {
        this.dataReady = true;
        // 云端排班可能被另一台设备改过，切回本页要按最新的重画
        this.scheduleMap = mock.getArtistSchedule(this.data.selectedArtistId);
        this.setData(Object.assign(
          { weekSummary: this.buildWeekSummary(this.scheduleMap, this.data.selectedDay) },
          this.buildDayPatch(this.scheduleMap, this.data.selectedDay, this.data.selectedArtistId)
        ));
      });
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
  /** 是否凌晨格（00:00~06:00）——默认不开，开放要二次确认 */
  isDawnSlot(time) {
    return mock.SLOT_DAWN.indexOf(time) >= 0;
  },

  onSlotTap(e) {
    const time = e.currentTarget.dataset.time;
    const willOpen = !this.data.slotStates[time];
    // 云模式下订单数据未到位时不能关时段：bookedMap 还是空表，
    // 「该时段已有预约」的保护会静默失效（先渲染后刷新带来的窗口期）
    if (!willOpen && app.isCloudData() && !this.dataReady) {
      util.showToast('正在加载预约情况，请稍候再关闭时段');
      return;
    }
    // 开放凌晨格 = 对全网放开半夜可约，误触代价高，要店长明确确认（2026-08-28 用户要求）
    if (willOpen && this.isDawnSlot(time)) {
      wx.showModal({
        title: '开放凌晨时段？',
        content: '开放 ' + time + ' 后，顾客可直接预约该时段（常见于新娘早妆）。\n确认要开放吗？',
        confirmText: '确认开放',
        cancelText: '不开放',
        confirmColor: '#A2664A',
        success: (res) => { if (res.confirm) this.toggleSlot(time, true); }
      });
      return;
    }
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

  /**
   * 全天开放：默认只开 06:00 之后（与默认排班同口径），凌晨要单独确认再追加。
   * 原实现一把开满 48 格，等于悄悄放开半夜——凌晨的开放必须是店长的显式决定。
   */
  onOpenAll() {
    const openDay = () => {
      const slotStates = {};
      mock.SLOT_ALL.forEach(t => { slotStates[t] = !this.isDawnSlot(t); });
      this.setData({ slotStates, dayOpenCount: mock.SLOT_ALL.length - mock.SLOT_DAWN.length, hasDraft: true });
    };
    const openAllIncludingDawn = () => {
      const slotStates = {};
      mock.SLOT_ALL.forEach(t => { slotStates[t] = true; });
      this.setData({ slotStates, dayOpenCount: mock.SLOT_ALL.length, hasDraft: true });
    };
    wx.showModal({
      title: '全天可约',
      content: '是否连凌晨 00:00~06:00 一起开放？\n（凌晨常用于新娘早妆；选「不含凌晨」则只放开 06:00 之后）',
      // ⚠️ confirmText/cancelText 最多 4 个字符，超出 showModal 会静默不弹（原「仅 06:00 后」9 字，本弹窗一直没弹出来）
      confirmText: '含凌晨',
      cancelText: '不含凌晨',
      confirmColor: '#A2664A',
      success: (res) => { if (res.confirm) openAllIncludingDawn(); else openDay(); }
    });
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
    // 云模式写云函数（服务端校验店长身份与时段合法性）；失败不清 hasDraft，草稿留着可重试
    app.saveSchedule(this.data.selectedArtistId, schedule)
      .then(() => {
        this.scheduleMap = schedule;
        this.setData({
          hasDraft: false,
          weekSummary: this.buildWeekSummary(schedule, this.data.selectedDay)
        });
        util.showToast('排班已保存，即时生效', 'success');
      })
      .catch((err) => util.showToast(err.message || '保存失败，请重试'));
  }
});
