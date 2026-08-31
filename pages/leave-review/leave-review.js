// pages/leave-review/leave-review.js - 请假审批（店长专属，入口在门店管理）
//
// 🔴 通过意味着把那些格子从她当周排班里摘掉，顾客立刻约不到——所以要二次确认，
//    并且文案要把这句说明白（云函数侧是「先改排班再标已通过」，见 cloudfunctions/leave）。
const app = getApp();
const util = require('../../utils/util.js');
const config = require('../../config.js');

Page({
  data: {
    list: [],
    editable: true,
    loading: false
  },

  onShow() {
    this.setData({ editable: config.dataMode === 'cloud' });
    return this.refresh();
  },

  refresh() {
    return app.pendingLeaves()
      .then((list) => this.setData({ list: (list || []).map(this.decorate) }))
      .catch((err) => {
        this.setData({ list: [] });
        util.showToast((err && err.message) || '加载失败');
      });
  },

  decorate(x) {
    const artist = (require('../../data/mock.js').getArtists(true) || [])
      .find(a => Number(a.id) === Number(x.artistId));
    return Object.assign({}, x, {
      artistName: artist ? artist.name : ('化妆师 ' + x.artistId),
      slotsText: (x.slots || []).join('、'),
      slotCount: (x.slots || []).length
    });
  },

  onApprove(e) {
    const id = e.currentTarget.dataset.id;
    const rec = (this.data.list || []).find(x => x.id === id);
    if (!rec) return Promise.resolve();
    return new Promise((resolve) => {
      wx.showModal({
        // 🔴 标题 4 字上限（commit 6d4c758）
        title: '批准',
        content: '批准后这 ' + rec.slotCount + ' 个时段会从 ' + rec.artistName
          + ' 的排班里去掉，顾客就约不到了。确定吗？',
        confirmText: '批准',
        confirmColor: '#A2664A',
        success: (res) => resolve(!!res.confirm),
        fail: () => resolve(false)
      });
    }).then((ok) => {
      if (!ok) return;
      return app.reviewLeave(id, true)
        .then((r) => {
          const n = (r && r.removedSlots) || 0;
          util.showToast(n ? ('已批准，去掉 ' + n + ' 个时段') : '已批准', 'success');
          return this.refresh();
        })
        .catch((err) => util.showToast((err && err.message) || '操作失败'));
    });
  },

  onReject(e) {
    const id = e.currentTarget.dataset.id;
    return new Promise((resolve) => {
      wx.showModal({
        title: '驳回',
        content: '驳回这条请假申请？可以填一句原因让她知道为什么。',
        editable: true,
        placeholderText: '原因（选填，如「那天人手不够」）',
        confirmText: '驳回',
        success: (res) => resolve(res.confirm ? (res.content || '') : null),
        fail: () => resolve(null)
      });
    }).then((reason) => {
      if (reason === null) return;
      return app.reviewLeave(id, false, reason)
        .then(() => { util.showToast('已驳回', 'success'); return this.refresh(); })
        .catch((err) => util.showToast((err && err.message) || '操作失败'));
    });
  }
});
