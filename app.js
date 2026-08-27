// app.js - 小程序入口（严格按 PRD v1.1 定金制）
// 双角色：customer 顾客 | boss 老板(涵涵)
const mock = require('./data/mock.js');
const config = require('./config.js');
const pay = require('./utils/pay.js');

// 待支付订单锁定档期的兜底时长（config 未配置时使用）
const DEFAULT_UNPAID_EXPIRE_MINUTES = 15;

App({
  globalData: {
    userInfo: null,
    bookings: [],
    role: 'customer',       // customer | boss
    apiBaseUrl: 'https://your-api-domain.com/api'
  },

  onLaunch() {
    // 启动同步链只保留两次必要的 storage 读取（订单、角色）——storage 是本演示版
    // 唯一持久层，这两份数据首屏就要用，无法省。排班表改为惰性初始化
    // （mock.loadScheduleCache），不再占用启动链路。
    // 依据：微信官方《启动性能优化 - 代码注入优化》§3「启动过程中减少同步 API 的调用」。
    this.loadBookings();
    this.loadRole();
    this.initCloud();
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
    });
  },

  // ===== 角色管理（PRD 3.7 身份切换）=====
  loadRole() {
    const role = wx.getStorageSync('role') || 'customer';
    this.globalData.role = role;
  },

  setRole(role) {
    this.globalData.role = role;
    wx.setStorageSync('role', role);
    return role;
  },

  isBoss() { return this.globalData.role === 'boss'; },
  isCustomer() { return this.globalData.role === 'customer'; },

  // ===== 支付模式（PRD 3.9）=====
  // 支付模式由 utils/pay.js 统一解析（config.useCloudPay 或 config.payMode='cloud' 任一生效）
  getPayMode() {
    return pay.resolveMode();
  },

  initCloud() {
    if (this.getPayMode() !== 'cloud') return;
    if (!wx.cloud) { console.warn('当前基础库不支持云开发'); return; }
    wx.cloud.init({ env: config.cloudEnv || undefined, traceUser: true });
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
    if (force || !this._bookingsLoaded) {
      this.globalData.bookings = wx.getStorageSync('bookings') || [];
      this._bookingsLoaded = true;
    }
    this.expireUnpaidOrders();
  },

  /**
   * 待支付订单超时自动取消并释放档期（PRD 5.2）
   * 提交订单即锁定时段，超过 config.booking.unpaidExpireMinutes 分钟未支付定金则自动取消。
   * 未支付过定金，因此不涉及退款。
   */
  expireUnpaidOrders(now) {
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
   * @returns {Object} saved order
   */
  saveBooking(booking) {
    booking.id = 'BK' + Date.now() + String(Math.floor(Math.random() * 900) + 100);
    booking.createdAt = new Date().toISOString();

    const mode = this.getPayMode();
    booking.payMode = mode;

    // 定金制（PRD 5.4）：固定 ¥50，且**抵扣**服务尾款 —— 到店应付 = 订单金额 − 定金。
    // 原实现 serviceFee = 项目原价，等于顾客先付 50 定金、到店再付全款，多付了 50。
    booking.deposit = config.deposit.amount;
    booking.depositStatus = 'unpaid';      // unpaid未支付 | paid已支付 | refunding退款中 | refunded已退还 | unrefunded未退还
    booking.amount = Number(booking.totalAmount) || 0;             // 订单金额 = 所选项目之和
    booking.balanceDue = Math.max(0, booking.amount - booking.deposit); // 尾款（到店付）
    booking.refundRecord = null;
    booking.cancelBy = null;
    booking.cancelReason = null;

    // 状态机：unpaid待支付 | pending待确认 | confirmed已确认 | completed已完成 | cancelled已取消
    // PRD 3.5 步骤6：提交后生成「待支付」订单并弹起定金支付（模拟/真实支付均为线上收定金）
    booking.status = 'unpaid';

    this.globalData.bookings.unshift(booking);
    wx.setStorageSync('bookings', this.globalData.bookings);
    return booking;
  },

  updateBookingStatus(id, status) {
    const item = this.globalData.bookings.find(b => b.id === id);
    if (item) {
      item.status = status;
      wx.setStorageSync('bookings', this.globalData.bookings);
    }
  },

  // ===== 顾客操作 =====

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
      serviceName: require('./utils/util.js').orderServicesText(item)
    }).then((res) => {
      item.depositStatus = 'paid';
      item.status = 'pending';
      wx.setStorageSync('bookings', this.globalData.bookings);
      return res;
    });
  },

  /**
   * 取消预约（PRD 4.2 / 5.4 退款规则）
   * 已付定金 且 ≥2h：全额自动退；<2h：定金不退；未付定金：不涉及退款
   */
  cancelOrder(id, opts = {}) {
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
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return;
    if (item.status !== 'confirmed') return;
    item.status = 'completed';
    wx.setStorageSync('bookings', this.globalData.bookings);
  },

  // ===== 老板操作 =====

  // 确认接单（PRD 4.4：待确认 → 已确认）
  acceptOrder(id) {
    const item = this.globalData.bookings.find(b => b.id === id);
    if (!item) return;
    if (item.status !== 'pending') return;
    item.status = 'confirmed';
    wx.setStorageSync('bookings', this.globalData.bookings);
  },

  // 老板取消订单（PRD 5.5：老板亦有取消权限，按规则退定金）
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
