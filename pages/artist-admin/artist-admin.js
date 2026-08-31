// pages/artist-admin/artist-admin.js - 化妆师管理（仅店长，doc/化妆师管理方案.md）
//
// 两态合一页：mode='list' 列表 / mode='edit' 编辑或新增。
// 用户 2026-08-29 拍板合成一页——步骤少，店长改完一个能直接接着改下一个。
const app = getApp();
const mock = require('../../data/mock.js');
const util = require('../../utils/util.js');
const config = require('../../config.js');

// 头衔只有两档（2026-08-28 用户拍板）
const TITLES = ['店长', '高级化妆师'];
// 店主本人的头衔。用 TITLES[0] 而不是再写一遍字面量：改枚举时不会漏掉这里
const OWNER_TITLE = TITLES[0];

// 字段上限。与 cloudfunctions/artists/index.js 的 LIMITS 同口径，
// 测试48 有守护断言盯着两处别走散。
// 端上这份只为「少跑一趟网络」——真正的把关在服务端，端上校验能被绕过。
const LIMITS = {
  nameMax: 20, introMax: 40, descMax: 256,
  specialtyMax: 10, specialtyLenMax: 8
};

/**
 * 编辑页头像要显示什么。
 * 🔴 新增化妆师时**没有**头像，不能回退到 /images/artist-1.jpg ——
 *    那是涵涵的照片，新人一进来就顶着她的脸（2026-08-30 体验版实拍）。
 *    返回空串让页面显示占位圆圈。
 */
function avatarPreviewOf(form) {
  if (form && form.avatarFileId) return form.avatarFileId;
  if (form && form.artistId) return '/images/artist-' + form.artistId + '.jpg';
  return '';
}

const EMPTY_FORM = {
  artistId: null, name: '', title: '高级化妆师', intro: '', desc: '',
  specialties: [], rating: 5, experience: 1, orderCount: 0,
  certified: false, isBoss: false, avatarFileId: '', avatarColor: '#DCCBB6'
};

Page({
  data: {
    mode: 'list',
    list: [],
    form: Object.assign({}, EMPTY_FORM),
    titles: TITLES,
    titleIndex: 1,
    limits: LIMITS,
    avatarPreview: '',
    saving: false,
    editable: true,      // 本地演示模式不可编辑（数据只在本机，改了别人也看不见）
    bindings: [],        // 化妆师 ↔ 微信的绑定关系（老板要看出谁还没绑）
    needSeed: false,     // 云集合为空，提示把现有化妆师导入云端
    cloudDown: false,    // 云端不可用（云函数没部署/连不上），此时改动存不进去
    cloudDownMsg: '',
    newTag: '',          // 「擅长项目」输入框
    tagPool: []          // 标签库候选池（老板在标签管理里维护）
  },

  onShow() {
    this.setData({ editable: config.dataMode === 'cloud' });
    this.loadTags();
    return this.refreshList();
  },

  /** 拉标签库候选池。拉不到不影响编辑——老板还能自由打字 */
  loadTags() {
    // 同理：先铺缓存里的标签，云端回来再刷
    const cachedTags = app.cachedTags();
    if (cachedTags.length && !this.data.tagPool.length) this.setData({ tagPool: cachedTags });
    return app.listTags()
      .then((tags) => { this.setData({ tagPool: tags || [] }); })
      .catch(() => { this.setData({ tagPool: [] }); });
  },

  /**
   * 点候选池里的标签：没选就选上，选了就取消。
   * 🔴 她身上原有、但不在库里的标签不受影响——不能因为库里没有就把人家的标签洗掉。
   */
  onPoolTap(e) {
    const name = e.currentTarget.dataset.name;
    if (!name) return;
    const list = (this.data.form.specialties || []).slice();
    const i = list.indexOf(name);
    if (i >= 0) { list.splice(i, 1); }
    else {
      if (list.length >= LIMITS.specialtyMax) { util.showToast('最多 ' + LIMITS.specialtyMax + ' 个'); return; }
      list.push(name);
    }
    this.setData({ 'form.specialties': list });
  },

  /**
   * 拉店长视角的名单（含已停用）。云端拿不到就退回本地名单，页面不能空着。
   * 🔴 云函数返回的记录只有 avatarFileId、没有 avatarImage，
   *    不补一层回退的话，没传过头像的那几位在列表里 src 是空串（图裂）。
   */
  refreshList() {
    // 🔴 先用启动时预取好的本地名单渲染，云端回来再覆盖。
    //    把 setData 全放在 then 里 = 点进来干等云函数，列表半天不出来
    //    （2026-08-30 用户报障；仓库 08-28 就定过这条规矩，见测试31 §4.7）
    const cached = mock.getArtists(true);
    if (cached.length && !this.data.list.length) this.setData({ list: cached });
    // 绑定关系另外拉一次：老板得看出「谁还没绑微信」——没绑的那位打开小程序
    // 看不到自己的行程，她也不知道为什么
    app.listStaff()
      .then((r) => this.setData({ bindings: (r && r.artists) || [] }))
      .then(() => this.setData({ list: this.withBinding(this.data.list) }))
      .catch(() => {});
    return app.loadArtistsForBoss()
      .then((list) => {
        const raw = (list && list.length) ? list : mock.getArtists(true);
        const rows = raw.map((a) => {
          const id = Number(a.artistId || a.id);
          return Object.assign({}, a, {
            artistId: id,
            avatarImage: a.avatarFileId || a.avatarImage || ('/images/artist-' + id + '.jpg')
          });
        });
        // 停用的人置灰排到末尾，在职的按 sort
        const sorted = rows.slice().sort((a, b) =>
          ((a.active === false ? 1 : 0) - (b.active === false ? 1 : 0)) || ((a.sort || 0) - (b.sort || 0)));
        this.setData({
          list: this.withBinding(sorted),
          needSeed: config.dataMode === 'cloud' && (!list || list.length === 0),
          cloudDown: false,
          cloudDownMsg: ''
        });
      })
      .catch((err) => {
        // 🔴 云端拿不到时不能装作一切正常：退回本地名单能看，但保存必然失败，
        //    得把话说明白，否则店长改半天点保存才发现（2026-08-29 真机实测踩到：
        //    云函数没部署，页面显示 4 个人、editable=true，看不出任何异常）。
        const msg = (err && err.message) || '';
        this.setData({
          list: this.withBinding(mock.getArtists(true)),
          needSeed: false,
          cloudDown: true,
          cloudDownMsg: /FUNCTION_NOT_FOUND|-501000|未找到|not found/i.test(msg)
            ? '云函数 artists 还没部署，现在看到的是本地默认名单，改动无法保存。'
            : '云端连不上，现在看到的是本地默认名单，改动无法保存。'
        });
      });
  },

  // ===== 列表态 =====
  onAddTap() {
    this.setData({
      mode: 'edit',
      form: Object.assign({}, EMPTY_FORM, { specialties: [] }),
      titleIndex: TITLES.indexOf(EMPTY_FORM.title),
      avatarPreview: '',
      newTag: ''
    });
  },

  onEditTap(e) {
    const id = Number(e.currentTarget.dataset.id);
    const a = this.data.list.find(x => Number(x.artistId || x.id) === id);
    if (!a) return;
    const form = Object.assign({}, EMPTY_FORM, a, {
      artistId: id,
      specialties: (a.specialties || []).slice()
    });
    this.setData({
      mode: 'edit',
      form: form,
      titleIndex: Math.max(0, TITLES.indexOf(form.title)),
      avatarPreview: avatarPreviewOf(form),
      newTag: ''
    });
  },

  onBackToList() { this.setData({ mode: 'list', newTag: '' }); },

  /**
   * 给每行补「绑没绑微信」。没绑的那位看不到自己的行程，老板需要一眼看出。
   *
   * 🔴 店长那行单独标一档（isOwner）：涵涵自己在化妆师名单里，但她绑了也没用——
   *    whoami 是 boss 优先，绑完仍然是老板视角；服务端 bindArtist 也会直接拒
   *    （cloudfunctions/staff/index.js 的 isBoss(target) 那条）。
   *    她看到自己那行标着红色「未绑微信」，会以为有事要办。
   *
   * ⚠️ 为什么只换标签、不藏按钮：判据是 `title`，而 title 是**展示头衔**不是权限身份
   *    （真身份在 users 集合）。万一涵涵给小敏挂了「店长」头衔，按 title 藏掉入口
   *    就把小敏的绑定也弄没了——她从此看不到自己的行程，而且没人知道为什么。
   *    所以这里只降低提示的权重，真要绑仍然点得到，最终由服务端按 openid 判。
   */
  withBinding(rows) {
    const map = {};
    (this.data.bindings || []).forEach(b => { map[Number(b.artistId)] = b; });
    return (rows || []).map((a) => {
      const id = Number(a.artistId || a.id);
      const b = map[id];
      return Object.assign({}, a, {
        bound: !!b,
        boundOpenid: b ? String(b.openid || '') : '',
        isOwner: a.title === OWNER_TITLE
      });
    });
  },

  /**
   * 绑定 / 解绑微信。
   * 🔴 openid 只能手输——微信不提供「按昵称找 openid」的能力。
   *    流程：化妆师先用自己微信打开一次小程序，在「我的」里看到 openid，
   *    发给老板，老板粘贴进来。这一步跑不掉，要她们配合。
   */
  onBindTap(e) {
    const id = Number(e.currentTarget.dataset.id);
    const row = (this.data.list || []).find(x => Number(x.artistId || x.id) === id);
    if (!row) return Promise.resolve();

    if (row.bound) {
      return new Promise((resolve) => {
        wx.showModal({
          title: '解绑',
          content: '解绑后 ' + row.name + ' 就看不到自己的行程和排班了。确定吗？',
          confirmText: '解绑',
          success: (res) => resolve(!!res.confirm),
          fail: () => resolve(false)
        });
      }).then((ok) => {
        if (!ok) return;
        return app.unbindArtistWechat(row.boundOpenid)
          .then(() => { util.showToast('已解绑', 'success'); return this.refreshList(); })
          .catch((err) => util.showToast((err && err.message) || '解绑失败'));
      });
    }

    // 店长点进来先解释清楚：她大概是被那个标签勾过来的，不是真要绑
    const content = row.isOwner
      ? row.name + ' 是店长，本来就能看到全店的行程和所有订单，不需要绑。\n只有把这个微信当成一位普通化妆师用时才需要——真要绑就把 openid 粘进来。'
      : '把 ' + row.name + ' 的微信 openid 粘进来。让她先用自己微信打开一次小程序，在「我的」里能看到。';
    return new Promise((resolve) => {
      wx.showModal({
        title: row.isOwner ? '店长不需要绑' : '绑定',
        content: content,
        editable: true,
        placeholderText: 'o 开头的一串字符',
        confirmText: '绑定',
        success: (res) => resolve(res.confirm ? String(res.content || '').trim() : null),
        fail: () => resolve(null)
      });
    }).then((openid) => {
      if (!openid) return;
      return app.bindArtistWechat(openid, id, row.name)
        .then(() => { util.showToast('已绑定 ' + row.name, 'success'); return this.refreshList(); })
        .catch((err) => util.showToast((err && err.message) || '绑定失败'));
    });
  },


  /**
   * 停用 / 恢复。服务端会拦「还有未完成订单」，
   * 拒绝原因原样弹给店长（她要照着去改约或取消）。
   */
  onToggleActive(e) {
    const id = Number(e.currentTarget.dataset.id);
    const a = this.data.list.find(x => Number(x.artistId || x.id) === id);
    if (!a) return Promise.resolve();
    const next = a.active === false;      // 当前停用 → 点了就是恢复
    return new Promise((resolve) => {
      wx.showModal({
        // 🔴 标题按钮文案 4 字上限的坑见 commit 6d4c758；正文不限
        title: next ? '恢复在职' : '停用',
        content: next
          ? '恢复后顾客可以重新预约她。'
          : '停用后顾客看不到她、也约不了；历史订单不受影响，之后可以再恢复。',
        success: (res) => resolve(!!res.confirm),
        fail: () => resolve(false)
      });
    }).then((confirmed) => {
      if (!confirmed) return;
      return app.setArtistActive(id, next)
        .then(() => { util.showToast(next ? '已恢复' : '已停用', 'success'); return this.refreshList(); })
        .catch((err) => { util.showToast((err && err.message) || '操作失败，请重试'); });
    });
  },

  /**
   * 上移 / 下移。
   * 🔴 传全量 id 列表 —— 服务端要求 order 覆盖全部化妆师，
   *    只传两个人的话没列出的人会留着旧 sort 撞号，最终顺序没定义。
   */
  onMove(e) {
    const id = Number(e.currentTarget.dataset.id);
    const dir = e.currentTarget.dataset.dir;
    const ids = this.data.list.map(x => Number(x.artistId || x.id));
    const i = ids.indexOf(id);
    const j = dir === 'up' ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= ids.length) return Promise.resolve();   // 已在两端，不发请求
    ids[i] = ids[j];
    ids[j] = id;
    return app.reorderArtists(ids)
      .then(() => this.refreshList())
      .catch((err) => util.showToast('调整顺序失败：' + ((err && err.message) || '请重试')));
  },

  /**
   * 首次使用：把代码里的默认化妆师一次性写进云集合。
   * 不做成云函数自动播种——list 是顾客也在调的公开接口，
   * 带上写操作等于顾客随便浏览一下就触发写库（方案 §11）。
   * 重试要幂等：已存在的同名记录跳过。
   * @returns {Promise<number>} 成功导入的条数
   */
  onSeedTap() {
    return app.loadArtistsForBoss()
      .catch(() => [])
      .then((existed) => {
        const had = (existed || []).map(a => String(a.name || '').trim());
        const todo = mock.DEFAULT_ARTISTS.filter(a => had.indexOf(String(a.name || '').trim()) < 0);
        let done = 0;
        // 串行写：artistId 由服务端取 max+1 分配，并发会撞号
        return todo.reduce((chain, a) => chain.then(() => {
          return app.saveArtist({
            name: a.name, title: a.title, intro: a.intro || '', desc: a.desc || '',
            specialties: (a.specialties || []).slice(),
            rating: a.rating, experience: a.experience, orderCount: a.orderCount,
            certified: !!a.certified, isBoss: !!a.isBoss,
            avatarFileId: '', avatarColor: a.avatarColor || ''
          }).then(() => { done++; });
        }), Promise.resolve())
          .then(() => { util.showToast('已导入 ' + done + ' 位', 'success'); return this.refreshList().then(() => done); })
          .catch(() => { util.showToast('导入中断，已导入 ' + done + ' 位，可重试'); return done; });
      });
  },

  // ===== 编辑态 =====
  /**
   * 换头像：选图 → 传云存储 → 存 fileID。
   *
   * 🔴 上传失败只提示重试，**不动 form 里其它已填字段** ——
   *    不能因为头像没传上去，就把店长刚填的一堆文字冲掉。
   * 换新图成功后删掉旧文件，避免云存储堆积计费；删旧图失败不影响换图本身。
   * @returns {Promise<boolean>} 是否换成功
   */
  onAvatarTap() {
    if (!this.data.editable) { util.showToast('演示模式不支持编辑'); return Promise.resolve(false); }
    return new Promise((resolve) => {
      wx.chooseMedia({
        count: 1, mediaType: ['image'], sizeType: ['compressed'], sourceType: ['album', 'camera'],
        success: (res) => resolve((res.tempFiles || [])[0]),
        fail: () => resolve(null)      // 用户取消不是错误
      });
    }).then((file) => {
      if (!file) return false;
      const id = this.data.form.artistId || 'new';
      const cloudPath = 'artists/' + id + '-' + Date.now() + '.jpg';
      wx.showLoading({ title: '上传中' });
      return wx.cloud.uploadFile({ cloudPath: cloudPath, filePath: file.tempFilePath })
        .then((r) => {
          const oldId = this.data.form.avatarFileId;
          // 只动头像相关的两个字段，其它已填内容一律不碰
          this.setData({ 'form.avatarFileId': r.fileID, avatarPreview: r.fileID });
          if (oldId && oldId.indexOf('cloud://') === 0 && oldId !== r.fileID) {
            const del = wx.cloud.deleteFile({ fileList: [oldId] });
            if (del && del.catch) del.catch(() => {});
          }
          return true;
        })
        .catch(() => { util.showToast('头像上传失败，请重试'); return false; })
        .then((ok) => { wx.hideLoading(); return ok; });
    });
  },

  onFieldInput(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ ['form.' + key]: e.detail.value });
  },

  onNumberInput(e) {
    const key = e.currentTarget.dataset.key;
    const v = Number(e.detail.value);
    this.setData({ ['form.' + key]: isNaN(v) ? 0 : v });
  },

  onTitleChange(e) {
    const i = Number(e.detail.value);
    this.setData({ titleIndex: i, 'form.title': TITLES[i] });
  },

  onSwitchChange(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ ['form.' + key]: !!e.detail.value });
  },

  onTagInput(e) { this.setData({ newTag: e.detail.value }); },

  onTagAdd() {
    const tag = String(this.data.newTag || '').trim();
    if (!tag) return;
    const list = this.data.form.specialties || [];
    if (list.length >= LIMITS.specialtyMax) { util.showToast('最多 ' + LIMITS.specialtyMax + ' 个'); return; }
    if (tag.length > LIMITS.specialtyLenMax) { util.showToast('单个不超过 ' + LIMITS.specialtyLenMax + ' 字'); return; }
    if (list.indexOf(tag) >= 0) { util.showToast('已经有这个了'); return; }
    this.setData({ 'form.specialties': list.concat([tag]), newTag: '' });
    // 自由打的标签同时入库，下次别人也能选到（2026-08-30 用户拍板）。
    // 入库失败不影响这次编辑——标签已经加到她身上了。
    if (this.data.tagPool.every(t => t.name !== tag)) {
      return app.saveTag(null, tag)
        .then(() => this.loadTags())
        .catch(() => {});
    }
    return Promise.resolve();
  },

  onTagRemove(e) {
    const i = Number(e.currentTarget.dataset.index);
    const list = (this.data.form.specialties || []).slice();
    list.splice(i, 1);
    this.setData({ 'form.specialties': list });
  },

  /** 端上先拦一道明显的错，省一趟网络；服务端仍会全量校验 */
  validate(f) {
    const name = String(f.name || '').trim();
    if (!name) return '请填写名字';
    if (name.length > LIMITS.nameMax) return '名字不能超过 ' + LIMITS.nameMax + ' 字';
    if (TITLES.indexOf(f.title) < 0) return '请选择头衔';
    if (String(f.intro || '').length > LIMITS.introMax) return '一句话简介不能超过 ' + LIMITS.introMax + ' 字';
    if (String(f.desc || '').length > LIMITS.descMax) return '详细介绍不能超过 ' + LIMITS.descMax + ' 字';
    if ((f.specialties || []).length > LIMITS.specialtyMax) return '擅长项目最多 ' + LIMITS.specialtyMax + ' 个';
    return null;
  },

  /** @returns {Promise<boolean>} 是否保存成功 */
  onSave() {
    if (this.data.saving) return Promise.resolve(false);
    const f = this.data.form;
    const err = this.validate(f);
    if (err) { util.showToast(err); return Promise.resolve(false); }

    this.setData({ saving: true });
    const payload = {
      name: String(f.name).trim(), title: f.title,
      intro: String(f.intro || '').trim(), desc: String(f.desc || '').trim(),
      specialties: (f.specialties || []).slice(),
      rating: Number(f.rating), experience: Number(f.experience), orderCount: Number(f.orderCount),
      certified: !!f.certified, isBoss: !!f.isBoss,
      avatarFileId: f.avatarFileId || '', avatarColor: f.avatarColor || ''
    };
    // 新增时不带 artistId，由服务端分配（带个 null 过去会被当成非法参数）
    if (f.artistId !== null && f.artistId !== undefined) payload.artistId = Number(f.artistId);

    return app.saveArtist(payload)
      .then(() => {
        util.showToast('已保存', 'success');
        this.setData({ mode: 'list' });
        return this.refreshList().then(() => true);
      })
      .catch((e) => { util.showToast('保存失败：' + ((e && e.message) || '请重试')); return false; })
      .then((ok) => { this.setData({ saving: false }); return ok; });
  }
});
