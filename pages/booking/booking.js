// pages/booking/booking.js - 预约下单页（PRD 3.6）
// 三步：1 选项目（可多选）→ 2 选时间（日期条 + 档期网格同屏，时间与化妆师一步选定）→ 3 备注并提交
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
const amount = require('../../utils/amount.js');   // 时段加价与定金
const app = getApp();

// 三步：日期与档期网格同屏（选完日期直接在下方点时段，省一次「下一步」）
const STEPS = [
  { key: 1, label: '项目' },
  { key: 2, label: '选时间' },
  { key: 3, label: '提交' }
];

// 档期网格的分组（与 PRD 3.6.2 一致）
const GRID_GROUPS = [
  { key: 'dawn', label: '凌晨 00:00~06:00' },
  { key: 'am', label: '上午 06:00~12:00' },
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
    categories: mock.getActiveCategories(),   // 只出有上架项目的分类（上架状态以云集合 services 为准）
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
    balanceDue: 0,           // 尾款 = 应收合计 − 预收（PRD 5.4 定金抵扣）
    // 时段规则算出来的（doc/金额与时段规则方案.md）。
    // 🔴 加价取决于**选的时间**，所以这几个值必须在选完时间后才算得准，
    //    选项目时算不出来（那时还不知道约几点）。
    surcharge: 0,
    surchargeNote: '',
    payableTotal: 0,         // 应收合计 = 项目小计 + 时段加价
    noPrepay: false,         // 这个时段免定金：不弹支付，直接约上
    fullPrepay: false,       // 金额 ≤ 定金上限 → 全额预收，文案改说「全额预付」
    // 化妆师
    // 注：全量化妆师名单不进 data —— 本页 wxml 渲染的是 pickerArtists（选人行），
    // 用不到的字段进 data 会被深拷贝并传到视图层
    // （官方《合理使用 setData》§4「data 应只包括渲染相关的数据」）。
    selectedArtistId: 0,
    selectedArtist: null,
    // 步骤2：选日期
    dates: [],
    selectedDateIdx: 0,
    selectedDateLabel: '',
    // 步骤2：选人 + 时段（2026-08-27 交互改版：先选化妆师，再看 TA 的时段，替代 4 列平铺网格）
    pickerArtists: [],       // 选人行：[{ id, name, avatarImage, avatar, avatarColor, isBoss }]，首项 id=-1 谁都行
    pickerId: -1,            // 当前选中的化妆师；-1 = 谁都行（时段并集，选时按接单量分配）
    showPicker: true,        // 路径 B（预约 TA 进来）人已定 → false，只显示 TA 的时段 + 「换人」入口
    slotSections: [],        // [{ key, label, open, okCount, slots: [{ time, ok }] }]
    gridEmpty: false,        // 当天（按当前所选的人）排不下所选项目
    gridLoading: false,      // 云模式拉档期期间：显示加载态而不是空白（切日期不再像卡死）
    selectedTime: '',
    endTime: '',
    autoAssigned: false,     // 本次化妆师是否由「任意化妆师」自动分配
    // 步骤4：备注
    remark: '',
    customerName: '',        // 顾客称呼，老板订单页靠它认人
    // 定金制
    // 预收金额随所选项目重算（低价项目全额预收，见 util.calcDeposit）；
    // 未选项目时先摆定金上限，选完立刻被 buildSelection 覆盖
    deposit: config.deposit.amount
  },

  /**
   * 首屏数据一次性组装后只 setData 一次。
   * 原实现在 onLoad 里连续 setData 四次（基础数据 / 服务列表 / 入口化妆师 / 步骤），
   * 官方《合理使用 setData》§2 要求「对连续的 setData 调用尽可能的进行合并」。
   */
  onLoad(opts) {
    // 拉时段规则。🔴 不阻塞首屏 —— 拉到之前按 config 的默认值显示（等于旧行为），
    //    拉到后如果时间已选就重算一次。规则拉不到不能让顾客约不了单。
    app.loadTimeRules()
      .then(() => {
        if (this.data.selectedTime) this.setData(this.moneyForTime(this.data.selectedTime));
      })
      .catch(() => {});

    const dates = util.getFutureDates(config.booking.futureDays);
    const first = dates[0] || {};
    const initial = {
      dates: dates,
      // 带出上次填的称呼，回头客不用每次重填
      customerName: wx.getStorageSync('customerName') || '',
      // 手机号。回头客免填 —— 和称呼同一个口径
      customerPhone: wx.getStorageSync('customerPhone') || '',
      phoneInvalid: false,
      selectedDateIdx: 0,
      // 默认选中第一天（今天）时必须同步 selectedDateLabel，
      // 否则用户不点日期就下一步，确认页只显示时间、没有日期。
      selectedDateLabel: first.date ? (first.month + '月' + first.day + '日 ' + first.weekDay) : '',
      filteredServices: this.filterServices(this.data.activeCat)
    };

    // 从项目详情页带入首个项目（仍可继续加选其他项目）
    if (opts.serviceId) {
      // 深链可能指向已下架项目（老分享卡片），只认上架的，否则等于绕过上下架配置
      const svc = mock.getServices().find(x => x.id === parseInt(opts.serviceId));
      if (svc) Object.assign(initial, this.buildSelection([svc.id]));
    }
    // 入口路径 B：从化妆师列表/详情「预约 TA」带 artistId 进来 → 选人行预选 TA（仍可随时切别人）
    if (opts.artistId) {
      const aid = parseInt(opts.artistId);
      Object.assign(initial, {
        pickerId: aid,
        showPicker: false,   // 人已定，选时间步不再展示整排选人（有「换人」入口）
        selectedArtistId: aid,
        selectedArtist: mock.getArtists().find(a => a.id === aid) || null
      });
    }

    // 初始步骤：已带入服务就直接到选时间
    initial.step = (initial.selectedServiceIds || []).length > 0 ? 2 : 1;
    this.setData(initial);
    // 排班已在 App.onLaunch 并行预热并会话内缓存（app.loadSchedules 有 _schedulesLoaded），
    // 这里调一次是幂等的：命中缓存直接返回，不产生往返。
    if (app.isCloudData()) app.loadSchedules().catch(() => {});

    // 🔴 直达入口（立即预约/预约TA）落在第 2 步时必须建档期视图——
    // 只有 goStep(2) 会触发 loadGrid，onLoad 直接 setData step 不会（review 抓出的 P0：
    // 直达进来时段区全空且无空态提示）。
    if (this.data.step === 2) this.loadGrid();
  },

  // 页面销毁时清掉未触发的延时回调，避免销毁后仍持有页面实例并执行跳转
  // （官方《内存优化》§5.1 案例三：页面实例被异步回调长时间引用）。
  onUnload() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  },

  // ===== 步骤1：选服务（可多选）=====
  /** 按分类筛选项目——纯计算，不碰 setData（规范 §2.1 逻辑下沉，可单测） */
  filterServices(cat) {
    const live = mock.getServices();
    return cat === 0 ? live : live.filter(s => s.categoryId === cat);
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
      // 只按上架表取：选中来源（分类筛选/深链）都已过滤，这里再兜一层，
      // 万一有下架 id 混进来直接被 filter(Boolean) 丢掉，不会带进订单
      .map(id => mock.getServices().find(x => x.id === id))
      .filter(Boolean)
      .map(svc => ({
        id: svc.id, name: svc.name, price: svc.price, originalPrice: svc.originalPrice,
        duration: svc.duration, slotCount: svc.slotCount, image: svc.image
      }));
    const totalAmount = list.reduce((n, x) => n + (Number(x.price) || 0), 0);
    // 预收金额口径只有 util.calcDeposit 一处：¥38 的项目收 ¥50 定金比项目还贵，
    // 金额 ≤ 定金上限时全额预收，尾款为 0（2026-08-28 用户拍板）
    const deposit = util.calcDeposit(totalAmount);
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
      deposit: deposit,
      fullPrepay: util.isFullPrepay(totalAmount),
      balanceDue: Math.max(0, totalAmount - deposit),
      // 项目变了 → 占格数变了 → 已选时间与化妆师全部作废，必须重选
      selectedTime: '',
      endTime: '',
      autoAssigned: false,
      // 时间作废了，时段相关的金额也一起清 —— 留着会显示上一次选的时段的加价
      surcharge: 0,
      surchargeNote: '',
      payableTotal: totalAmount,
      noPrepay: false
    };
  },

  /**
   * 应用项目选择：汇总走 buildSelection，本函数只负责 setData 与刷新网格。
   * 换项目只改「需要连续几格」，占用数据没变 → 用缓存重算，不再往返
   *（实测每次往返 440~630ms，换个项目就等半秒很难受）。
   */
  applySelection(ids) {
    this.setData(this.buildSelection(ids));
    if (this.data.step !== 2) return;
    const date = this.data.dates[this.data.selectedDateIdx];
    const cachedOcc = date && this._occCache && this._occCache[date.date];
    if (app.isCloudData() && cachedOcc) this.buildGridFrom(cachedOcc, date);
    else this.loadGrid();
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
    if (this.data.step === 2) this.loadGrid();
  },

  // ===== 步骤2：选人 + 时段（PRD 3.6.2 改版）=====
  // 档期判定仍一律走 mock.buildDayGrid（与排班页共用同一套规则），页面只做视图裁剪：
  // 全量网格存在 this._grid（渲染无关，不进 data），data 里只放当前所选化妆师的时段列表。
  loadGrid() {
    const date = this.data.dates[this.data.selectedDateIdx];
    if (!date) return;

    // 云模式：占用数据必须来自服务端 occupancy——listBookings 默认只回本人订单，
    // 用它画档期会把别人占的格画成可约（review F4）。失败时退化用本地缓存并提示。
    if (app.isCloudData()) {
      // 占用数据按天缓存：一次会话里来回切日期不再重复往返
      // （实测每次云调用 440~630ms，是微信云函数的固有往返，只能靠少调）。
      // 下单/放弃后会 invalidate 对应日期（见 invalidateOccupancy）。
      this._occCache = this._occCache || {};
      const cached = this._occCache[date.date];
      if (cached) {
        this.buildGridFrom(cached, date);
        this.setData({ gridLoading: false });
        // 后台静默刷新，拿到新数据再重画（先给结果、再校正，用户不等）
        app.callData('listBookings', { scope: 'occupancy', date: date.date })
          .then((r) => {
            const occ = this.toOccupancy(r);
            this._occCache[date.date] = occ;
            if (this.data.dates[this.data.selectedDateIdx] === date) this.buildGridFrom(occ, date);
          })
          .catch(() => {});
        return Promise.resolve();
      }

      // 排班与占用都必须来自服务端：排班存云后 storage 不再是权威源。
      // 期间显示加载态、保留旧网格不清空——否则切日期时整片区域闪白，观感像卡死。
      this.setData({ gridLoading: true });
      return Promise.all([
        app.callData('listBookings', { scope: 'occupancy', date: date.date }),
        app.loadSchedules()
      ])
        .then(([r]) => {
          const occ = this.toOccupancy(r);
          this._occCache[date.date] = occ;
          this.buildGridFrom(occ, date);
        })
        .catch(() => {
          util.showToast('档期加载失败，显示的可能不准，请重试');
          this.buildGridFrom(app.globalData.bookings, date);
        })
        .then(() => this.setData({ gridLoading: false }));
    }

    // 本地模式：先清理超时未支付订单，避免过期单继续占着档期
    app.expireUnpaidOrders();
    this.buildGridFrom(app.globalData.bookings, date);
  },

  /** 服务端 occupancy → buildDayGrid 需要的 bookings 形状 */
  toOccupancy(r) {
    return (r.occupancy || []).map(o => ({
      artistId: o.artistId, date: o.date, status: 'confirmed',
      // 🔴 totalDuration 必须透传：少了它 bookedRangesOf 会按 totalSlotCount×30 算，
      //    别人 45 分钟的单会被画成占 60 分钟，10:45 这个空位就看不见了
      startTime: o.startTime, totalDuration: o.totalDuration, totalSlotCount: o.totalSlotCount
    }));
  },

  /** 下单/放弃后该日期的占用已变，清缓存迫使下次重新拉 */
  invalidateOccupancy(dateStr) {
    if (this._occCache) delete this._occCache[dateStr];
  },

  // 用给定的占用数据构建档期视图（bookings 同时供「谁都行」按当日接单量分配用）
  buildGridFrom(bookings, date) {
    this._gridBookings = bookings;

    const schedules = {};
    mock.getArtists().forEach(a => { schedules[a.id] = mock.getArtistSchedule(a.id); });

    const grid = mock.buildDayGrid({
      artists: mock.getArtists(),
      schedules: schedules,
      bookings: bookings,
      date: date.date,
      // 🔴 按真实总时长排档期（2026-09-20「任意分钟」）。
      //    以前传 slotCount，45 分钟的项目会按 60 分钟占位，下一单只能等整点。
      durationMin: this.data.totalDuration || 0,
      slotCount: this.data.totalSlotCount || 1,
      isToday: date.isToday,
      now: new Date()
    });
    // 渲染无关的全量结果挂实例（官方 setData §4：data 只放界面用到的数据）
    this._grid = grid;
    this._rowByTime = {};
    grid.rows.forEach(r => { this._rowByTime[r.time] = r; });
    this._cellsByArtist = {};
    grid.columns.forEach(c => { this._cellsByArtist[c.artistId] = c.cells; });

    const pickerArtists = [{ id: -1, name: '谁都行', avatarImage: '', avatar: '任', avatarColor: '#EFE7D9', isBoss: false }]
      .concat(mock.getArtists().map(a => ({
        id: a.id, name: a.name, avatarImage: a.avatarImage || '', avatar: a.avatar,
        avatarColor: a.avatarColor, isBoss: a.isBoss
      })));

    this.setData(Object.assign(
      { pickerArtists: pickerArtists, selectedTime: '', endTime: '', autoAssigned: false },
      this.buildSlotSections(this.data.pickerId)
    ));
  },

  /**
   * 按当前所选化妆师裁剪时段视图 —— 纯计算，不碰 setData。
   * pickerId = -1（谁都行）时 ok = 该时段有任意化妆师可约。
   * @returns {Object} { slotSections, gridEmpty }
   */
  buildSlotSections(pickerId) {
    const cells = pickerId > 0 ? this._cellsByArtist[pickerId] : null;
    const sections = GRID_GROUPS.map(g => {
      // 🔴 用 START_*（15 分钟步进），不是 SLOT_*（30 分钟排班格）——
      //    2026-09-20「任意分钟」后两者不再相等，用错了顾客就选不到 10:45
      const slotList = g.key === 'dawn' ? mock.START_DAWN
        : (g.key === 'am' ? mock.START_AM : (g.key === 'pm' ? mock.START_PM : mock.START_EVE));
      const slots = slotList.map(t => ({
        time: t,
        ok: cells ? cells[t] === CELL_OK : this._rowByTime[t].okCount > 0
      }));
      const okCount = slots.reduce((n, x) => n + (x.ok ? 1 : 0), 0);
      return { key: g.key, label: g.label, okCount: okCount, open: false, slots: slots };
    });
    // 默认展开「有可约时段」的第一段，避免 96 个时刻全摊开
    const firstOpen = sections.find(x => x.okCount > 0);
    if (firstOpen) firstOpen.open = true;
    return { slotSections: sections, gridEmpty: sections.every(x => x.okCount === 0) };
  },

  // 「换人」入口：展开选人行（路径 B 进来默认收起）
  showPickerRow() {
    this.setData({ showPicker: true });
  },

  // 选人行：切化妆师（或谁都行）→ 只重算时段视图，已选时间作废
  pickArtistTab(e) {
    const id = Number(e.currentTarget.dataset.id);
    if (id === this.data.pickerId) return;
    this.setData(Object.assign(
      { pickerId: id, selectedTime: '', endTime: '', autoAssigned: false },
      this.buildSlotSections(id)
    ));
  },

  /**
   * 折叠/展开某一段：只传变化的那一个字段
   * （官方《合理使用 setData》§5：'slotSections[i].open' 路径 key 局部更新）。
   */
  toggleGroup(e) {
    const key = e.currentTarget.dataset.key;
    const idx = this.data.slotSections.findIndex(g => g.key === key);
    if (idx < 0) return;
    this.setData({ ['slotSections[' + idx + '].open']: !this.data.slotSections[idx].open });
  },

  // 点时段胶囊：指定人 → 直接定；谁都行 → 按当日接单量最少分配（PRD 5.2）
  // 选完时段**不自动**进下一步（2026-08-28 用户拍板保持手动，便于反悔改时间）
  selectSlotChip(e) {
    const { time, ok } = e.currentTarget.dataset;
    if (!ok) return;
    if (this.data.pickerId > 0) {
      this.applyPick(this.data.pickerId, time, false);
      return;
    }
    const row = this._rowByTime[time];
    if (!row || row.okCount === 0) { util.showToast('该时间暂无化妆师有空'); return; }
    const date = this.data.dates[this.data.selectedDateIdx];
    const aid = mock.pickLeastLoadedArtist(this._gridBookings || app.globalData.bookings, date.date, row.okArtistIds, mock.getArtists());
    if (!aid) { util.showToast('该时间暂无化妆师有空'); return; }
    this.applyPick(aid, time, true);
    const artist = mock.getArtists().find(a => a.id === aid);
    util.showToast('已为你安排 ' + (artist ? artist.name : ''), 'success');
  },

  // 🔴 结束时刻按真实时长算，不再按格数 —— 10:15 + 45 分钟要显示 11:00，
  //    按格数会显示 11:15（多算 15 分钟，顾客以为占用更久）。
  //    ⚠️ 注释放在函数外：测试有条断言盯着「applyPick 之后 400 字符内要出现 moneyForTime」
  applyPick(artistId, time, auto) {
    const durationMin = this.data.totalDuration || (this.data.totalSlotCount || 1) * 30;
    this.setData(Object.assign({
      selectedArtistId: artistId,
      selectedArtist: mock.getArtists().find(a => a.id === artistId) || null,
      selectedTime: time,
      endTime: mock.calcEndTimeByMinutes(time, durationMin),
      autoAssigned: !!auto
    }, this.moneyForTime(time)));
  },

  /**
   * 按选定时间重算金额。
   *
   * 🔴 必须在选完时间之后算：加价和定金都由时段决定（涵涵在收费设置里配的），
   *    选项目那一步压根不知道要约几点。
   * 🔴 这里算只为了**给顾客看**。真正落库的金额由 createBooking 服务端重算，
   *    端上这份不作为依据（否则改端上参数就能免定金、免加价）。
   */
  moneyForTime(time) {
    const rules = app.globalData.timeRules;
    const basic = app.globalData.shopBasic;
    const depFallback = (basic && Number(basic.depositAmount)) || config.deposit.amount;
    const bill = amount.computeAmount(this.data.totalAmount, time, rules, depFallback);
    return {
      surcharge: bill.surcharge,
      surchargeNote: bill.surchargeNote,
      payableTotal: bill.total,
      deposit: bill.prepaid,
      balanceDue: bill.balanceDue,
      fullPrepay: bill.fullPrepay,
      noPrepay: bill.noPrepay
    };
  },

  // ===== 步骤4：备注 =====
  onRemarkInput(e) { this.setData({ remark: e.detail.value }); },

  /**
   * 顾客称呼。
   * 🔴 用微信昵称输入框（type="nickname"）而不是 wx.getUserProfile ——
   * 后者 2022 年已被回收，现在只返「微信用户」+ 灰头像，存进订单等于没存。
   * 昵称输入框让顾客一键带出自己的昵称，也能自己改（2026-08-30 用户口径：先做昵称，别搞复杂）。
   */
  onCustomerNameInput(e) { this.setData({ customerName: e.detail.value }); },

  /**
   * 手机号输入。只留数字 —— 顾客常粘进来带空格或 +86 的串。
   * 校验在提交时做；输入过程中只在填够 11 位后才提示，
   * 一输第一个数字就报红很烦。
   */
  onCustomerPhoneInput(e) {
    const v = String(e.detail.value || '').replace(/\D/g, '').slice(0, 11);
    this.setData({
      customerPhone: v,
      phoneInvalid: v.length === 11 && !/^1[3-9]\d{9}$/.test(v)
    });
  },

  // ===== 步骤控制（三步）=====
  goStep(n) {
    this.setData({ step: n });
    if (n === 2) this.loadGrid();
  },

  nextStep() {
    const { step, selectedServiceIds, selectedTime, selectedArtistId } = this.data;
    if (step === 1) {
      if (selectedServiceIds.length === 0) { util.showToast('请至少选择一个项目'); return; }
      this.goStep(2);
    } else if (step === 2) {
      // 时间与化妆师在网格里一次选定，两者必须同时有值
      if (!selectedTime || !selectedArtistId) { util.showToast('请在档期表里选择时间与化妆师'); return; }
      this.goStep(3);
    }
  },

  prevStep() {
    if (this.data.step > 1) this.goStep(this.data.step - 1);
  },

  // ===== 步骤4：提交支付 =====
  // 生成「待支付」订单并弹起定金支付 ¥50（PRD 3.6.1 步骤 5）
  submitOrder() {
    // 授权请求必须贴着点击手势（见 askSubscribe 注释），放在本函数最前面
    this.askSubscribe();
    const { selectedServices, selectedArtistId, selectedTime, endTime, remark, customerName, customerPhone } = this.data;
    // 记住这次填的称呼和手机号，下次进来直接带出（回头客免填）
    const cname = String(customerName || '').trim();
    if (cname) wx.setStorageSync('customerName', cname);

    // 🔴 手机号选填，但填了就必须是有效的 —— 存个错号比不存更坏：
    //    涵涵以为能联系上，真要改时间时才发现打不通。
    //    选填的理由与称呼一致：不能因为没填就把生意拦下来。
    const cphone = String(customerPhone || '').replace(/\D/g, '');
    if (cphone && !/^1[3-9]\d{9}$/.test(cphone)) {
      this.setData({ phoneInvalid: true, step: 3 });
      util.showToast('手机号填错了，检查一下');
      return;
    }
    if (cphone) wx.setStorageSync('customerPhone', cphone);
    if (!selectedServices || selectedServices.length === 0) { util.showToast('预约信息不完整，请返回重选'); return; }
    const artist = mock.getArtists().find(a => a.id === selectedArtistId);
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
      remark: remark.trim(),
      customerName: String(customerName || '').trim(),
      customerPhone: cphone
    };

    util.showLoading('正在锁定档期...');
    // saveBooking 返回 Promise（云模式走 createBooking 云函数，订单号/金额由服务端产出）
    app.saveBooking(booking).then((saved) => {
      util.hideLoading();
      this.invalidateOccupancy(date.date);   // 这天多了一单，缓存作废

      // 🔴 免定金的时段（涵涵在收费设置里把那段定金设成 0）：**不拉支付**。
      //    服务端已经把它建成「待确认」，这里再弹「支付定金锁定档期」会
      //    ① 让她去支付一个 0 元订单（真实微信支付会直接拒）
      //    ② 点「放弃」还会把单删掉 —— 而她明明已经约上了
      if (saved.bill ? saved.bill.noPrepay : Number(saved.deposit) === 0) {
        wx.showModal({
          title: '已约上',
          content: '这个时段不用交定金。\n'
            + util.orderServicesText(saved) + ' · ' + saved.artistName + '\n'
            + saved.dateLabel + ' ' + saved.startTime + '~' + saved.endTime
            + '\n\n到店支付 ¥' + ((saved.bill && saved.bill.total) || saved.totalAmount)
            + '。等店长确认后生效。',
          showCancel: false,
          confirmText: '知道了',
          confirmColor: '#A2664A',
          success: () => this.afterBooked(saved),
          fail: () => this.afterBooked(saved)
        });
        return;
      }

      // 弹起定金支付。
      // 🔴 口径（2026-08-28 用户拍板）：**必须交钱才能占用档期**——没有「稍后支付」，
      // 点「放弃」或支付失败一律立即删单释放档期，不给未付款的单留占位权。
      wx.showModal({
        title: '支付定金锁定档期',
        content: '定金 ¥' + saved.deposit + '，尾款 ¥' + saved.balanceDue + ' 到店付\n'
          + util.orderServicesText(saved) + ' · ' + saved.artistName + '\n'
          + saved.dateLabel + ' ' + saved.startTime + '~' + saved.endTime
          + '\n\n未支付不会为你保留该时段。',
        confirmText: '立即支付',
        cancelText: '放弃',
        confirmColor: '#A2664A',
        success: (res) => {
          if (res.confirm) this.doPay(saved);
          else this.releaseUnpaid(saved.id, '已放弃，档期已释放');
        },
        fail: () => this.releaseUnpaid(saved.id, '')   // 弹窗异常也不能留下占位单
      });
    }).catch((err) => {
      util.hideLoading();
      util.showToast(err.message || '下单失败，请重试');
    });
  },

  /**
   * 请求「预约确认」订阅授权。
   * 🔴 必须在 bindtap 处理函数里**同步**调用：微信要求 requestSubscribeMessage
   * 由用户点击手势触发（实测报错 can only be invoked by user TAP gesture）。
   * 原来放在支付流程里（wx.showModal 回调之后）调，手势上下文已丢——授权根本拿不到。
   * 同意/拒绝/未配置模板都不影响后续流程：通知是增值，不是门槛。
   */
  askSubscribe() {
    if (!wx.requestSubscribeMessage) return;
    const tmpls = config.subscribeTmpl || {};
    // 🔴 微信一次性订阅：**一次授权只能发一条**，单次最多请求 3 个模板。
    //    所以顾客侧 5 条通知里，只有 config.subscribePriority 那 3 个在下单时占额度
    //    （用户 2026-09-07 拍板「钱的事优先」：接单结果 / 退款结果 / 24h 提醒）。
    //    剩下两条（超时取消、化妆师已调整）靠她之后进小程序时补授权 ——
    //    发不出去时站内仍看得到，不是丢信息。
    // 🔴 空串要过滤掉：还没在公众平台申请的模板传进去会让整次请求失败，
    //    连已申请的那几个也一起授权不上。
    const ids = (config.subscribePriority || ['confirm'])
      .map((k) => tmpls[k])
      .filter(Boolean)
      .slice(0, 3);
    if (!ids.length) return;
    wx.requestSubscribeMessage({ tmplIds: ids, complete: () => {} });
  },

  /**
   * 下单完成后跳订单页。免定金的单不经过支付，也要走这条路 ——
   * 否则她点完「知道了」停在预约页，不知道自己到底约上没有。
   */
  afterBooked() {
    this._timer = setTimeout(() => { wx.switchTab({ url: '/pages/orders/orders' }); }, 900);
  },

  doPay(order) {
    util.showLoading('拉起支付中...');
    app.payDeposit(order.id)
      .then(() => {
        util.hideLoading();
        util.showToast('定金支付成功', 'success');
        this._timer = setTimeout(() => { wx.switchTab({ url: '/pages/orders/orders' }); }, 1200);
      })
      .catch((err) => {
        util.hideLoading();
        // 支付未完成（用户在收银台取消 / 网络失败）→ 立即释放档期，不留占位单
        this.releaseUnpaid(order.id, err.message || '支付未完成，档期已释放');
      });
  },

  /**
   * 释放未支付的占位单（放弃 / 支付失败）。
   * 释放失败也不阻塞用户：服务端有 3 分钟支付窗口兜底会自动清。
   */
  releaseUnpaid(orderId, tip) {
    const d = this.data.dates[this.data.selectedDateIdx];
    app.abandonBooking(orderId)
      .catch(() => {})
      .then(() => {
        if (d) this.invalidateOccupancy(d.date);      // 档期已释放，缓存作废
        if (tip) util.showToast(tip);
        if (this.data.step === 2) this.loadGrid();   // 档期已变，重画
      });
  }
});
