// pages/service-admin/service-admin.js - 服务管理（仅店长，doc/服务管理方案.md）
//
// 列表 ⇄ 编辑合一页，与化妆师管理同形态（老板已经熟悉这个交互）。
//
// 🔴 时长与分类可改（2026-08-30 用户拍板放开）。
//    最初以为改时长会重算已排档期所以砍掉了，核实后是误判：
//    撞单检测用的是订单里存的 totalSlotCount 快照（createBooking:181），
//    改时长动不到已有订单，只影响新单——这正是老板要的效果。
const app = getApp();
const mock = require('../../data/mock.js');
const util = require('../../utils/util.js');
const config = require('../../config.js');

// 与 cloudfunctions/services 的 LIMITS 同口径，测试有守护断言
const LIMITS = { nameMax: 20, descMax: 100, priceMax: 99999, listMax: 10, listItemMax: 30 };
const DURATIONS = [30, 60, 90, 120];        // 必须是 30 的整数倍——它决定占几格

const EMPTY_FORM = {
  serviceId: null, name: '', price: 0, originalPrice: 0,
  duration: 60, categoryId: 1, desc: '',
  content: [], notice: [], photoFileId: ''
};

Page({
  data: {
    mode: 'list',
    list: [],
    form: Object.assign({}, EMPTY_FORM),
    durations: DURATIONS,
    durationIndex: 1,
    categories: [],
    categoryIndex: 0,
    durationEditable: true,   // 时长/分类一律可编辑（2026-08-30 放开）
    photoPreview: '',
    limits: LIMITS,
    saving: false,
    editable: true,
    needSeed: false,
    newContent: '',
    newNotice: '',
    // 首页排版：化妆师放在项目前面吗（用户 2026-09-02）
    homeArtistsFirst: false,
    savingHome: false
  },

  onShow() {
    // 分类是固定的 6 类（0=全部不算真分类）
    const cats = mock.categories.filter(c => c.id !== 0);
    this.setData({ editable: config.dataMode === 'cloud', categories: cats });
    // 首页排版开关的当前值
    app.loadTimeRules()
      .then(() => {
        const secs = app.globalData.homeSections || [];
        this.setData({ homeArtistsFirst: secs.indexOf('artists') === 0 });
      })
      .catch(() => {});
    return this.refreshList();
  },

  /** 🔴 先用本地缓存渲染，云端回来再覆盖（测试31 §4.7：setData 全在 then 里 = 干等云函数） */
  refreshList() {
    const cached = mock.getServices(true);
    if (cached.length && !this.data.list.length) this.setData({ list: this.sortForBoss(cached) });
    return app.loadServicesForBoss()
      .then((list) => {
        const rows = (list && list.length) ? list : mock.getServices(true);
        this.setData({
          list: this.sortForBoss(rows),
          needSeed: config.dataMode === 'cloud' && (!list || list.length === 0)
        });
      })
      .catch(() => { this.setData({ list: this.sortForBoss(mock.getServices(true)) }); });
  },

  /**
   * 下架的置灰排末尾，在架的按 sort；顺手补出可渲染的照片地址。
   * 🔴 云函数 toPublic() 只返 photoFileId、不返 photo，直接渲染 item.photo 是空的
   *    （2026-08-30 真机截图抓到：列表照片全是灰块）。
   *    化妆师管理列表的头像踩过一模一样的坑，这里是第二次 —— 云函数返回的记录
   *    一律要在页面侧补一层回退，别指望它跟端上的归一化结果同形状。
   */
  /**
   * 调项目展示顺序（用户 2026-09-02：「涵涵可以编辑项目的展示顺序」）。
   *
   * 🔴 传**全量** id 数组，不是「把这两个换一下」：云函数按数组顺序写 sort=1..n，
   *    只传一部分会让没列出来的项目留着旧 sort 和新写的撞号，
   *    最终顺序取决于并列时谁在前 —— 那是没定义的行为
   *    （cloudfunctions/services reorder 里也拦了这一条）。
   *
   * ⚠️ 传的是**列表当前的视觉顺序**（sortForBoss 把已下架的排在后面）。
   *    所以下架项目的 sort 也会被一起重写到后面 —— 这是想要的：
   *    重新上架时它排在末尾，而不是突然插回中间。
   */
  onMove(e) {
    const id = Number(e.currentTarget.dataset.id);
    const dir = e.currentTarget.dataset.dir;
    const ids = this.data.list.map(x => Number(x.serviceId || x.id));
    const i = ids.indexOf(id);
    const j = dir === 'up' ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= ids.length) return Promise.resolve();   // 已在两端，不发请求
    ids[i] = ids[j];
    ids[j] = id;
    return app.reorderServices(ids)
      .then(() => this.refreshList())
      .catch((err) => util.showToast('调整顺序失败：' + ((err && err.message) || '请重试')));
  },

  /** 首页排版：化妆师和项目谁在上面 */
  onHomeOrderChange(e) {
    if (this.data.savingHome) return Promise.resolve();
    const artistsFirst = !!e.detail.value;
    const sections = artistsFirst ? ['artists', 'services'] : ['services', 'artists'];
    this.setData({ homeArtistsFirst: artistsFirst, savingHome: true });
    return app.saveHomeSections(sections)
      .then(() => util.showToast(artistsFirst ? '化妆师已放到前面' : '项目已放到前面', 'success'))
      .catch((err) => {
        // 存失败要把开关拨回去 —— 停在新位置会让她以为已经改了
        this.setData({ homeArtistsFirst: !artistsFirst });
        util.showToast((err && err.message) || '保存失败');
      })
      .then(() => this.setData({ savingHome: false }));
  },

  sortForBoss(rows) {
    return rows.slice()
      .map((s) => {
        const id = Number(s.serviceId || s.id);
        return Object.assign({}, s, {
          serviceId: id,
          photo: s.photoFileId || s.photo || ('/images/svc-' + (s.categoryId || 0) + '.jpg')
        });
      })
      .sort((a, b) =>
        ((a.enabled === false ? 1 : 0) - (b.enabled === false ? 1 : 0)) || ((a.sort || 0) - (b.sort || 0)));
  },

  // ===== 列表态 =====
  onAddTap() {
    this.setData({
      mode: 'edit',
      form: Object.assign({}, EMPTY_FORM, { content: [], notice: [] }),
      durationIndex: DURATIONS.indexOf(EMPTY_FORM.duration),
      categoryIndex: 0,
      durationEditable: true,
      photoPreview: '',
      newContent: '', newNotice: ''
    });
  },

  onEditTap(e) {
    const id = Number(e.currentTarget.dataset.id);
    const s = this.data.list.find(x => Number(x.serviceId || x.id) === id);
    if (!s) return;
    const form = Object.assign({}, EMPTY_FORM, s, {
      serviceId: id,
      content: (s.content || []).slice(),
      notice: (s.notice || []).slice()
    });
    const ci = this.data.categories.findIndex(c => c.id === Number(form.categoryId));
    this.setData({
      mode: 'edit',
      form: form,
      durationIndex: Math.max(0, DURATIONS.indexOf(Number(form.duration))),
      categoryIndex: Math.max(0, ci),
      durationEditable: true,       // 改已有项目时也能改（2026-08-30 放开）
      photoPreview: form.photoFileId || ('/images/svc-' + form.categoryId + '.jpg'),
      newContent: '', newNotice: ''
    });
  },

  onBackToList() { this.setData({ mode: 'list' }); },

  /** 上下架。下架**不拦**未完成订单：只影响能不能新约，已有订单存的是快照，照常履约 */
  onToggleEnabled(e) {
    const id = Number(e.currentTarget.dataset.id);
    const s = this.data.list.find(x => Number(x.serviceId || x.id) === id);
    if (!s) return Promise.resolve();
    const next = s.enabled === false;
    return new Promise((resolve) => {
      wx.showModal({
        // 🔴 标题 4 字上限（commit 6d4c758）
        title: next ? '上架' : '下架',
        content: next
          ? '上架后顾客可以预约这个项目。'
          : '下架后顾客看不到、也约不了；已经约了的单不受影响，照常做。之后可以再上架。',
        success: (res) => resolve(!!res.confirm),
        fail: () => resolve(false)
      });
    }).then((ok) => {
      if (!ok) return;
      return app.setServiceEnabled(id, next)
        .then(() => { util.showToast(next ? '已上架' : '已下架', 'success'); return this.refreshList(); })
        .catch((err) => util.showToast((err && err.message) || '操作失败'));
    });
  },

  /** 首次使用：把代码里的 18 项导入云端（含当前上下架状态）。重试幂等 */
  onSeedTap() {
    return app.loadServicesForBoss().catch(() => []).then((existed) => {
      const had = (existed || []).map(x => String(x.name || '').trim());
      const todo = mock.DEFAULT_SERVICES.filter(s => had.indexOf(String(s.name || '').trim()) < 0);
      let done = 0;
      // 串行：serviceId 由服务端取 max+1，并发会撞号
      return todo.reduce((chain, s) => chain.then(() => app.saveService({
        name: s.name, price: s.price, originalPrice: s.originalPrice,
        duration: s.duration, categoryId: s.categoryId,
        desc: s.desc || '', content: (s.content || []).slice(), notice: (s.notice || []).slice(),
        tags: (s.tags || []).slice(), hot: !!s.hot, rating: s.rating, sales: s.sales,
        photoFileId: ''
      }).then(() => { done++; })), Promise.resolve())
        .then(() => { util.showToast('已导入 ' + done + ' 项', 'success'); return this.refreshList().then(() => done); })
        .catch(() => { util.showToast('导入中断，已导入 ' + done + ' 项，可重试'); return done; });
    });
  },

  // ===== 编辑态 =====
  onFieldInput(e) {
    this.setData({ ['form.' + e.currentTarget.dataset.key]: e.detail.value });
  },

  onNumberInput(e) {
    const v = Number(e.detail.value);
    this.setData({ ['form.' + e.currentTarget.dataset.key]: isNaN(v) ? 0 : v });
  },

  onDurationChange(e) {
    const i = Number(e.detail.value);
    this.setData({ durationIndex: i, 'form.duration': DURATIONS[i] });
  },

  onCategoryChange(e) {
    const i = Number(e.detail.value);
    this.setData({ categoryIndex: i, 'form.categoryId': this.data.categories[i].id });
  },

  onListInput(e) { this.setData({ [e.currentTarget.dataset.key]: e.detail.value }); },

  /** 服务内容 / 温馨提示 增删 */
  onListAdd(e) {
    const field = e.currentTarget.dataset.field;        // content | notice
    const src = field === 'content' ? this.data.newContent : this.data.newNotice;
    const v = String(src || '').trim();
    if (!v) return;
    if (v.length > LIMITS.listItemMax) { util.showToast('单条不超过 ' + LIMITS.listItemMax + ' 字'); return; }
    const list = (this.data.form[field] || []).slice();
    if (list.length >= LIMITS.listMax) { util.showToast('最多 ' + LIMITS.listMax + ' 条'); return; }
    list.push(v);
    this.setData({ ['form.' + field]: list, [field === 'content' ? 'newContent' : 'newNotice']: '' });
  },

  onListRemove(e) {
    const field = e.currentTarget.dataset.field;
    const i = Number(e.currentTarget.dataset.index);
    const list = (this.data.form[field] || []).slice();
    list.splice(i, 1);
    this.setData({ ['form.' + field]: list });
  },

  /** 换项目照片。与化妆师换头像同一套路；失败不动其它已填字段 */
  onPhotoTap() {
    if (!this.data.editable) { util.showToast('演示模式不支持编辑'); return Promise.resolve(false); }
    return new Promise((resolve) => {
      wx.chooseMedia({
        count: 1, mediaType: ['image'], sizeType: ['compressed'], sourceType: ['album', 'camera'],
        success: (res) => resolve((res.tempFiles || [])[0]),
        fail: () => resolve(null)
      });
    }).then((file) => {
      if (!file) return false;
      const id = this.data.form.serviceId || 'new';
      const cloudPath = 'services/' + id + '-' + Date.now() + '.jpg';
      wx.showLoading({ title: '上传中' });
      return wx.cloud.uploadFile({ cloudPath: cloudPath, filePath: file.tempFilePath })
        .then((r) => {
          const old = this.data.form.photoFileId;
          this.setData({ 'form.photoFileId': r.fileID, photoPreview: r.fileID });
          if (old && old.indexOf('cloud://') === 0 && old !== r.fileID) {
            const del = wx.cloud.deleteFile({ fileList: [old] });
            if (del && del.catch) del.catch(() => {});
          }
          return true;
        })
        .catch(() => { util.showToast('照片上传失败，请重试'); return false; })
        .then((ok) => { wx.hideLoading(); return ok; });
    });
  },

  /** 端上先拦一道，省一趟网络；服务端仍会全量校验 */
  validate(f) {
    const name = String(f.name || '').trim();
    if (!name) return '请填写项目名';
    if (name.length > LIMITS.nameMax) return '项目名不能超过 ' + LIMITS.nameMax + ' 字';
    const price = Number(f.price);
    if (!Number.isInteger(price) || price < 0 || price > LIMITS.priceMax) return '价格需为 0~' + LIMITS.priceMax + ' 的整数';
    const orig = Number(f.originalPrice);
    if (!Number.isInteger(orig) || orig < 0) return '划线价需为整数';
    if (orig < price) return '划线价不能低于售价';
    if (String(f.desc || '').length > LIMITS.descMax) return '简介不能超过 ' + LIMITS.descMax + ' 字';
    return null;
  },

  /** @returns {Promise<boolean>} */
  onSave() {
    if (this.data.saving) return Promise.resolve(false);
    const f = this.data.form;
    const err = this.validate(f);
    if (err) { util.showToast(err); return Promise.resolve(false); }

    this.setData({ saving: true });
    const payload = {
      name: String(f.name).trim(),
      price: Number(f.price),
      originalPrice: Number(f.originalPrice),
      desc: String(f.desc || '').trim(),
      content: (f.content || []).slice(),
      notice: (f.notice || []).slice(),
      photoFileId: f.photoFileId || ''
    };
    if (f.serviceId !== null && f.serviceId !== undefined) payload.serviceId = Number(f.serviceId);
    // 时长与分类一律带上：服务端按传上来的值更新，并重算 slotCount
    payload.duration = Number(f.duration);
    payload.categoryId = Number(f.categoryId);

    return app.saveService(payload)
      .then(() => {
        util.showToast('已保存', 'success');
        this.setData({ mode: 'list' });
        return this.refreshList().then(() => true);
      })
      .catch((e) => { util.showToast('保存失败：' + ((e && e.message) || '请重试')); return false; })
      .then((ok) => { this.setData({ saving: false }); return ok; });
  }
});
