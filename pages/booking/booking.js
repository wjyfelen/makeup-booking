// pages/booking/booking.js - 预约下单页（PRD 3.5 六步流程）
// 1 选服务(单选) → 2 选化妆师 → 3 选日期 → 4 选时段 → 5 填备注 → 6 提交支付
// 押金制（PRD 5.3）：固定押金 ¥50，服务尾款到店付
const mock = require('../../data/mock.js');
const config = require('../../config.js');
const util = require('../../utils/util.js');
const app = getApp();

const STEPS = [
  { key: 1, label: '服务' },
  { key: 2, label: '化妆师' },
  { key: 3, label: '日期' },
  { key: 4, label: '时段' },
  { key: 5, label: '备注' },
  { key: 6, label: '提交' }
];

Page({
  data: {
    steps: STEPS,
    step: 1,
    // 步骤1：选服务（单选）
    categories: mock.categories,
    filteredServices: [],
    activeCat: 0,
    selectedServiceId: 0,
    selectedService: null,   // { id,name,price,duration,slotCount,image }
    // 步骤2：选化妆师
    artists: mock.artists,
    selectedArtistId: 0,
    selectedArtist: null,
    // 步骤3：选日期
    dates: [],
    selectedDateIdx: 0,
    selectedDate: '',
    selectedDateLabel: '',
    // 步骤4：选时段
    timeSlots: { am: [], pm: [], eve: [] },
    restDay: false,          // 所选化妆师当天休息
    selectedTime: '',
    endTime: '',
    // 步骤5：备注
    remark: '',
    // 押金制
    deposit: config.deposit.amount,
    payMode: 'simulate'
  },

  onLoad(opts) {
    const dates = util.getFutureDates(config.booking.futureDays);
    const first = dates[0] || {};
    this.setData({
      dates: dates,
      // 默认选中第一天（今天）时必须同步 selectedDate / selectedDateLabel，
      // 否则用户不点日期就下一步，确认页只显示时间、没有日期。
      selectedDateIdx: 0,
      selectedDate: first.date || '',
      selectedDateLabel: first.date ? (first.month + '月' + first.day + '日 ' + first.weekDay) : '',
      payMode: app.getPayMode()
    });
    this.buildServiceList();

    // 从服务详情页带入预选服务
    if (opts.serviceId) {
      const svc = mock.services.find(s => s.id === parseInt(opts.serviceId));
      if (svc) {
        this.setData({
          selectedServiceId: svc.id,
          selectedService: {
            id: svc.id, name: svc.name, price: svc.price, originalPrice: svc.originalPrice,
            duration: svc.duration, slotCount: svc.slotCount, image: svc.image
          }
        });
      }
    }
    // 从化妆师列表页带入预选化妆师
    if (opts.artistId) {
      const aid = parseInt(opts.artistId);
      this.setData({
        selectedArtistId: aid,
        selectedArtist: mock.artists.find(a => a.id === aid) || null
      });
    }

    // 初始步骤：按已预选情况定位
    let step = 1;
    if (this.data.selectedServiceId) step = 2;
    if (this.data.selectedServiceId && this.data.selectedArtistId) step = 3;
    this.setData({ step });
  },

  // ===== 步骤1：选服务（单选）=====
  buildServiceList() {
    const cat = this.data.activeCat;
    const list = cat === 0 ? mock.services : mock.services.filter(s => s.categoryId === cat);
    this.setData({ filteredServices: list });
  },

  switchCategory(e) {
    const cat = parseInt(e.currentTarget.dataset.id);
    if (cat === this.data.activeCat) return;
    this.setData({ activeCat: cat });
    this.buildServiceList();
  },

  selectService(e) {
    const id = typeof e === 'number' ? e : parseInt(e.currentTarget.dataset.id);
    const svc = mock.services.find(s => s.id === id);
    if (!svc) return;
    this.setData({
      selectedServiceId: id,
      selectedService: {
        id: svc.id, name: svc.name, price: svc.price, originalPrice: svc.originalPrice,
        duration: svc.duration, slotCount: svc.slotCount, image: svc.image
      },
      selectedTime: '',
      endTime: ''
    });
  },

  // ===== 步骤2：选化妆师 =====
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
      selectedDate: d.date,
      selectedDateLabel: d.month + '月' + d.day + '日 ' + d.weekDay,
      selectedTime: '',
      endTime: ''
    });
  },

  // ===== 步骤4：选时段 =====
  // 仅显示所选化妆师排班内的时段；已约置灰划线；休息日提示
  loadTimeSlots() {
    const artistId = this.data.selectedArtistId;
    const date = this.data.dates[this.data.selectedDateIdx];
    if (!artistId || !date) return;

    // 先清理超时未支付订单，避免过期单继续占着档期
    app.expireUnpaidOrders();
    const schedule = mock.getArtistSchedule(artistId);
    const d = new Date(date.date.replace(/-/g, '/'));
    const daySchedule = (schedule[d.getDay()] || []).slice();

    // 已被占用的时段（有效订单：未取消）
    const allBookings = app.globalData.bookings || [];
    const bookedSlots = [];
    allBookings.forEach(b => {
      if (b.artistId === artistId && b.date === date.date && b.status !== 'cancelled') {
        const startIdx = mock.SLOT_ALL.indexOf(b.startTime);
        const n = (b.service && b.service.slotCount) || 1;
        if (startIdx >= 0) {
          for (let i = 0; i < n; i++) {
            if (startIdx + i < mock.SLOT_ALL.length) bookedSlots.push(mock.SLOT_ALL[startIdx + i]);
          }
        }
      }
    });

    const slotCount = this.data.selectedService ? this.data.selectedService.slotCount : 1;
    const available = mock.getAvailableSlots(daySchedule, bookedSlots, slotCount);

    // 今天已经过去的时段不可再约：
    // 原实现只按排班和已占用过滤，18:00 时仍能约今天 09:00；
    // 而这种订单 hoursToStart 为负，取消时一律走「临期不退」，顾客的押金再也拿不回来。
    const passedSlots = date.isToday ? mock.getPassedSlots(daySchedule, new Date()) : [];

    const slots = daySchedule.map(t => ({
      time: t,
      available: available.indexOf(t) >= 0 && passedSlots.indexOf(t) < 0,
      booked: bookedSlots.indexOf(t) >= 0,
      passed: passedSlots.indexOf(t) >= 0
    }));

    const am = slots.filter(s => mock.slotToMinutes(s.time) < 12 * 60);
    const pm = slots.filter(s => mock.slotToMinutes(s.time) >= 12 * 60 && mock.slotToMinutes(s.time) < 18 * 60);
    const eve = slots.filter(s => mock.slotToMinutes(s.time) >= 18 * 60);

    this.setData({
      timeSlots: { am, pm, eve },
      restDay: daySchedule.length === 0,
      selectedTime: '',
      endTime: ''
    });
  },

  selectTime(e) {
    const { time, available } = e.currentTarget.dataset;
    if (!available) return;
    const slotCount = this.data.selectedService ? this.data.selectedService.slotCount : 1;
    this.setData({
      selectedTime: time,
      endTime: mock.calcEndTime(time, slotCount)
    });
  },

  // ===== 步骤5：备注 =====
  onRemarkInput(e) { this.setData({ remark: e.detail.value }); },

  // ===== 步骤控制 =====
  goStep(n) {
    this.setData({ step: n });
    if (n === 4) this.loadTimeSlots();
  },

  nextStep() {
    const { step, selectedServiceId, selectedArtistId, selectedTime } = this.data;
    if (step === 1) {
      if (!selectedServiceId) { util.showToast('请先选择服务'); return; }
      this.goStep(2);
    } else if (step === 2) {
      if (!selectedArtistId) { util.showToast('请选择化妆师'); return; }
      this.goStep(3);
    } else if (step === 3) {
      this.goStep(4);
    } else if (step === 4) {
      if (!selectedTime) { util.showToast('请选择预约时段'); return; }
      this.goStep(5);
    } else if (step === 5) {
      this.goStep(6);
    }
  },

  prevStep() {
    if (this.data.step > 1) this.goStep(this.data.step - 1);
  },

  // ===== 步骤6：提交支付 =====
  // 生成「待支付」订单并弹起押金支付 ¥50（PRD 3.5 步骤6 / 3.6 待支付）
  submitOrder() {
    const { selectedService, selectedArtistId, selectedTime, endTime, remark } = this.data;
    if (!selectedService) { util.showToast('预约信息不完整，请返回重选'); return; }
    const artist = mock.artists.find(a => a.id === selectedArtistId);
    if (!artist) { util.showToast('请选择化妆师'); return; }
    const date = this.data.dates[this.data.selectedDateIdx];

    const booking = {
      service: {
        id: selectedService.id,
        name: selectedService.name,
        price: selectedService.price,
        duration: selectedService.duration,
        slotCount: selectedService.slotCount,
        image: selectedService.image
      },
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
    setTimeout(() => {
      const saved = app.saveBooking(booking);
      util.hideLoading();

      // 弹起押金支付（PRD 3.5 步骤6：生成待支付订单 + 押金 ¥50，尾款到店付）
      wx.showModal({
        title: '支付押金',
        content: '押金 ¥' + saved.deposit + '（尾款到店付）\n' + saved.service.name + ' · ' + saved.artistName + '\n' + saved.dateLabel + ' ' + saved.startTime + '~' + saved.endTime,
        confirmText: '立即支付',
        cancelText: '稍后支付',
        confirmColor: '#D4768E',
        success: (res) => {
          if (res.confirm) {
            this.doPay(saved);
          } else {
            util.showToast('订单已生成，可稍后在订单中支付押金');
            setTimeout(() => { wx.redirectTo({ url: '/pages/orders/orders' }); }, 1200);
          }
        }
      });
    }, 600);
  },

  doPay(order) {
    util.showLoading('拉起支付中...');
    app.payDeposit(order.id)
      .then(() => {
        util.hideLoading();
        util.showToast('押金支付成功', 'success');
        setTimeout(() => { wx.redirectTo({ url: '/pages/orders/orders' }); }, 1200);
      })
      .catch((err) => {
        util.hideLoading();
        util.showToast(err.message || '支付未完成');
      });
  }
});
