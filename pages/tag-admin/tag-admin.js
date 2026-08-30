// pages/tag-admin/tag-admin.js - 标签管理（仅店长）
//
// 标签库是店里统一的「擅长项目」候选池，化妆师编辑页从这里勾选。
// 为什么要有库：擅长标签不只是展示——pages/detail/detail.js 的推荐匹配
// 按分类名和标签做字符串包含匹配，各写各的（「日常妆」vs「日常淡妆」）匹配就靠巧合。
//
// 口径（2026-08-30 用户拍板）：
//   · 老板仍可自由打新标签，打完即入库，下次别人也能选到
//   · 初始只放 2 个示例，老板自己增删（不把现有标签全灌进来）
//   · 标签库上限 100 个
const app = getApp();
const util = require('../../utils/util.js');
const config = require('../../config.js');

const NAME_MAX = 8;      // 与 cloudfunctions/artists 的 LIMITS.specialtyLenMax 一致
const TAG_MAX = 100;     // 与 cloudfunctions/artists 的 LIMITS.tagMax 一致

// 空库时给老板的起手示例，不是全量导入
const SEED_TAGS = ['新娘妆', '日常妆'];

Page({
  data: {
    tags: [],
    newName: '',
    editingId: null,     // 正在改名的 tagId
    editingName: '',
    needSeed: false,
    editable: true,
    limits: { nameMax: NAME_MAX, tagMax: TAG_MAX },
    busy: false
  },

  onShow() {
    this.setData({ editable: config.dataMode === 'cloud' });
    return this.refresh();
  },

  refresh() {
    // 先铺缓存，云端回来再刷（同测试31 §4.7：setData 全在 then 里 = 干等云函数）
    const cached = app.cachedTags();
    if (cached.length && !this.data.tags.length) this.setData({ tags: cached, needSeed: false });
    return app.listTags(true)
      .then((tags) => {
        const list = tags || [];
        this.setData({ tags: list, needSeed: list.length === 0 });
      })
      .catch((e) => {
        this.setData({ tags: [], needSeed: false });
        util.showToast((e && e.message) || '标签库加载失败');
      });
  },

  /**
   * 空库起手：只放 2 个示例（用户拍板），不是把现有标签全灌进来。
   * @returns {Promise<number>} 导入了几个
   */
  onSeedTap() {
    let done = 0;
    // 串行：tagId 由服务端取 max+1，并发会撞号
    return SEED_TAGS.reduce((chain, name) => chain.then(() =>
      app.saveTag(null, name).then(() => { done++; })
    ), Promise.resolve())
      .then(() => { util.showToast('已加 ' + done + ' 个示例', 'success'); return this.refresh().then(() => done); })
      .catch(() => { util.showToast('导入中断，已加 ' + done + ' 个'); return done; });
  },

  onNewInput(e) { this.setData({ newName: e.detail.value }); },

  /** @returns {Promise<boolean>} 是否加成功 */
  onAddTap() {
    if (this.data.busy) return Promise.resolve(false);
    const name = String(this.data.newName || '').trim();
    const err = this.validate(name);
    if (err) { util.showToast(err); return Promise.resolve(false); }

    this.setData({ busy: true });
    return app.saveTag(null, name)
      .then(() => { this.setData({ newName: '' }); return this.refresh().then(() => true); })
      .catch((e) => { util.showToast((e && e.message) || '添加失败'); return false; })
      .then((ok) => { this.setData({ busy: false }); return ok; });
  },

  /** 端上先拦一道，省一趟网络；服务端仍会全量校验 */
  validate(name, ignoreId) {
    if (!name) return '请输入标签名';
    if (name.length > NAME_MAX) return '标签名不能超过 ' + NAME_MAX + ' 字';
    if (this.data.tags.some(t => t.name === name && t.tagId !== ignoreId)) return '已经有「' + name + '」了';
    if (ignoreId === undefined && this.data.tags.length >= TAG_MAX) {
      return '标签最多 ' + TAG_MAX + ' 个，先删掉不用的';
    }
    return null;
  },

  onRenameTap(e) {
    const id = Number(e.currentTarget.dataset.id);
    const t = this.data.tags.find(x => x.tagId === id);
    if (!t) return;
    this.setData({ editingId: id, editingName: t.name });
  },

  onEditingInput(e) { this.setData({ editingName: e.detail.value }); },
  onRenameCancel() { this.setData({ editingId: null, editingName: '' }); },

  /** @returns {Promise<boolean>} */
  onRenameSave() {
    const id = this.data.editingId;
    const name = String(this.data.editingName || '').trim();
    const err = this.validate(name, id);
    if (err) { util.showToast(err); return Promise.resolve(false); }
    return app.saveTag(id, name)
      .then((r) => {
        // 改名会连带刷掉引用它的化妆师，告诉老板刷了几位
        const n = r && r.renamedOn;
        util.showToast(n ? ('已改名，同步了 ' + n + ' 位化妆师') : '已改名', 'success');
        this.setData({ editingId: null, editingName: '' });
        return this.refresh().then(() => true);
      })
      .catch((e) => { util.showToast((e && e.message) || '改名失败'); return false; });
  },

  /**
   * 删标签。有化妆师在用时服务端会先拒一次并告知人数，
   * 这里把话问清楚再带 force 重来——不闷声从她们身上摘掉。
   */
  onDeleteTap(e) {
    const id = Number(e.currentTarget.dataset.id);
    const t = this.data.tags.find(x => x.tagId === id);
    if (!t) return Promise.resolve();
    return app.deleteTag(id, false)
      .then(() => { util.showToast('已删除', 'success'); return this.refresh(); })
      .catch((err) => {
        const used = err && err.usedBy;
        if (!used) { util.showToast((err && err.message) || '删除失败'); return; }
        return new Promise((resolve) => {
          wx.showModal({
            // 🔴 标题 4 字上限的坑见 commit 6d4c758；正文不限
            title: '删除',
            content: '「' + t.name + '」还有 ' + used + ' 位化妆师在用。删除会一并从她们身上移除，确定吗？',
            confirmText: '仍然删除',
            success: (res) => resolve(!!res.confirm),
            fail: () => resolve(false)
          });
        }).then((confirmed) => {
          if (!confirmed) return;
          return app.deleteTag(id, true)
            .then((r) => {
              util.showToast('已删除，从 ' + ((r && r.removedFrom) || 0) + ' 位身上移除', 'success');
              return this.refresh();
            })
            .catch((e2) => util.showToast((e2 && e2.message) || '删除失败'));
        });
      });
  }
});
