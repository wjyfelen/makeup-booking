// app.js - 小程序入口（严格按 PRD v1.1 定金制）
// 双角色：customer 顾客 | boss 老板(涵涵)
const mock = require('./data/mock.js');
const config = require('./config.js');
const pay = require('./utils/pay.js');
const util = require('./utils/util.js');
const amount = require('./utils/amount.js');   // 算钱：时段规则 / 金额明细 / 收款流水

// 待支付订单锁定档期的兜底时长（config 未配置时使用）
const DEFAULT_UNPAID_EXPIRE_MINUTES = 3;

App({
  globalData: {
    userInfo: null,
    bookings: [],
    role: 'customer',       // customer | boss —— 视图身份，权限一律以服务端为准
    // 🔴 服务端是否已确认过真实身份。未确认前一律按顾客渲染：
    //    宁可老板多等一下才看到门店管理入口，也不能让顾客先看到
    //    （2026-08-30 用户拍板：身份写死涵涵和 Felen，名单在 users 集合）
    roleVerified: false,
    // 化妆师绑定的 artistId（0 = 不是化妆师）。由 staff.whoami 从服务端取，
    // 🔴 端上只是缓存显示用，所有「只看自己的」过滤都在服务端做（PRD §2.5）
    artistId: 0,
    timeRules: null,      // 时段规则（加价 + 定金），null = 还没拉过
    shopBasic: null,      // 定金上限 / 取消截止小时
    homeSections: ['services', 'artists'],   // 首页模块顺序（涵涵可调）
    // 分类 → 服务页（tab）的参数中转，消费后即清。
    // 🔴 2026-09-20 首页分类格删掉换成欢迎语后，暂时没有生产方了，
    //    消费方 pages/services/services.js 仍照常读（读到 null 就是不带分类进页面）。
    pendingCategoryId: null,
    apiBaseUrl: 'https://your-api-domain.com/api'
  },

  onLaunch() {
    // 启动同步链只保留两次必要的 storage 读取（订单、角色）——storage 是本演示版
    // 唯一持久层，这两份数据首屏就要用，无法省。排班表改为惰性初始化
    // （mock.loadScheduleCache），不再占用启动链路。
    // 依据：微信官方《启动性能优化 - 代码注入优化》§3「启动过程中减少同步 API 的调用」。
    this.loadRole();
    this.initCloud();      // 必须先 init 再 loadBookings——云模式下顺序反了首拉必失败（review F9）
    this.verifyRole().catch(() => {});   // 向服务端确认真实身份；没回来之前一律按顾客渲染
    // 🔴 启动即**并行**预取：实测云函数冷启动最高 2.1s、热调用仍 440~630ms
    //（微信云函数的固有往返，压不下去），只能靠「提前打」和「少打」。
    // 两个函数各自有冷启动，必须并行——串行等于把两次冷启动相加。
    this.loadBookings().catch((err) => console.warn('启动预取订单失败（页面 onShow 会重拉）', err));
    this.loadSchedules().catch(() => {});   // 预热 schedules，进预约页时已是热的
    this.loadArtists().catch(() => {});     // 预热化妆师，首页与预约页立刻有人可选
    this.loadServices().catch(() => {});    // 预热项目表，首页与服务页立刻有东西可看
    this.watchMemory();
  },

  /**
   * 内存告警时释放可重建的缓存（官方《内存优化》§4）。
   * App 级监听与小程序生命周期同寿，不需要解绑。
   */
  watchMemory() {
    if (!wx.onMemoryWarning) return;
    wx.onMemoryWarning(() => {
      mock.resetScheduleCache();   // 下次访问会从 storage 重新载入
      mock.resetArtistCache();     // 同上：下次访问回退默认名单，云数据再拉
      mock.resetServiceCache();    // 同上
    });
  },

  // ===== 角色管理（PRD 3.7 身份切换）=====
  /**
   * 先用上次记住的视图身份渲染（避免冷启动闪烁），真实权限由 verifyRole() 向服务端确认。
   * 🔴 storage 里的值只代表「上次看的是哪个视图」，**不代表有权限**——
   *    在 roleVerified 变 true 之前，页面一律按顾客对待。
   */
  loadRole() {
    const role = wx.getStorageSync('role') || 'customer';
    this.globalData.role = role;
  },

  /**
   * 向服务端确认真实身份（staff.whoami 查 users 集合）。
   * 名单不写死在代码里：以后要加店长用 staff.grantBoss，不必改代码发版。
   * 本地演示模式没有服务端，直接认本机开关（数据只在这台手机上，无所谓）。
   */
  verifyRole() {
    if (!this.isCloudData()) {
      // 演示模式没有服务端，数据只在这台手机上，本机开关就是唯一事实——
      // 允许自由切换（否则演示版根本看不到老板视图）
      this.globalData.realRole = 'boss';
      this.globalData.artistId = 0;
      this.globalData.roleVerified = true;
      return Promise.resolve(this.globalData.role);
    }
    return this.callData('staff', { action: 'whoami' })
      .then((r) => {
        // 三态：boss / artist / customer（服务端 staff.whoami 判定，boss 优先）
        const raw = r && r.role;
        const real = (raw === 'boss' || raw === 'artist') ? raw : 'customer';
        this.globalData.realRole = real;
        this.globalData.artistId = (real === 'artist') ? (Number(r.artistId) || 0) : 0;
        this.globalData.roleVerified = true;
        // 服务端说不是老板，就把本机残留的「老板模式」拉回顾客
        if (real !== 'boss' && this.globalData.role === 'boss') this.setRole('customer');
        // 🔴 核实回来后必须重刷 tabBar：三种角色的 tab 完全不同，而页面 onShow 里的
        //    refresh() 跑在核实**之前**（那时一律按顾客），不刷的话店长的「管理」、
        //    化妆师的「行程/排班」永远不出现（2026-08-31 真机实测抓到）。
        this.refreshTabBar();
        return real;
      })
      .catch(() => { this.globalData.roleVerified = false; throw new Error('身份确认失败'); });
  },

  /**
   * 服务端确认过的真实身份是不是老板——决定「能不能切换视图」。
   * 与 isBoss() 的区别：这个不看当前切在哪个视图。
   * 老板切到顾客视图时 isVerifiedBoss()=true（胶囊还在，能切回来）、isBoss()=false。
   */
  isVerifiedBoss() {
    return this.globalData.roleVerified === true && this.globalData.realRole === 'boss';
  },

  /**
   * 切换**视图**（不授予权限）。
   * 🔴 非老板不许切到 boss 视图：权限虽由云函数把关（改不动数据），
   *    但入口露出来会让顾客困惑，也容易被误当成漏洞。
   */
  setRole(role) {
    if (role === 'boss' && this.globalData.roleVerified && this.globalData.realRole !== 'boss') {
      return this.globalData.role;   // 服务端说了不是老板，切不动
    }
    this.globalData.role = role;
    wx.setStorageSync('role', role);
    return role;
  },

  /**
   * 当前是不是老板视图。
   * 🔴 两个条件都要满足：**服务端确认过是老板** + 当前切在老板视图。
   *    只看本机开关的话，顾客残留的 role='boss' 会让订单页露出「接单/退定金」按钮
   *    和顾客列（云函数会拒绝操作，但按钮不该出现）——2026-08-30 真机实测抓到。
   *    未核实前一律 false：宁可老板冷启动那几秒少看到东西，也不能让顾客多看到。
   */
  isBoss() {
    return this.globalData.roleVerified === true
      && this.globalData.realRole === 'boss'
      && this.globalData.role === 'boss';
  },
  isCustomer() { return this.globalData.role === 'customer'; },

  /**
   * 刷当前页的 tabBar。角色变化（核实完成 / 切换视图）后调一次。
   * 静默失败：不是所有页面都有 tabBar（二级页没有），也可能还没挂载。
   */
  refreshTabBar() {
    try {
      const pages = getCurrentPages();
      const cur = pages && pages[pages.length - 1];
      if (!cur || typeof cur.getTabBar !== 'function') return;
      const bar = cur.getTabBar();
      if (!bar) return;
      bar.refresh();
      if (cur.route) bar.setActive('/' + cur.route);
    } catch (e) { /* 页面还没准备好，下次 onShow 会再刷 */ }
  },

  /**
   * 是不是化妆师视图（第三种角色）。
   * 🔴 与 isBoss() 互斥：店长走老板视图（是化妆师视图的超集，PRD §2.3），
   *    所以服务端 whoami 里 boss 优先，这里不会同时为真。
   * 未核实前一律 false——宁可化妆师冷启动那几秒少看到东西，也不能让顾客先看到。
   */
  isArtist() {
    return this.globalData.roleVerified === true && this.globalData.realRole === 'artist';
  },

  /** 我绑定的 artistId（不是化妆师返回 0）。只用于端上显示，过滤一律在服务端 */
  myArtistId() {
    return this.isArtist() ? (Number(this.globalData.artistId) || 0) : 0;
  },

  // ===== 数据模式（上云方案）=====
  // 'cloud'：订单读写全部走云函数（createBooking/listBookings/updateBooking），
  //          globalData.bookings 退化为「服务端可见集」的本地缓存；
  // 'local'：演示版原逻辑，storage 为唯一持久层。
  isCloudData() { return config.dataMode === 'cloud'; },

  // 调数据类云函数，统一解包 { code, msg, ... }：code!==0 一律 reject
  callData(name, data) {
    return new Promise((resolve, reject) => {
      wx.cloud.callFunction({
        name: name,
        data: data || {},
        success: (res) => {
          const r = res.result || {};
          if (r.code === 0) resolve(r);
          else reject(new Error(r.msg || (name + ' 调用失败')));
        },
        fail: () => reject(new Error('网络异常，请稍后重试'))
      });
    });
  },

  // 云模式下用服务端返回的订单刷新缓存中的同号订单
  patchCache(order) {
    const i = this.globalData.bookings.findIndex(b => b.id === order.id);
    if (i >= 0) this.globalData.bookings[i] = order;
    return order;
  },

  // ===== 支付模式（PRD 3.9）=====
  // 支付模式由 utils/pay.js 统一解析（config.useCloudPay 或 config.payMode='cloud' 任一生效）
  getPayMode() {
    return pay.resolveMode();
  },

  initCloud() {
    if (this.getPayMode() !== 'cloud' && !this.isCloudData()) return;
    if (!wx.cloud) { console.warn('当前基础库不支持云开发'); return; }
    wx.cloud.init({ env: config.cloudEnv || undefined, traceUser: true });
  },

  // ===== 排班（上云方案第 3 步）=====
  /**
   * 载入排班。云模式从 schedules 云函数拉全量并注入 mock 内存缓存；
   * 本地模式沿用 storage 惰性缓存（mock 内部处理）。
   * @returns {Promise}
   */
  /**
   * 载入排班。排班变动很少（只有店长改），一次会话内缓存复用，避免每次进页面都往返。
   * @param {boolean} [force] 强制重新拉（店长保存后调用）
   */
  loadSchedules(force) {
    if (!this.isCloudData()) return Promise.resolve(null);
    if (!force && this._schedulesLoaded) return Promise.resolve(null);
    if (!force && this._schedulesPending) return this._schedulesPending;   // 并发合流，别打两次
    const p = this.callData('schedules', { action: 'list' })
      .then((r) => {
        mock.setScheduleCache(r.schedules || {});
        this._schedulesLoaded = true;
        this._schedulesPending = null;
      })
      .catch((e) => { this._schedulesPending = null; throw e; });
    this._schedulesPending = p;
    return p;
  },

  /**
   * 保存某化妆师一周排班。云模式写云函数（服务端校验店长身份与时段合法性）
   * 并同步内存缓存；本地模式写 storage。
   * @returns {Promise}
   */
  saveSchedule(artistId, week) {
    if (!this.isCloudData()) {
      mock.saveArtistSchedule(artistId, week);
      return Promise.resolve({ saved: true });
    }
    return this.callData('schedules', { action: 'save', artistId: artistId, week: week })
      .then((r) => {
        mock.saveArtistSchedule(artistId, week);
        this._schedulesLoaded = true;   // 本地缓存已同步，无需再拉
        return r;
      });
  },

  // ===== 化妆师（doc/化妆师管理方案.md）=====
  /**
   * 载入化妆师名单。与排班同理：变动很少（只有店长改），一次会话内缓存复用。
   * 🔴 失败时退回 DEFAULT_ARTISTS 再把错误抛出去——顾客端拿到空列表就没人可约了，
   *    云函数抖一下不该让整个小程序不能用。
   * @param {boolean} [force] 强制重新拉（店长保存后调用）
   * @returns {Promise}
   */
  loadArtists(force) {
    if (!this.isCloudData()) { mock.setArtistCache(null); return Promise.resolve(null); }
    if (!force && this._artistsLoaded) return Promise.resolve(null);
    if (!force && this._artistsPending) return this._artistsPending;   // 并发合流，别打两次
    const p = this.callData('artists', { action: 'list' })
      .then((r) => {
        mock.setArtistCache((r && r.artists) || null);
        this._artistsLoaded = true;
        this._artistsPending = null;
      })
      .catch((e) => {
        mock.setArtistCache(null);
        this._artistsPending = null;
        throw e;
      });
    this._artistsPending = p;
    return p;
  },

  /**
   * 店长视角的名单：含已停用。
   * 🔴 不进 mock 缓存 —— 缓存是顾客端各页共用的，混进离职的人就会被顾客看到。
   * @returns {Promise<Array>}
   */
  loadArtistsForBoss() {
    if (!this.isCloudData()) return Promise.resolve(mock.getArtists(true));
    return this.callData('artists', { action: 'list', includeInactive: true })
      .then((r) => (r && r.artists) || []);
  },

  /** 保存化妆师资料（不带 artistId 即新增）。成功后刷新缓存，店长不用重启小程序 */
  saveArtist(artist) {
    return this.callData('artists', { action: 'save', artist: artist })
      .then((r) => this.loadArtists(true).then(() => r));
  },

  /** 停用 / 恢复。服务端会拦未完成订单，拒绝原因原样带在 reject 的 message 里 */
  setArtistActive(artistId, active) {
    return this.callData('artists', { action: 'setActive', artistId: artistId, active: active })
      .then((r) => this.loadArtists(true).then(() => r));
  },

  /** 调整展示顺序。order 必须是全量 artistId 列表（服务端要求） */
  reorderArtists(order) {
    return this.callData('artists', { action: 'reorder', order: order })
      .then((r) => this.loadArtists(true).then(() => r));
  },

  // ===== 服务项目（doc/服务管理方案.md）=====
  /**
   * 载入项目列表。与化妆师同理：变动很少，一次会话内缓存复用。
   * 🔴 失败时退回 DEFAULT_SERVICES 再把错误抛出去——顾客端拿到空项目表就没东西可约了。
   */
  loadServices(force) {
    if (!this.isCloudData()) { mock.setServiceCache(null); return Promise.resolve(null); }
    if (!force && this._servicesLoaded) return Promise.resolve(null);
    if (!force && this._servicesPending) return this._servicesPending;
    const p = this.callData('services', { action: 'list' })
      .then((r) => {
        mock.setServiceCache((r && r.services) || null);
        this._servicesLoaded = true;
        this._servicesPending = null;
      })
      .catch((e) => {
        mock.setServiceCache(null);
        this._servicesPending = null;
        throw e;
      });
    this._servicesPending = p;
    return p;
  },

  /** 店长视角：含已下架。不进 mock 缓存，免得顾客端看到下架项目 */
  loadServicesForBoss() {
    if (!this.isCloudData()) return Promise.resolve(mock.getServices(true));
    return this.callData('services', { action: 'list', includeDisabled: true })
      .then((r) => (r && r.services) || []);
  },

  saveService(service) {
    return this.callData('services', { action: 'save', service: service })
      .then((r) => this.loadServices(true).then(() => r));
  },

  setServiceEnabled(serviceId, enabled) {
    return this.callData('services', { action: 'setEnabled', serviceId: serviceId, enabled: enabled })
      .then((r) => this.loadServices(true).then(() => r));
  },

  // ===== 化妆师视图（doc/化妆师视图方案.md）=====
  /** 标记顾客已到店。状态不变——到店不等于做完 */
  // ===== 收款与时段规则（doc/金额与时段规则方案.md）=====

  /**
   * 顾客在小程序里付尾款。
   * 🔴 金额不由端上决定 —— 服务端按 settlementOf 算「还差多少」。
   *    端上传 1 分钱就能把 ¥170 的尾款结掉，所以这里连金额参数都不传。
   */
  payBalance(id, payMode) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', {
        id: id, action: 'payBalance', payMode: payMode || config.payMode
      }).then((r) => this.patchCache(r.order));
    }
    // 本地演示模式：同样往流水里追加一笔，页面逻辑与云端一致
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    const st = amount.settlementOf(item, config.deposit.amount);
    if (st.due <= 0) return Promise.reject(new Error('这单已经结清了'));
    item.payments = (item.payments || []).concat([{
      amount: st.due, method: 'simulate', type: 'balance',
      by: 'customer', at: new Date().toISOString()
    }]);
    if (item.depositStatus === 'none') item.depositStatus = 'paid';
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(item);
  },

  /**
   * 老板登记到店收的钱。和顾客线上付的进同一个数组 —— 一单一份账。
   * @param {string} method 'cash' | 'transfer' | 'wechat' | 'waived'
   * @param {number} amt 不传就按「还差多少」
   * @param {string} note 实收 ≠ 应收时必填（抹零 / 老客优惠 / 补收）
   */
  settleBalance(id, method, amt, note) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', {
        id: id, action: 'settleBalance', method: method, amount: amt, note: note
      }).then((r) => this.patchCache(r.order));
    }
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    const st = amount.settlementOf(item, config.deposit.amount);
    let v = Number(amt);
    if (!isFinite(v)) v = st.due;
    if (v <= 0) return Promise.reject(new Error('金额要填正数'));
    if (v !== st.due && !String(note || '').trim()) {
      return Promise.reject(new Error('这笔和还差的 ¥' + st.due + ' 不一样，写一句原因'));
    }
    item.payments = (item.payments || []).concat([{
      amount: v, method: method, type: 'balance', by: 'boss',
      note: String(note || '').trim(), at: new Date().toISOString()
    }]);
    if (item.depositStatus === 'none' && method !== 'waived') item.depositStatus = 'paid';
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(item);
  },

  /** 读时段规则。顾客下单要看这段时间加不加价、该付多少，所以是公开的 */
  loadTimeRules() {
    if (this.isCloudData()) {
      return this.callData('settings', { action: 'get' })
        .then((r) => {
          this.globalData.timeRules = r.rules;
          this.globalData.shopBasic = r.basic;
          // 首页模块顺序和收费规则同一个云函数取回来，省一次调用
          if (r.home && r.home.length) this.globalData.homeSections = r.home;
          return r;
        });
    }
    const local = wx.getStorageSync('timeRules') || amount.defaultRules(config.deposit.amount);
    this.globalData.timeRules = local;
    const localHome = wx.getStorageSync('homeSections');
    if (Array.isArray(localHome) && localHome.length) this.globalData.homeSections = localHome;
    return Promise.resolve({
      rules: local,
      basic: { depositAmount: config.deposit.amount, cancelDeadlineHours: config.deposit.cancelDeadlineHours }
    });
  },

  /** 存时段规则（仅老板）。服务端会再校验一遍并返回归一化结果 */
  saveTimeRules(rules) {
    const norm = amount.normalizeRules(rules, config.deposit.amount);
    if (!norm.ok) return Promise.reject(new Error(norm.msg));
    if (this.isCloudData()) {
      return this.callData('settings', { action: 'save', rules: norm.rules })
        .then((r) => { this.globalData.timeRules = r.rules; return r.rules; });
    }
    wx.setStorageSync('timeRules', norm.rules);
    this.globalData.timeRules = norm.rules;
    return Promise.resolve(norm.rules);
  },

  /**
   * 存首页模块顺序（仅老板）。用户 2026-09-02：「可以把首页的化妆师提到项目上面」。
   * 🔴 服务端有白名单，端上传不认识的 key 会被丢掉 —— 首页渲染不出空白块。
   */
  saveHomeSections(sections) {
    if (!Array.isArray(sections) || sections.length === 0) {
      return Promise.reject(new Error('首页模块顺序不能为空'));
    }
    if (this.isCloudData()) {
      return this.callData('settings', { action: 'saveHome', sections: sections })
        .then((r) => { this.globalData.homeSections = r.home; return r.home; });
    }
    wx.setStorageSync('homeSections', sections);
    this.globalData.homeSections = sections;
    return Promise.resolve(sections);
  },

  /** 调项目展示顺序（仅老板）。order = 全量 serviceId 数组 */
  reorderServices(order) {
    if (this.isCloudData()) {
      return this.callData('services', { action: 'reorder', order: order })
        .then(() => this.loadServices(true));
    }
    // 本地演示模式：写进 storage 的顺序表，mock 读它排序
    wx.setStorageSync('serviceOrder', order);
    mock.resetServiceCache && mock.resetServiceCache();
    return Promise.resolve(order);
  },

  /** 存定金上限与取消截止（仅老板） */
  saveShopBasic(basic) {
    if (this.isCloudData()) {
      return this.callData('settings', { action: 'saveBasic', basic: basic })
        .then((r) => { this.globalData.shopBasic = r.basic; return r.basic; });
    }
    wx.setStorageSync('shopBasic', basic);
    this.globalData.shopBasic = basic;
    return Promise.resolve(basic);
  },

  markArrived(id) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', { id: id, action: 'arrived' })
        .then((r) => this.patchCache(r.order));
    }
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    if (item.status !== 'confirmed') return Promise.reject(new Error('仅已确认订单可标记到店'));
    item.arrivedAt = new Date().toISOString();
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(item);
  },

  /** 提交请假申请。🔴 是申请不是直接改排班，店长批了才生效 */
  submitLeave(date, slots, reason) {
    if (!this.isCloudData()) return Promise.reject(new Error('演示模式不支持请假'));
    return this.callData('leave', { action: 'submit', date: date, slots: slots, reason: reason });
  },

  /** 我的请假申请与结果 */
  myLeaves() {
    if (!this.isCloudData()) return Promise.resolve([]);
    return this.callData('leave', { action: 'myList' }).then((r) => (r && r.list) || []);
  },

  /** 待审批的请假（仅店长） */
  pendingLeaves() {
    if (!this.isCloudData()) return Promise.resolve([]);
    return this.callData('leave', { action: 'pendingList' }).then((r) => (r && r.list) || []);
  },

  /**
   * 审批请假（仅店长）。
   * 🔴 批准会把那些格子从她排班里摘掉，顾客立刻约不到——所以批准后要重拉排班缓存
   */
  reviewLeave(id, approve, rejectReason) {
    return this.callData('leave', {
      action: 'review', id: id, approve: approve === true, rejectReason: rejectReason
    }).then((r) => {
      if (approve === true) return this.loadSchedules(true).then(() => r).catch(() => r);
      return r;
    });
  },

  /** 绑定微信 ↔ 化妆师（仅店长） */
  bindArtistWechat(openid, artistId, name) {
    return this.callData('staff', {
      action: 'bindArtist', openid: openid, artistId: artistId, name: name
    });
  },

  /** 解绑（化妆师离职，仅店长） */
  unbindArtistWechat(openid) {
    return this.callData('staff', { action: 'unbindArtist', openid: openid });
  },

  /** 店员名单：店长 + 化妆师绑定关系（仅店长） */
  listStaff() {
    if (!this.isCloudData()) return Promise.resolve({ staff: [], artists: [] });
    return this.callData('staff', { action: 'list' })
      .then((r) => ({ staff: (r && r.staff) || [], artists: (r && r.artists) || [] }));
  },

  // ===== 标签库（老板维护的「擅长项目」候选池）=====
  /**
   * 取标签库。一次会话内缓存复用——标签变动很少（只有店长改），
   * 每进一次编辑页就打一次云函数太浪费，冷启动那 0.5~1s 全砸在等待上。
   * @param {boolean} [force] 店长改完标签后强制重拉
   * @returns {Promise<Array>} [{tagId, name}]
   */
  listTags(force) {
    if (!this.isCloudData()) return Promise.resolve(this._tagsCache || []);
    if (!force && this._tagsCache) return Promise.resolve(this._tagsCache);
    return this.callData('artists', { action: 'listTags' }).then((r) => {
      this._tagsCache = (r && r.tags) || [];
      return this._tagsCache;
    });
  },

  /** 同步拿缓存，拿不到返回空数组——页面用它先渲染，别干等云函数 */
  cachedTags() { return this._tagsCache || []; },

  /** 新增或改名。tagId 为空即新增 */
  saveTag(tagId, name) {
    const payload = { action: 'saveTag', name: name };
    if (tagId) payload.tagId = tagId;
    // 写完让缓存失效，下次读拿到的是新的
    return this.callData('artists', payload).then((r) => { this._tagsCache = null; return r; });
  },

  /**
   * 删标签。force=false 时若有化妆师在用，服务端会拒绝并带回 usedBy，
   * 🔴 这个数字要透到页面上去问老板，所以不能只把 msg 抛出去。
   */
  deleteTag(tagId, force) {
    return new Promise((resolve, reject) => {
      wx.cloud.callFunction({
        name: 'artists',
        data: { action: 'deleteTag', tagId: tagId, force: force === true },
        success: (res) => {
          const r = res.result || {};
          if (r.code === 0) { this._tagsCache = null; resolve(r); return; }
          const err = new Error(r.msg || '删除失败');
          err.usedBy = r.usedBy;      // 有几位化妆师在用，页面据此弹二次确认
          reject(err);
        },
        fail: () => reject(new Error('网络异常，请稍后重试'))
      });
    });
  },

  // ===== 订单管理（PRD 3.6 / 4.4）=====
  /**
   * 载入订单。storage 只在首次读一次，之后直接用 globalData——
   * 本进程是 bookings 的唯一写入方，globalData 始终是最新值。
   * 原实现每次 orders/profile 页 onShow 都同步读一次 storage
   * （官方《代码注入优化》§3.2：storage 不应用于运行时的数据传递）。
   * @param {boolean} [force] 强制重新读 storage
   */
  loadBookings(force) {
    if (this.isCloudData()) {
      // 同一时刻的重复请求合流：orders 页 onShow 常与操作后的 loadBookings 撞在一起。
      // 🔴 但合流不足以保证正确：**先发的请求可能后到**，它携带「操作之前」的数据，
      // 落地时会把刚取消/刚接单的新状态覆盖回旧的（2026-08-28 用户报「取消不生效」的根因）。
      // 因此除了合流，还要用请求序号丢弃过期响应——只有最后一次发起的请求可以写入。
      if (force) this._bookingsPending = null;
      if (!force && this._bookingsPending) return this._bookingsPending;
      const seq = (this._bookingsSeq = (this._bookingsSeq || 0) + 1);
      // 服务端按角色裁剪可见集 + 过期清理；本地缓存整体替换
      const req = this.callData('listBookings').then((r) => {
        if (seq !== this._bookingsSeq) return this.globalData.bookings;   // 过期响应，丢弃
        this.globalData.bookings = r.bookings || [];
        this._bookingsLoaded = true;
        // 角色以服务端（users 集合）为准回写——本地开关只是 UI 演示（review F7：
        // 双轨不校准时，服务端认的店长在本地「顾客模式」下会把全店订单渲染进顾客视图）
        if (r.role === 'boss' || r.role === 'customer') {
          // 这条也是服务端判定，同样可以拿来确认身份（比 whoami 晚，但多一层保险）
          this.globalData.realRole = r.role;
          this.globalData.roleVerified = true;
          if (r.role !== 'boss' && this.globalData.role === 'boss') {
            this.globalData.role = 'customer';
            wx.setStorageSync('role', 'customer');
          }
        }
        // 只有仍是自己这次请求时才清，避免作废掉更晚发起的那次
        if (this._bookingsPending === req) this._bookingsPending = null;
        return this.globalData.bookings;
      }).catch((e) => { if (this._bookingsPending === req) this._bookingsPending = null; throw e; });
      this._bookingsPending = req;
      return req;
    }
    if (force || !this._bookingsLoaded) {
      this.globalData.bookings = wx.getStorageSync('bookings') || [];
      this._bookingsLoaded = true;
    }
    this.expireUnpaidOrders();
    return Promise.resolve(this.globalData.bookings);
  },

  /**
   * 待支付订单超时自动取消并释放档期（PRD 5.2）
   * 提交订单即锁定时段，超过 config.booking.unpaidExpireMinutes 分钟未支付定金则自动取消。
   * 未支付过定金，因此不涉及退款。
   */
  expireUnpaidOrders(now) {
    if (this.isCloudData()) return false;   // 云模式过期清理在 listBookings 服务端做
    const MS_PER_MINUTE = 60 * 1000;
    const minutes = config.booking.unpaidExpireMinutes || DEFAULT_UNPAID_EXPIRE_MINUTES;
    const limit = minutes * MS_PER_MINUTE;
    const cur = (now || new Date()).getTime();
    let changed = false;
    (this.globalData.bookings || []).forEach(b => {
      if (b.status !== 'unpaid' || b.depositStatus === 'paid') return;
      const created = new Date(b.createdAt).getTime();
      if (!created || (cur - created) < limit) return;
      b.status = 'cancelled';
      b.cancelBy = 'system';
      b.cancelReason = '超过 ' + minutes + ' 分钟未支付定金，已自动取消并释放档期';
      changed = true;
    });
    if (changed) wx.setStorageSync('bookings', this.globalData.bookings);
    return changed;
  },

  /**
   * 创建预约订单（PRD 3.6 / 5.2 / 5.4）
   * @param {Object} booking {
   *   services: [{id,name,price,duration,slotCount,image}]  多选项目，PRD 3.6.1 步骤 1
   *   totalAmount, totalDuration, totalSlotCount               由所选项目汇总
   *   artistId, artistName, artistTitle, date, dateLabel, startTime, endTime, remark }
   * @returns {Promise<Object>} saved order
   */
  saveBooking(booking) {
    if (this.isCloudData()) {
      // 订单号/金额/占格由服务端产出（doc/上云方案.md 四项安全整改），端上只传选择
      return this.callData('createBooking', {
        serviceIds: (booking.services || []).map(x => x.id),
        artistId: booking.artistId,
        artistName: booking.artistName,
        artistTitle: booking.artistTitle,
        date: booking.date,
        dateLabel: booking.dateLabel,
        startTime: booking.startTime,
        remark: booking.remark,
        // 🔴 这两个字段原来**漏传了**：customerName 是 08-30 加的「订单认人」，
        //    但云端分支一直没往上传，所以云模式下老板看到的全是「顾客 xxxxxx」
        //    （openid 尾号）—— 那个功能在真实链路上从来没生效过。
        //    当时只测了 createBooking 云函数本身（直接调它、参数是手写的），
        //    没测「端上 → 云函数」这一段。测函数 ≠ 测链路。
        customerName: booking.customerName,
        customerPhone: booking.customerPhone
      }).then((r) => {
        this.globalData.bookings.unshift(r.order);
        return r.order;
      });
    }
    booking.id = 'BK' + Date.now() + String(Math.floor(Math.random() * 900) + 100);
    booking.createdAt = new Date().toISOString();

    const mode = this.getPayMode();
    booking.payMode = mode;

    // 定金制（PRD 5.4）：固定 ¥50，且**抵扣**服务尾款 —— 到店应付 = 订单金额 − 定金。
    // 原实现 serviceFee = 项目原价，等于顾客先付 50 定金、到店再付全款，多付了 50。
    booking.amount = Number(booking.totalAmount) || 0;             // 订单金额 = 所选项目之和
    // 🔴 必须先算出 amount 再算预收金额 —— calcDeposit(undefined) 会得到 0
    // 预收金额口径与云函数一致：金额 ≤ 定金上限则全额预收（utils/util.js calcDeposit）
    booking.deposit = util.calcDeposit(booking.amount);
    booking.depositStatus = 'unpaid';      // unpaid未支付 | paid已支付 | refunding退款中 | refunded已退还 | unrefunded未退还
    booking.balanceDue = Math.max(0, booking.amount - booking.deposit); // 尾款（到店付）
    booking.refundRecord = null;
    booking.cancelBy = null;
    booking.cancelReason = null;

    // 状态机：unpaid待支付 | pending待确认 | confirmed已确认 | completed已完成 | cancelled已取消
    // PRD 3.5 步骤6：提交后生成「待支付」订单并弹起定金支付（模拟/真实支付均为线上收定金）
    booking.status = 'unpaid';

    this.globalData.bookings.unshift(booking);
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(booking);
  },

  updateBookingStatus(id, status) {
    const item = this.globalData.bookings.find(b => b.id === id);
    if (item) {
      item.status = status;
      wx.setStorageSync('bookings', this.globalData.bookings);
    }
  },

  // ===== 顾客操作 =====

  /**
   * 放弃支付：删掉支付窗口期的占位单，档期立即释放
   * （用户拍板：必须交钱才能占用档期）。本地模式直接从缓存与 storage 移除。
   */
  abandonBooking(id) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', { id: id, action: 'abandon' })
        .then((r) => {
          this.globalData.bookings = this.globalData.bookings.filter(b => b.id !== id);
          return r;
        });
    }
    this.globalData.bookings = this.globalData.bookings.filter(b => b.id !== id);
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve({ abandoned: true });
  },

  // 支付定金（PRD 3.6：待支付订单红色「去支付」按钮，付定金 ¥50）
  payDeposit(id) {
    this.expireUnpaidOrders();
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    if (item.depositStatus === 'paid') return Promise.reject(new Error('定金已支付'));
    if (item.status === 'cancelled') return Promise.reject(new Error('订单已取消，请重新预约'));

    // 两种模式统一走 utils/pay.js：
    //   cloud    → 云函数统一下单 → wx.requestPayment 拉起收银台 → 用户真正付成才 resolve
    //   simulate → 直接 resolve
    // 关键：只有 payForOrder resolve 之后才落「已支付」。
    // 原实现在 cloud 分支拿到下单参数就置 paid，从未调用 wx.requestPayment，等于实收 ¥0。
    return pay.payForOrder({
      id: item.id,
      deposit: item.deposit,
      payAmount: item.deposit,
      serviceName: util.orderServicesText(item)
    }).then((res) => {
      if (this.isCloudData()) {
        // 收到钱后服务端落「已支付」；记录收款方式供退款走真退/模拟退
        return this.callData('updateBooking', { id: item.id, action: 'pay', payMode: this.getPayMode() })
          .then((r) => { this.patchCache(r.order); return res; });
      }
      item.depositStatus = 'paid';
      // 支付即确认，与云模式（云函数 AUTO_CONFIRM）保持同口径
      item.status = config.booking.autoConfirm ? 'confirmed' : 'pending';
      wx.setStorageSync('bookings', this.globalData.bookings);
      return res;
    });
  },

  /**
   * 取消预约（PRD 4.2 / 5.4 退款规则）
   * 已付定金 且 ≥2h：全额自动退；<2h：定金不退；未付定金：不涉及退款
   */
  cancelOrder(id, opts = {}) {
    if (this.isCloudData()) {
      // 退款资格用服务端时间判，先退款成功再落取消（updateBooking 内保证顺序）
      return this.callData('updateBooking', { id: id, action: 'cancel', reason: opts.reason })
        .then((r) => this.patchCache(r.order));
    }
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    if (item.status === 'cancelled') return Promise.reject(new Error('订单已取消'));
    if (item.status === 'completed') return Promise.reject(new Error('已完成订单不可取消'));

    const refund = require('./utils/refund.js');
    const result = refund.calcRefund(item, opts.now);
    const by = opts.by || 'customer';
    const reason = opts.reason || (by === 'boss' ? '老板取消' : '顾客取消');

    const markCancelled = () => {
      item.status = 'cancelled';
      item.cancelBy = by;
      item.cancelReason = reason;
    };

    if (result.refundable) {
      // 规则内取消：先退款，退款成功后才落「已取消」。
      // 退款失败时订单保持原状态，档期不释放——避免「钱没退、时段已放出去」。
      return this.doRefund(item, 'auto').then(() => {
        markCancelled();
        wx.setStorageSync('bookings', this.globalData.bookings);
        return result;
      });
    }

    markCancelled();
    if (item.depositStatus === 'paid') {
      // 临期取消：定金不退
      item.depositStatus = 'unrefunded';
      item.refundRecord = { amount: 0, time: new Date().toISOString(), by: 'none', note: '临期取消，定金不退' };
    }
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(result);
  },

  // 确认完成（PRD 4.1：到店服务 → 顾客确认完成，尾款到店付清）
  completeOrder(id) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', { id: id, action: 'complete' })
        .then((r) => this.patchCache(r.order));
    }
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    if (item.status !== 'confirmed') return Promise.reject(new Error('仅已确认订单可完成'));
    item.status = 'completed';
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(item);
  },

  // ===== 老板操作 =====

  // 确认接单（PRD 4.4：待确认 → 已确认）
  acceptOrder(id) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', { id: id, action: 'accept' })
        .then((r) => this.patchCache(r.order));
    }
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    if (item.status !== 'pending') return Promise.reject(new Error('仅待确认订单可接单'));
    item.status = 'confirmed';
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(item);
  },

  // 老板取消订单（PRD 5.5：老板亦有取消权限，按规则退定金）
  /**
   * 拒单：老板不接这一单。定金**全额退**，不走 2 小时规则——
   * 那条规则约束的是顾客临期反悔，拒单是店家的原因（2026-08-30 用户拍板）。
   */
  rejectOrder(id, reason) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', { id: id, action: 'reject', reason: reason })
        .then((r) => this.patchCache(r.order));
    }
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    if (item.status !== 'pending') return Promise.reject(new Error('仅待确认订单可拒单'));
    item.status = 'cancelled';
    item.cancelBy = 'boss';
    item.cancelReason = reason || '店家无法接单';
    if (item.depositStatus === 'paid') {
      item.depositStatus = 'refunded';
      item.refundRecord = { amount: item.deposit, time: new Date().toISOString(), by: 'boss', mock: true };
    }
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(item);
  },

  /**
   * 改约：只改时间不换人。
   * 服务端会校验：新时段原化妆师有没有排班、有没有被别人约走、日期在不在 14 天窗口内，
   * 以及**临期规则**——距原预约开始不足 2 小时时只有老板能改（用户拍板 C）。
   * @param {string} id 订单号
   * @param {{date:string, startTime:string, dateLabel?:string}} p 新时间
   */
  rescheduleOrder(id, p) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', {
        id: id, action: 'reschedule',
        date: p.date, startTime: p.startTime, dateLabel: p.dateLabel
      }).then((r) => this.patchCache(r.order));
    }
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    if (['pending', 'confirmed'].indexOf(item.status) < 0) {
      return Promise.reject(new Error('仅待确认或已确认的订单可改约'));
    }
    item.rescheduledFrom = (item.date || '') + ' ' + (item.startTime || '');
    item.date = p.date;
    item.dateLabel = p.dateLabel || p.date;
    item.startTime = p.startTime;
    item.endTime = mock.calcEndTime(p.startTime, item.totalSlotCount || 1);
    item.rescheduledAt = new Date().toISOString();
    if (!this.isBoss() && item.status === 'confirmed') item.status = 'pending';
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(item);
  },

  /**
   * 改派：把这一单换给别的化妆师（只换人不动时间，改时间走改约）。
   * 服务端会校验新化妆师那个时段有没有排班、有没有被别人约走。
   * @param {string} id 订单号
   * @param {{artistId:number, artistName:string, artistTitle:string}} artist 新化妆师
   */
  reassignOrder(id, artist) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', {
        id: id, action: 'reassign',
        artistId: artist.artistId, artistName: artist.artistName, artistTitle: artist.artistTitle
      }).then((r) => this.patchCache(r.order));
    }
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    if (['pending', 'confirmed'].indexOf(item.status) < 0) {
      return Promise.reject(new Error('仅待确认或已确认的订单可改派'));
    }
    item.reassignedFrom = item.artistId;
    item.artistId = artist.artistId;
    item.artistName = artist.artistName;
    item.artistTitle = artist.artistTitle;
    item.reassignedAt = new Date().toISOString();
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(item);
  },

  /**
   * 标记未到店：顾客没来。定金**不退归店里**（定金存在的意义），
   * 但老板可以事后走 refundDeposit 手动退（用户拍板 D：留这个口子）。
   */
  markNoShow(id) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', { id: id, action: 'noShow' })
        .then((r) => this.patchCache(r.order));
    }
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    if (item.status !== 'confirmed') return Promise.reject(new Error('仅已确认订单可标记未到店'));
    item.status = 'no_show';
    item.noShowAt = new Date().toISOString();
    wx.setStorageSync('bookings', this.globalData.bookings);
    return Promise.resolve(item);
  },

  bossCancelOrder(id, reason) {
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    return this.cancelOrder(id, { by: 'boss', reason: reason || '老板取消' });
  },

  /**
   * 老板手动退定金（PRD 5.4：已取消且定金未退，不受 2 小时规则限制）
   * 幂等：已退还禁止重复退款（服务端拦截）
   */
  refundDeposit(id) {
    if (this.isCloudData()) {
      return this.callData('updateBooking', { id: id, action: 'refund' })
        .then((r) => this.patchCache(r.order));
    }
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return Promise.reject(new Error('订单不存在'));
    if (item.depositStatus === 'refunded') return Promise.reject(new Error('定金已退还，请勿重复操作'));
    if (item.depositStatus === 'refunding') return Promise.reject(new Error('退款处理中，请勿重复操作'));
    // 必须同时满足「已取消」且「定金已收但未退」；未支付过的订单不存在可退金额
    if (item.status !== 'cancelled' || item.depositStatus !== 'unrefunded') {
      return Promise.reject(new Error('仅已取消且定金未退的订单可手动退定金'));
    }
    return this.doRefund(item, 'boss');
  },

  // 执行退款（by: auto 自动 | boss 老板手动）
  doRefund(item, by) {
    const amount = item.deposit || config.deposit.amount;
    if (this.getPayMode() !== 'cloud') {
      // 模拟退款：到账（PRD 3.9）
      item.depositStatus = 'refunded';
      item.refundRecord = { amount, time: new Date().toISOString(), by };
      wx.setStorageSync('bookings', this.globalData.bookings);
      return Promise.resolve({ mock: true });
    }
    return new Promise((resolve, reject) => {
      wx.cloud.callFunction({
        name: 'refund',
        data: { outTradeNo: item.id, totalFee: Math.round(amount * 100), refundFee: Math.round(amount * 100) },
        success: (res) => {
          const result = res.result || {};
          // code 0 = 微信返回 SUCCESS，已到账
          // code 1 = 微信返回 PROCESSING，已受理未到账 → 落「退款中」，不能显示「已退还」
          // code -1 = 失败 / ABNORMAL → reject，订单保持原状（见 cancelOrder）
          if (result.code === 0 || result.code === 1) {
            item.depositStatus = result.code === 0 ? 'refunded' : 'refunding';
            item.refundRecord = {
              amount,
              time: new Date().toISOString(),
              by,
              outRefundNo: result.outRefundNo,
              status: result.status || ''
            };
            wx.setStorageSync('bookings', this.globalData.bookings);
            resolve({ mock: false, pending: result.code === 1 });
          } else {
            reject(new Error(result.msg || '退款失败'));
          }
        },
        fail: () => reject(new Error('网络异常，退款失败'))
      });
    });
  },

  // ===== 订单查询 =====
  // 演示版：所有数据保存在本机（PRD 6），顾客与老板看到同一份本地订单
  getOrdersByRole() {
    this.expireUnpaidOrders();
    return this.globalData.bookings || [];
  }
});
