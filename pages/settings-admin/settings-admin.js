// pages/settings-admin/settings-admin.js — 收费设置（仅店长）
// 方案：doc/金额与时段规则方案.md
//
// 涵涵在这里设「几点到几点，定金收多少、要不要加价」。
// 用户 2026-09-01 的例子：9 点到 18 点定金 50，18 点之后定金 0。
//
// 🔴 界面上不让她填「区间」，只让她加**时间点**，段由系统切出来。
//    让她填区间就会出现空洞（0:00~9:00 忘了配）和重叠（9-18 和 17-20 同时存在），
//    而排班是全天 48 格开放的，空洞时段真的能下单。
const app = getApp();
const config = require('../../config.js');
const util = require('../../utils/util.js');
const amount = require('../../utils/amount.js');

Page({
  data: {
    ready: false,
    segments: [],          // [{ from, to, deposit, surcharge }] 展示用，已切好段
    breakpoints: [],        // ['09:00', '18:00']
    depositAmount: 50,
    cancelDeadlineHours: 2,
    saving: false,
    // 新增时间点的选择器
    pickerVisible: false,
    pickerValue: [9, 0],
    hourRange: [],
    minuteRange: ['00', '30']
  },

  onLoad() {
    const hours = [];
    for (let h = 0; h < 24; h++) hours.push((h < 10 ? '0' : '') + h);
    this.setData({ hourRange: hours });
  },

  onShow() {
    if (!app.isVerifiedBoss()) {
      util.showToast('仅店长可进入');
      setTimeout(() => wx.navigateBack(), 800);
      return;
    }
    this.refresh();
  },

  refresh() {
    return app.loadTimeRules()
      .then((r) => {
        const basic = r.basic || {};
        this.setData({
          ready: true,
          breakpoints: (r.rules && r.rules.breakpoints) || [],
          depositAmount: Number(basic.depositAmount) || config.deposit.amount,
          cancelDeadlineHours: Number(basic.cancelDeadlineHours) || config.deposit.cancelDeadlineHours
        });
        this.rebuild((r.rules && r.rules.segments) || []);
      })
      .catch((err) => {
        util.showToast((err && err.message) || '读取失败');
        this.setData({ ready: true });
        this.rebuild([]);
      });
  },

  /**
   * 按当前分割点把段重新切一遍，并把已有的定金/加价值对上去。
   * 🔴 段数恒等于 分割点数 + 1 —— 这是这个页面的核心不变量，
   *    加/删时间点都从这里过，不在别处手动维护段数组（那样必然对不上）。
   */
  rebuild(oldSegs) {
    const bps = this.data.breakpoints || [];
    const segs = [];
    for (let i = 0; i <= bps.length; i++) {
      const prev = (oldSegs && oldSegs[i]) || {};
      segs.push({
        index: i,
        from: i === 0 ? '00:00' : bps[i - 1],
        to: i === bps.length ? '24:00' : bps[i],
        // 新切出来的段沿用定金上限、不加价 —— 等于现状，不会因为加了个时间点就悄悄改了收费
        deposit: prev.deposit === undefined ? this.data.depositAmount : Number(prev.deposit),
        surcharge: prev.surcharge === undefined ? 0 : Number(prev.surcharge)
      });
    }
    this.setData({ segments: segs });
  },

  // ===== 时间点增删 =====

  onAddTap() {
    this.setData({ pickerVisible: true, pickerValue: [9, 0] });
  },

  onPickerChange(e) {
    this.setData({ pickerValue: e.detail.value });
  },

  onPickerCancel() {
    this.setData({ pickerVisible: false });
  },

  onPickerConfirm() {
    const v = this.data.pickerValue;
    const hhmm = this.data.hourRange[v[0]] + ':' + this.data.minuteRange[v[1]];
    const bps = (this.data.breakpoints || []).slice();

    if (bps.indexOf(hhmm) >= 0) {
      util.showToast(hhmm + ' 已经有了');
      return;
    }
    if (hhmm === '00:00') {
      util.showToast('00:00 是起点，不用加');
      return;
    }
    bps.push(hhmm);
    bps.sort((a, b) => amount.toMinutes(a) - amount.toMinutes(b));

    const oldSegs = this.data.segments;
    this.setData({ breakpoints: bps, pickerVisible: false });
    // 插入点之后的段整体后移一位，把原来的值带过去
    const at = bps.indexOf(hhmm);
    const shifted = oldSegs.slice(0, at + 1).concat(oldSegs.slice(at));
    this.rebuild(shifted);
  },

  onRemoveTap(e) {
    const at = Number(e.currentTarget.dataset.at);   // 要删的是第 at 个时间点
    const bps = (this.data.breakpoints || []).slice();
    if (at < 0 || at >= bps.length) return;
    const label = bps[at];
    wx.showModal({
      title: '删掉 ' + label,
      content: label + ' 前后两段会合成一段，用前一段的收费。',
      confirmText: '删掉',
      success: (res) => {
        if (!res.confirm) return;
        bps.splice(at, 1);
        // 合并：丢掉后一段，保留前一段的值
        const segs = this.data.segments.slice();
        segs.splice(at + 1, 1);
        this.setData({ breakpoints: bps });
        this.rebuild(segs);
      }
    });
  },

  // ===== 每段的定金 / 加价 =====

  onSegInput(e) {
    const i = Number(e.currentTarget.dataset.i);
    const field = e.currentTarget.dataset.field;   // 'deposit' | 'surcharge'
    let v = Number(String(e.detail.value).replace(/[^\d]/g, ''));
    if (!isFinite(v) || v < 0) v = 0;
    const segs = this.data.segments.slice();
    if (!segs[i]) return;
    segs[i][field] = v;
    this.setData({ segments: segs });
  },

  onBasicInput(e) {
    const field = e.currentTarget.dataset.field;
    const raw = String(e.detail.value).replace(/[^\d.]/g, '');
    this.setData({ [field]: raw });
  },

  // ===== 保存 =====

  onSaveTap() {
    if (this.data.saving) return;

    const dep = Number(this.data.depositAmount);
    const hrs = Number(this.data.cancelDeadlineHours);
    if (!isFinite(dep) || dep <= 0) { util.showToast('定金上限要填正数'); return; }
    if (!isFinite(hrs) || hrs < 0) { util.showToast('取消截止小时要填 0 或正数'); return; }

    const rules = {
      breakpoints: this.data.breakpoints,
      segments: this.data.segments.map(s => ({
        deposit: Number(s.deposit) || 0,
        surcharge: Number(s.surcharge) || 0
      }))
    };

    // 有免定金的段就先提醒一次 —— 定金本来是防跑单的，去掉这道门槛
    // 是生意判断，但不能让她在不知情的情况下去掉
    const freeSegs = this.data.segments.filter(s => Number(s.deposit) === 0);
    const go = () => this.doSave(rules, { depositAmount: dep, cancelDeadlineHours: hrs });

    if (freeSegs.length > 0) {
      const list = freeSegs.map(s => s.from + '~' + s.to).join('、');
      wx.showModal({
        title: '这几段不收定金',
        content: list + ' 不用交钱就能约上。这些时段的单顾客可以随便约、随便不来，'
          + '档期占着也没法扣钱。确定这样吗？',
        confirmText: '确定',
        success: (res) => { if (res.confirm) go(); }
      });
      return;
    }
    go();
  },

  doSave(rules, basic) {
    this.setData({ saving: true });
    return app.saveTimeRules(rules)
      .then(() => app.saveShopBasic(basic))
      .then(() => {
        util.showToast('已保存', 'success');
        // 🔴 拿服务端归一化后的结果刷新：她填的和实际生效的可能不一样
        //    （比如时间点会被排序），显示旧值等于骗她
        return this.refresh();
      })
      .catch((err) => util.showToast((err && err.message) || '保存失败'))
      .then(() => this.setData({ saving: false }));
  }
});
