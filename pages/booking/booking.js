// pages/booking/booking.js - 预约下单页（PRD 3.6）
// 四步：1 选项目（可多选）→ 2 选日期 → 3 档期网格（时间 + 化妆师一步选定）→ 4 备注并提交
//
// 两条入口路径（PRD 3.6，最终写入同一份订单，档期判定复用同一个函数）：
//   A 时间优先（默认）：从首页/服务页进来，网格展示全部化妆师列，
//     顾客先看「几点有谁空」再选人。这是涵涵提的原始诉求。
//   B 化妆师优先：从化妆师列表/详情「预约 TA」带 artistId 进来，只渲染那一列，
//     顶部提供「查看其他化妆师」切回全列。
// 定金制（PRD 5.3）：固定定金 ¥50，服务尾款到店付
const mock = require('../../data/mock.js');
const config = require('../../config.js');
const util = require('../../utils/util.js');
const app = getApp();

const STEPS = [
  { key: 1, label: '项目' },
  { key: 2, label: '日期' },
  { key: 3, label: '时间与化妆师' },
  { key: 4, label: '提交' }
];

// 档期网格的分组（与 PRD 3.6.2 一致）
const GRID_GROUPS = [
  { key: 'am', label: '上午 07:00~12:00' },
  { key: 'pm', label: '下午 12:00~18:00' },
  { key: 'eve', label: '晚间 18:00~24:00' }
];

// 单元格状态 → 是否可点
const CELL_OK = 'ok';

Page({
  data: {
    steps: STEPS,
    step: 1,
    // 步骤1：选服务（单选）
    categories: mock.categories,
    filteredServices: [],
    activeCat: 0,
    // 步骤1：选项目（可多选，PRD 3.6.1）
    selectedServiceIds: [],
    // WXML 模板表达式不支持 indexOf 等方法调用，选中态用 map 提供：
    // selectedMap[item.id] 为 true 即已选（选中高亮与 ✓ 勾选都依赖它）
    selectedMap: {},         // { [serviceId]: true }
    selectedServices: [],    // [{ id,name,price,duration,slotCount,image }]
    totalAmount: 0,          // 订单金额 = 所选项目价格之和
    totalDuration: 0,        // 总时长（分钟）
    totalSlotCount: 0,       // 总占格数 = 各项目占格之和
    balanceDue: 0,           // 尾款 = 订单金额 − 定金（PRD 5.4 定金抵扣）
    // 化妆师
    // 注：全量 mock.artists 不进 data —— 本页 wxml 渲染的是 gridArtists（网格表头），
    // 用不到的字段进 data 会被深拷贝并传到视图层
    // （官方《合理使用 setData》§4「data 应只包括渲染相关的数据」）。
    selectedArtistId: 0,
    selectedArtist: null,
    // 步骤2：选日期
    dates: [],
    selectedDateIdx: 0,
    selectedDateLabel: '',
    // 步骤3：档期网格
    entryMode: 'time',       // time 时间优先（全列） | artist 化妆师优先（单列）
    lockedArtistId: 0,       // 路径 B 带入的化妆师，用于「查看其他化妆师」来回切
    gridArtists: [],         // 网格表头：[{ artistId, name, avatar, isBoss }]
    gridGroups: [],          // [{ key, label, open, rows: [{ time, okCount, cells: [{artistId,state,ok}] }] }]
    gridEmpty: false,        // 当天全员都排不下所选项目
    selectedTime: '',
    endTime: '',
    autoAssigned: false,     // 本次化妆师是否由「任意化妆师」自动分配
    // 步骤4：备注
    remark: '',
    // 定金制
    deposit: config.deposit.amount
  },

  /**
   * 首屏数据一次性组装后只 setData 一次。
   * 原实现在 onLoad 里连续 setData 四次（基础数据 / 服务列表 / 入口化妆师 / 步骤），
   * 官方《合理使用 setData》§2 要求「对连续的 setData 调用尽可能的进行合并」。
   */
  onLoad(opts) {
    const dates = util.getFutureDates(config.booking.futureDays);
    const first = dates[0] || {};
    const initial = {
      dates: dates,
      selectedDateIdx: 0,
      // 默认选中第一天（今天）时必须同步 selectedDateLabel，
      // 否则用户不点日期就下一步，确认页只显示时间、没有日期。
      selectedDateLabel: first.date ? (first.month + '月' + first.day + '日 ' + first.weekDay) : '',
      filteredServices: this.filterServices(this.data.activeCat)
    };

    // 从项目详情页带入首个项目（仍可继续加选其他项目）
    if (opts.serviceId) {
      const svc = mock.services.find(x => x.id === parseInt(opts.serviceId));
      if (svc) Object.assign(initial, this.buildSelection([svc.id]));
    }
    // 入口路径 B：从化妆师列表/详情「预约 TA」带 artistId 进来 → 单列模式
    if (opts.artistId) {
      const aid = parseInt(opts.artistId);
      Object.assign(initial, {
        entryMode: 'artist',
        lockedArtistId: aid,
        selectedArtistId: aid,
        selectedArtist: mock.artists.find(a => a.id === aid) || null
      });
    }

    // 初始步骤：已带入服务就直接到选日期
    initial.step = (initial.selectedServiceIds || []).length > 0 ? 2 : 1;
    this.setData(initial);
  },

  // 页面销毁时清掉未触发的延时回调，避免销毁后仍持有页面实例并执行跳转
  // （官方《内存优化》§5.1 案例三：页面实例被异步回调长时间引用）。
  onUnload() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  },

  // ===== 步骤1：选服务（可多选）=====
  /** 按分类筛选项目——纯计算，不碰 setData（规范 §2.1 逻辑下沉，可单测） */
  filterServices(cat) {
    return cat === 0 ? mock.services : mock.services.filter(s => s.categoryId === cat);
  },

  buildServiceList() {
    this.setData({ filteredServices: this.filterServices(this.data.activeCat) });
  },

  switchCategory(e) {
    const cat = parseInt(e.currentTarget.dataset.id);
    if (cat === this.data.activeCat) return;
    // 分类与列表合并为一次 setData（官方 setData §2）
    this.setData({ activeCat: cat, filteredServices: this.filterServices(cat) });
  },

  // 点项目卡：已选则取消，未选则加上（PRD 3.6.1 可多选）
  toggleService(e) {
    const id = parseInt(e.currentTarget.dataset.id);
    const ids = this.data.selectedServiceIds.slice();
    const i = ids.indexOf(id);
    if (i >= 0) ids.splice(i, 1); else ids.push(id);
    this.applySelection(ids);
  },

  /**
   * 由所选项目 id 汇总出待写入 data 的补丁 —— 纯计算，不碰 setData。
   * 汇总口径只在这一处，避免各处各算一遍。
   * 总时长/总占格/订单金额/尾款 全部由所选项目推导（PRD 3.6.1 步骤 2、5.4）
   * @returns {Object} 可直接交给 setData 的补丁对象
   */
  buildSelection(ids) {
    const list = ids
      .map(id => mock.services.find(x => x.id === id))
      .filter(Boolean)
      .map(svc => ({
        id: svc.id, name: svc.name, price: svc.price, originalPrice: svc.originalPrice,
        duration: svc.duration, slotCount: svc.slotCount, image: svc.image
      }));
    const totalAmount = list.reduce((n, x) => n + (Number(x.price) || 0), 0);
    // 选中态 map：WXML 里 selectedMap[item.id] 可直接参与表达式运算（indexOf 不可用）
    const selectedMap = {};
    list.forEach(x => { selectedMap[x.id] = true; });
    return {
      selectedServiceIds: list.map(x => x.id),
      selectedMap: selectedMap,
      selectedServices: list,
      totalAmount: totalAmount,
      totalDuration: list.reduce((n, x) => n + (Number(x.duration) || 0), 0),
      totalSlotCount: list.reduce((n, x) => n + (Number(x.slotCount) || 0), 0),
      balanceDue: Math.max(0, totalAmount - this.data.deposit),
      // 项目变了 → 占格数变了 → 已选时间与化妆师全部作废，必须重选
      selectedTime: '',
      endTime: '',
      autoAssigned: false
    };
  },

  /** 应用项目选择：汇总走 buildSelection，本函数只负责 setData 与刷新网格 */
  applySelection(ids) {
    this.setData(this.buildSelection(ids));
    if (this.data.step === 3) this.loadGrid();
  },

  // ===== 步骤2：选化妆师 =====
  // 仅供从化妆师卡片直接选人的场景保留；档期网格里选人走 selectCell
  selectArtist(e) {
    const id = parseInt(e.currentTarget.dataset.id);
    if (id === this.data.selectedArtistId) return;
    this.setData({
      selectedArtistId: id,
      // 存对象而不是让 wxml 用 artists[id-1] 索引：
      // id-1 只在 id 恰好 1..N 且顺序不变时成立，增删化妆师后确认页会显示错的人。
      selectedArtist: mock.artists.find(a => a.id === id) || null,
      selectedTime: '',
      endTime: ''
    });
  },

  // ===== 步骤3：选日期 =====
  selectDate(e) {
    const idx = parseInt(e.currentTarget.dataset.idx);
    const d = this.data.dates[idx];
    if (idx === this.data.selectedDateIdx) return;
    this.setData({
      selectedDateIdx: idx,
      selectedDateLabel: d.month + '月' + d.day + '日 ' + d.weekDay,
      selectedTime: '',
      endTime: '',
      autoAssigned: false
    });
    if (this.data.step === 3) this.loadGrid();
  },

  // ===== 步骤3：档期网格（PRD 3.6.2）=====
  // 纵轴时间、横轴化妆师，点格子同时选定时间与化妆师。
  // 判定逻辑不在本页实现，一律走 mock.buildDayGrid —— 与服务端复核、与排班页共用同一套规则。
  loadGrid() {
    const date = this.data.dates[this.data.selectedDateIdx];
    if (!date) return;

    // 先清理超时未支付订单，避免过期单继续占着档期
    app.expireUnpaidOrders();

    // 路径 B 只渲染带入的那一列；路径 A 渲染全部
    const cols = this.data.entryMode === 'artist'
      ? mock.artists.filter(a => a.id === this.data.lockedArtistId)
      : mock.artists;

    const schedules = {};
    cols.forEach(a => { schedules[a.id] = mock.getArtistSchedule(a.id); });

    const grid = mock.buildDayGrid({
      artists: cols,
      schedules: schedules,
      bookings: app.globalData.bookings,
      date: date.date,
      slotCount: this.data.totalSlotCount || 1,
      isToday: date.isToday,
      now: new Date()
    });

    const rowByTime = {};
    grid.rows.forEach(r => { rowByTime[r.time] = r; });

    const groups = GRID_GROUPS.map(g => {
      const slots = g.key === 'am' ? mock.SLOT_AM : (g.key === 'pm' ? mock.SLOT_PM : mock.SLOT_EVE);
      const rows = slots.map(t => ({
        time: t,
        okCount: rowByTime[t].okCount,
        okArtistIds: rowByTime[t].okArtistIds,
        cells: grid.columns.map(c => ({
          artistId: c.artistId,
          state: c.cells[t],
          ok: c.cells[t] === CELL_OK
        }))
      }));
      return {
        key: g.key,
        label: g.label,
        okCount: rows.reduce((n, r) => n + (r.okCount > 0 ? 1 : 0), 0),
        // 默认展开「有可约时段」的第一段，避免 34 行全摊开
        open: false,
        rows: rows
      };
    });
    const firstOpen = groups.find(g => g.okCount > 0);
    if (firstOpen) firstOpen.open = true;

    this.setData({
      gridArtists: grid.columns.map(c => ({ artistId: c.artistId, name: c.name, avatar: c.avatar, avatarColor: c.avatarColor, isBoss: c.isBoss })),
      gridGroups: groups,
      gridEmpty: grid.rows.every(r => r.okCount === 0),
      selectedTime: '',
      endTime: '',
      autoAssigned: false
    });
  },

  /**
   * 折叠/展开某一段：只传变化的那一个字段。
   * 原实现整棵 gridGroups（34 行 × N 列 ≈ 上百个 cell 对象）全量重传，只为翻一个布尔——
   * 官方《合理使用 setData》§5：「setData 应只传入发生变化的字段」。
   */
  toggleGroup(e) {
    const key = e.currentTarget.dataset.key;
    const idx = this.data.gridGroups.findIndex(g => g.key === key);
    if (idx < 0) return;
    this.setData({ ['gridGroups[' + idx + '].open']: !this.data.gridGroups[idx].open });
  },

  // 点格子：同时定下时间与化妆师
  selectCell(e) {
    const { time, artistid, ok } = e.currentTarget.dataset;
    if (!ok) return;
    const aid = parseInt(artistid);
    this.applyPick(aid, time, false);
  },

  // 「该时间任意化妆师」：在有空的人里按当日接单量最少分配（PRD 5.2）
  pickAnyArtist(e) {
    const time = e.currentTarget.dataset.time;
    const row = this.findRow(time);
    if (!row || row.okCount === 0) { util.showToast('该时间暂无化妆师有空'); return; }
    const date = this.data.dates[this.data.selectedDateIdx];
    const aid = mock.pickLeastLoadedArtist(app.globalData.bookings, date.date, row.okArtistIds, mock.artists);
    if (!aid) { util.showToast('该时间暂无化妆师有空'); return; }
    this.applyPick(aid, time, true);
    const artist = mock.artists.find(a => a.id === aid);
    util.showToast('已为你安排 ' + (artist ? artist.name : ''), 'success');
  },

  findRow(time) {
    for (const g of this.data.gridGroups) {
      const r = g.rows.find(x => x.time === time);
      if (r) return r;
    }
    return null;
  },

  applyPick(artistId, time, auto) {
    const slotCount = this.data.totalSlotCount || 1;
    this.setData({
      selectedArtistId: artistId,
      selectedArtist: mock.artists.find(a => a.id === artistId) || null,
      selectedTime: time,
      endTime: mock.calcEndTime(time, slotCount),
      autoAssigned: !!auto
    });
  },

  // 路径 B 的「查看其他化妆师」/ 切回单列
  toggleEntryMode() {
    const next = this.data.entryMode === 'artist' ? 'time' : 'artist';
    if (next === 'artist' && !this.data.lockedArtistId) return;
    this.setData({ entryMode: next });
    this.loadGrid();
  },

  // ===== 步骤4：备注 =====
  onRemarkInput(e) { this.setData({ remark: e.detail.value }); },

  // ===== 步骤控制（四步）=====
  goStep(n) {
    this.setData({ step: n });
    if (n === 3) this.loadGrid();
  },

  nextStep() {
    const { step, selectedServiceIds, selectedTime, selectedArtistId } = this.data;
    if (step === 1) {
      if (selectedServiceIds.length === 0) { util.showToast('请至少选择一个项目'); return; }
      this.goStep(2);
    } else if (step === 2) {
      this.goStep(3);
    } else if (step === 3) {
      // 时间与化妆师在网格里一次选定，两者必须同时有值
      if (!selectedTime || !selectedArtistId) { util.showToast('请在档期表里选择时间与化妆师'); return; }
      this.goStep(4);
    }
  },

  prevStep() {
    if (this.data.step > 1) this.goStep(this.data.step - 1);
  },

  // ===== 步骤4：提交支付 =====
  // 生成「待支付」订单并弹起定金支付 ¥50（PRD 3.6.1 步骤 5）
  submitOrder() {
    const { selectedServices, selectedArtistId, selectedTime, endTime, remark } = this.data;
    if (!selectedServices || selectedServices.length === 0) { util.showToast('预约信息不完整，请返回重选'); return; }
    const artist = mock.artists.find(a => a.id === selectedArtistId);
    if (!artist) { util.showToast('请选择化妆师'); return; }
    const date = this.data.dates[this.data.selectedDateIdx];

    const booking = {
      // 项目快照：价格随单落库，之后老板改价不影响历史订单（PRD 5.3 价格快照）
      services: selectedServices.map(x => ({
        id: x.id, name: x.name, price: x.price,
        duration: x.duration, slotCount: x.slotCount, image: x.image
      })),
      totalAmount: this.data.totalAmount,
      totalDuration: this.data.totalDuration,
      totalSlotCount: this.data.totalSlotCount,
      artistId: artist.id,
      artistName: artist.name,
      artistTitle: artist.title,
      date: date.date,
      dateLabel: date.month + '月' + date.day + '日 ' + date.weekDay,
      startTime: selectedTime,
      endTime: endTime,
      remark: remark.trim()
    };

    util.showLoading('提交订单中...');
    // saveBooking 返回 Promise（云模式走 createBooking 云函数，订单号/金额由服务端产出）
    app.saveBooking(booking).then((saved) => {
      util.hideLoading();

      // 弹起定金支付（PRD 3.6.1 步骤 5：生成待支付订单 + 定金 ¥50，抵扣尾款）
      wx.showModal({
        title: '支付定金',
        content: '定金 ¥' + saved.deposit + '，尾款 ¥' + saved.balanceDue + ' 到店付\n'
          + util.orderServicesText(saved) + ' · ' + saved.artistName + '\n'
          + saved.dateLabel + ' ' + saved.startTime + '~' + saved.endTime,
        confirmText: '立即支付',
        cancelText: '稍后支付',
        confirmColor: '#A2664A',
        success: (res) => {
          if (res.confirm) {
            this.doPay(saved);
          } else {
            util.showToast('订单已生成，可稍后在订单中支付定金');
            this._timer = setTimeout(() => { wx.redirectTo({ url: '/pages/orders/orders' }); }, 1200);
          }
        }
      });
    }).catch((err) => {
      util.hideLoading();
      util.showToast(err.message || '下单失败，请重试');
    });
  },

  doPay(order) {
    util.showLoading('拉起支付中...');
    app.payDeposit(order.id)
      .then(() => {
        util.hideLoading();
        util.showToast('定金支付成功', 'success');
        this._timer = setTimeout(() => { wx.redirectTo({ url: '/pages/orders/orders' }); }, 1200);
      })
      .catch((err) => {
        util.hideLoading();
        util.showToast(err.message || '支付未完成');
      });
  }
});
