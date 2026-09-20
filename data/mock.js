// data/mock.js - 数据层（严格按 PRD v1.1 定金制）
// 18 项服务（含原价/评分/销量/服务内容/温馨提示）+ 7 个分类（含全部）+ 48 个半小时时段（00:00~24:00 全时段）+ 4 位化妆师

// ===== 时段常量 =====
// ===== 时段模型：00:00~24:00 全时段，30 分钟一格，共 48 格 =====
// 区间末端 24:00 是最后一格（23:30~24:00）的结束时刻，因此起始格到 23:30。
// 全时段开放（2026-08-28 用户拍板）：新娘妆常有凌晨 4~5 点起妆，不做营业时间硬限制；
// 实际可约与否一律由化妆师排班决定（默认排班不开凌晨，店长按需自行开）。
const serviceCatalog = require('./service-catalog.js');

const SLOT_MINUTES = 30;
const SLOT_START_HOUR = 0;
const SLOT_END_HOUR = 24;
const DAWN_HOUR = 6;         // 凌晨/上午分界
const NOON_HOUR = 12;        // 上午/下午分界
const EVENING_HOUR = 18;     // 下午/晚间分界
const MINUTES_PER_HOUR = 60;

function buildSlots() {
  const list = [];
  for (let m = SLOT_START_HOUR * MINUTES_PER_HOUR; m < SLOT_END_HOUR * MINUTES_PER_HOUR; m += SLOT_MINUTES) {
    list.push(String(Math.floor(m / MINUTES_PER_HOUR)).padStart(2, '0') + ':' + String(m % MINUTES_PER_HOUR).padStart(2, '0'));
  }
  return list;
}
const SLOT_ALL = buildSlots();

// 🔴 2026-09-20「任意分钟」：把两件事拆开 ——
//    SLOT_MINUTES(30) 仍然是**排班格**（涵涵在排班页点的格子、schedules 里存的口径）；
//    START_STEP_MINUTES(15) 是**顾客可选的开工时刻步进**。
//    以前两者是同一个数，所以 45 分钟的项目做完，下一单也只能等到整点/半点。
const START_STEP_MINUTES = 15;

function buildStarts() {
  const list = [];
  for (let m = SLOT_START_HOUR * MINUTES_PER_HOUR; m < SLOT_END_HOUR * MINUTES_PER_HOUR; m += START_STEP_MINUTES) {
    list.push(String(Math.floor(m / MINUTES_PER_HOUR)).padStart(2, '0') + ':' + String(m % MINUTES_PER_HOUR).padStart(2, '0'));
  }
  return list;
}
const START_ALL = buildStarts();

/** 排班格数组 ['09:00','09:30'] → 覆盖的分钟区间 [{s,e}]，连续的格合并成一段 */
function scheduleRangesOf(daySlots) {
  const mins = (daySlots || []).map(slotToMinutes).filter(function (m) { return !isNaN(m); })
    .sort(function (a, b) { return a - b; });
  const out = [];
  mins.forEach(function (m) {
    const last = out[out.length - 1];
    if (last && last.e === m) last.e = m + SLOT_MINUTES;
    else out.push({ s: m, e: m + SLOT_MINUTES });
  });
  return out;
}

/**
 * 某化妆师某天已被占用的**分钟区间**。
 * 🔴 按订单的真实时长算；老订单（2026-09-20 之前）没有 totalDuration 时回退到格数×30。
 *    与 cloudfunctions/createBooking 的 bookedMinutes() 同口径。
 */
function bookedRangesOf(bookings, artistId, date) {
  const out = [];
  (bookings || []).forEach(function (b) {
    if (b.artistId !== artistId || b.date !== date) return;
    if (b.status === 'cancelled') return;
    const s = slotToMinutes(b.startTime);
    if (isNaN(s)) return;
    const d = Number(b.totalDuration) > 0
      ? Number(b.totalDuration)
      : (Number(b.totalSlotCount) || (b.service && b.service.slotCount) || 1) * SLOT_MINUTES;
    out.push({ s: s, e: s + d });
  });
  return out;
}

/** [s,e) 是否被 ranges 完全覆盖 */
function rangesCover(ranges, s, e) {
  let cur = s;
  for (let guard = 0; guard < 200 && cur < e; guard++) {
    const hit = (ranges || []).find(function (r) { return r.s <= cur && cur < r.e; });
    if (!hit) return false;
    cur = hit.e;
  }
  return cur >= e;
}

/** [s,e) 是否与任一 range 有重叠 */
function rangesOverlap(ranges, s, e) {
  return (ranges || []).some(function (r) { return s < r.e && r.s < e; });
}

// 'HH:MM' → 从 00:00 起的分钟数
function slotToMinutes(slot) {
  const parts = String(slot).split(':');
  const h = parseInt(parts[0], 10);
  const mi = parseInt(parts[1] || '0', 10);
  if (isNaN(h)) return NaN;
  return h * MINUTES_PER_HOUR + (isNaN(mi) ? 0 : mi);
}

// 分钟数 → 'HH:MM'
function minutesToSlot(minutes) {
  return String(Math.floor(minutes / MINUTES_PER_HOUR)).padStart(2, '0') + ':' + String(minutes % MINUTES_PER_HOUR).padStart(2, '0');
}

// 服务时长（分钟）→ 占用格数，不足一格按一格算
function slotsFromDuration(duration) {
  const d = Number(duration) || SLOT_MINUTES;
  return Math.max(1, Math.ceil(d / SLOT_MINUTES));
}

// 按段分组（上午 / 下午 / 晚间）
// 按段分组（凌晨 00:00~06:00 / 上午 06:00~12:00 / 下午 12:00~18:00 / 晚间 18:00~24:00）
// 一天 48 格在手机上一屏点不过来，按四段分组展示
const DAWN_MINUTES = DAWN_HOUR * MINUTES_PER_HOUR;
const NOON_MINUTES = NOON_HOUR * MINUTES_PER_HOUR;
const EVENING_MINUTES = EVENING_HOUR * MINUTES_PER_HOUR;
const SLOT_DAWN = SLOT_ALL.filter(s => slotToMinutes(s) < DAWN_MINUTES);
const SLOT_AM = SLOT_ALL.filter(s => slotToMinutes(s) >= DAWN_MINUTES && slotToMinutes(s) < NOON_MINUTES);
const SLOT_PM = SLOT_ALL.filter(s => slotToMinutes(s) >= NOON_MINUTES && slotToMinutes(s) < EVENING_MINUTES);
const SLOT_EVE = SLOT_ALL.filter(s => slotToMinutes(s) >= EVENING_MINUTES);

// 🔴 顾客选时段用的分段表按 START_STEP_MINUTES（15 分钟）切；
//    上面那四个 SLOT_* 是**排班格**（30 分钟），排班页仍用它们。别混用。
const START_DAWN = START_ALL.filter(s => slotToMinutes(s) < DAWN_MINUTES);
const START_AM = START_ALL.filter(s => slotToMinutes(s) >= DAWN_MINUTES && slotToMinutes(s) < NOON_MINUTES);
const START_PM = START_ALL.filter(s => slotToMinutes(s) >= NOON_MINUTES && slotToMinutes(s) < EVENING_MINUTES);
const START_EVE = START_ALL.filter(s => slotToMinutes(s) >= EVENING_MINUTES);

// v5：时段模型由「30 分钟 34 格 07:00~24:00」扩为「30 分钟 48 格 00:00~24:00」。
// 旧缓存的格位集合不同（缺凌晨 12 格），换 key 隔离，避免旧数据被当完整排班用。
const SCHEDULE_KEY = 'artistSchedules_v5';

// ===== 分类（6 大场景分类，PRD 3.1）=====
const categories = [
  { id: 0, name: '全部', icon: '全' },
  { id: 1, name: '化妆', icon: '妆' },
  { id: 2, name: '套餐', icon: '套' },
  { id: 3, name: '发型', icon: '发' },
  { id: 4, name: '睫毛', icon: '睫' },
  { id: 5, name: '修眉', icon: '眉' },
  { id: 6, name: '教学', icon: '学' }
];

// ===== 服务库（18 项，价格严格按门店价目表；字段：价格/划线原价/时长/评分/销量/标签/内容明细/温馨提示）=====
// duration 单位分钟；slotCount 由 duration 自动推导（见文件末尾的归一化），每格 30 分钟
const DEFAULT_SERVICES = [
  {
    id: 1, name: '吹干发', categoryId: 3, price: 10, originalPrice: 10, duration: 30, slotCount: 1,
    rating: 4.5, sales: 320, tags: [], hot: false, image: '💇',
    desc: '吹干成型，快速利落。',
    content: ['洗吹一体', '快速造型'],
    notice: ['请提前 10 分钟到店', '如需取消请提前 2 小时以上，可全额退还定金', '临期取消定金不退']
  },
  {
    id: 2, name: '自带睫毛（1 对）', categoryId: 4, price: 10, originalPrice: 10, duration: 30, slotCount: 1,
    rating: 4.5, sales: 210, tags: [], hot: false, image: '👁️',
    desc: '顾客自带睫毛，辅助粘贴。',
    content: ['粘贴自带睫毛 1 对', '提供基础胶水工具'],
    notice: ['请自备睫毛', '请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 3, name: '修眉', categoryId: 5, price: 15, originalPrice: 15, duration: 30, slotCount: 1,
    rating: 4.6, sales: 560, tags: [], hot: false, image: '✏️',
    desc: '修整眉形，干净精神。',
    content: ['眉形设计', '修眉+眉骨清理'],
    notice: ['请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 4, name: '直发/男生发型', categoryId: 3, price: 30, originalPrice: 30, duration: 60, slotCount: 1,
    rating: 4.6, sales: 180, tags: [], hot: false, image: '💇',
    desc: '拉直或男生剪发造型。',
    content: ['洗剪吹', '拉直/造型'],
    notice: ['请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 5, name: '卷发', categoryId: 3, price: 38, originalPrice: 38, duration: 60, slotCount: 1,
    rating: 4.7, sales: 240, tags: [], hot: false, image: '💇',
    desc: '卷发造型，自然持久。',
    content: ['洗吹', '卷发造型（电卷棒/烫发定型）'],
    notice: ['请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 6, name: '编发/盘发', categoryId: 3, price: 50, originalPrice: 50, duration: 60, slotCount: 1,
    rating: 4.8, sales: 150, tags: ['新娘'], hot: false, image: '💇',
    desc: '编发或盘发造型，新娘造型常用。',
    content: ['编发/盘发造型', '提供发饰搭配建议'],
    notice: ['请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 7, name: '男士简妆', categoryId: 1, price: 68, originalPrice: 68, duration: 30, slotCount: 1,
    rating: 4.7, sales: 320, tags: [], hot: false, image: '👔',
    desc: '男士日常简妆，清爽自然。',
    content: ['底妆', '眉形修饰', '唇部打底'],
    notice: ['请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 8, name: '男生精致妆', categoryId: 1, price: 88, originalPrice: 108, duration: 60, slotCount: 1,
    rating: 4.8, sales: 95, tags: ['精致'], hot: false, image: '👔',
    desc: '男生精致妆容，立体修颜，适合上镜。',
    content: ['底妆+修容', '眉形+眼妆', '唇部修饰'],
    notice: ['请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 9, name: '日常淡妆', categoryId: 1, price: 88, originalPrice: 128, duration: 60, slotCount: 1,
    rating: 4.9, sales: 860, tags: ['热销'], hot: true, image: '🌸',
    desc: '轻薄自然，通勤约会通用。',
    content: ['轻薄底妆', '自然眉形', '日常眼妆', '唇妆'],
    notice: ['请提前 10 分钟到店', '如需取消请提前 2 小时以上，可全额退还定金', '临期取消定金不退']
  },
  {
    id: 10, name: '精致妆', categoryId: 1, price: 108, originalPrice: 158, duration: 60, slotCount: 1,
    rating: 4.9, sales: 640, tags: ['亚裔妆', '千金妆', '领证妆', '网感上镜妆', '烟熏妆', '应援妆'], hot: true, image: '💄',
    desc: '精致妆系列（亚裔/千金/领证/网感/烟熏/应援），下单时备注风格。',
    content: ['精致底妆+修容', '眼妆+假睫毛', '眉形+唇妆', '定妆'],
    notice: ['请在备注中说明妆面风格（亚裔/千金/领证/网感/烟熏/应援）', '请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 11, name: '淡妆+睫毛', categoryId: 2, price: 108, originalPrice: 148, duration: 60, slotCount: 1,
    rating: 4.8, sales: 420, tags: ['套餐'], hot: false, image: '🎁',
    desc: '日常淡妆搭配自带睫毛。',
    content: ['日常淡妆', '粘贴自带睫毛 1 对'],
    notice: ['请自备睫毛', '请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 12, name: '淡妆+拉直/卷发', categoryId: 2, price: 118, originalPrice: 168, duration: 90, slotCount: 2,
    rating: 4.8, sales: 280, tags: ['套餐'], hot: false, image: '🎁',
    desc: '淡妆搭配拉直或卷发造型。',
    content: ['日常淡妆', '拉直/卷发造型'],
    notice: ['请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 13, name: '淡妆+睫毛+半披/盘发', categoryId: 2, price: 138, originalPrice: 198, duration: 90, slotCount: 2,
    rating: 4.8, sales: 190, tags: ['套餐', '新娘'], hot: false, image: '🎁',
    desc: '淡妆+睫毛+半披或盘发，适合轻婚纱/领证。',
    content: ['日常淡妆', '粘贴睫毛', '半披/盘发造型'],
    notice: ['请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 14, name: '精致妆+睫毛', categoryId: 2, price: 138, originalPrice: 198, duration: 90, slotCount: 2,
    rating: 4.9, sales: 350, tags: ['套餐'], hot: true, image: '🎁',
    desc: '精致妆搭配自带睫毛。',
    content: ['精致妆容', '粘贴自带睫毛 1 对'],
    notice: ['请自备睫毛', '请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 15, name: '精致妆+睫毛+拉直/卷发', categoryId: 2, price: 158, originalPrice: 228, duration: 120, slotCount: 2,
    rating: 4.9, sales: 220, tags: ['套餐'], hot: false, image: '🎁',
    desc: '精致妆+睫毛+拉直或卷发，派对宴会全套。',
    content: ['精致妆容', '粘贴睫毛', '拉直/卷发造型'],
    notice: ['请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 16, name: '精致妆+睫毛+半披/盘发', categoryId: 2, price: 168, originalPrice: 258, duration: 120, slotCount: 2,
    rating: 5.0, sales: 300, tags: ['套餐', '新娘'], hot: true, image: '🎁',
    desc: '精致妆+睫毛+半披或盘发，新娘主推。',
    content: ['精致妆容', '粘贴睫毛', '半披/盘发造型', '提供配饰'],
    notice: ['新娘妆建议提前 1 周预约试妆', '请提前 10 分钟到店', '临期取消定金不退']
  },
  {
    id: 17, name: '私人定制妆', categoryId: 1, price: 188, originalPrice: 288, duration: 120, slotCount: 2,
    rating: 5.0, sales: 120, tags: ['高端', '定制'], hot: false, image: '💎',
    desc: '一对一私人定制妆容，含试妆。',
    content: ['含试妆 1 次', '全程跟妆', '提供配饰', '补妆 3 次'],
    notice: ['建议提前预约试妆', '如需取消请提前 2 小时以上，可全额退还定金', '临期取消定金不退']
  },
  {
    id: 18, name: '个人美妆教学', categoryId: 6, price: 200, originalPrice: 200, duration: 60, slotCount: 1,
    rating: 4.9, sales: 80, tags: ['按小时'], hot: false, image: '📚',
    desc: '一对一美妆教学，按小时计价。',
    content: ['一对一指导', '底妆/眼妆/修容教学', '提供练习材料'],
    notice: ['按小时计价 ¥200/小时', '如需取消请提前 2 小时以上，可全额退还定金', '临期取消定金不退']
  },
  ];

// ===== 化妆师（4 位，涵涵=店长；头衔只分两档：店长/高级化妆师）=====
const DEFAULT_ARTISTS = [
  {
    id: 1,
    name: '涵涵',
    title: '店长',
    avatar: '👩‍🎨',
    intro: '8 年新娘跟妆经验，主攻自然轻透的高级感妆面。',
    avatarColor: '#DCCBB6',
    rating: 5.0,
    experience: 9,
    orderCount: 2860,
    specialties: ['新娘妆', '古风妆', '晚宴妆'],
    desc: '从业 9 年，店主兼首席化妆师，擅长新娘妆与古风妆。',
    certified: true,
    isBoss: true
  },
  {
    id: 2,
    name: '小敏',
    title: '高级化妆师',
    avatar: '💁‍♀️',
    intro: '精致妆与网感上镜妆担当，手速快、妆效稳。',
    avatarColor: '#D6C9BC',
    rating: 4.9,
    experience: 6,
    orderCount: 1720,
    specialties: ['日常妆', '派对妆', '证件照妆'],
    desc: '从业 6 年，擅长日常通勤妆和派对妆，手法细腻。',
    certified: true,
    isBoss: false
  },
  {
    id: 3,
    name: '小伟',
    title: '高级化妆师',
    avatar: '👨‍🎨',
    intro: '造型出身，编发盘发一把好手，持久不塌。',
    avatarColor: '#CFC3B8',
    rating: 4.8,
    experience: 7,
    orderCount: 1380,
    specialties: ['影视妆', '男士妆', '舞台妆'],
    desc: '从业 7 年，专攻影视妆与男士形象妆。',
    certified: true,
    isBoss: false
  },
  {
    id: 4,
    name: '小A',
    title: '高级化妆师',
    avatar: '🧑‍🎨',
    intro: '日常淡妆性价比之选，通勤约会都合适。',
    avatarColor: '#E0D2C2',
    rating: 4.7,
    experience: 4,
    orderCount: 760,
    specialties: ['生日妆', '派对妆', '日常妆'],
    desc: '从业 4 年，擅长生日派对和创意妆容。',
    certified: false,
    isBoss: false
  }
];

// ===== 默认排班（周一~周日；可排范围 00:00~24:00 全 48 格，休息日与凌晨由店长自行开）=====
function makeDefaultSchedule(dayMap) {
  const s = {};
  for (let d = 0; d <= 6; d++) {
    s[d] = dayMap[d] ? dayMap[d].slice() : [];
  }
  return s;
}

// 默认排班：周一~周日 06:00 之后全开；**凌晨（00:00~06:00）默认不开**。
// 可排范围已扩到全 48 格（用户要求），但凌晨属特殊场景（新娘早妆），
// 默认放开会让顾客半夜就能约上、店长被动接单——由店长在「排班管理」里按需开。
// 休息日同样不预设，由店长按人按天指定（PRD 3.8 / 5.1）。
// 原实现按星期硬编码休息日且键值（0 = 周日）与注释不一致，导致「顾客莫名约不上」。
const DEFAULT_OPEN_SLOTS = SLOT_ALL.filter(t => slotToMinutes(t) >= DAWN_MINUTES);
const ALL_OPEN = {
  0: DEFAULT_OPEN_SLOTS.slice(), 1: DEFAULT_OPEN_SLOTS.slice(), 2: DEFAULT_OPEN_SLOTS.slice(),
  3: DEFAULT_OPEN_SLOTS.slice(), 4: DEFAULT_OPEN_SLOTS.slice(), 5: DEFAULT_OPEN_SLOTS.slice(),
  6: DEFAULT_OPEN_SLOTS.slice()
};
const scheduleHanhan = makeDefaultSchedule(ALL_OPEN);
const scheduleXiaomin = makeDefaultSchedule(ALL_OPEN);
const scheduleXiaowei = makeDefaultSchedule(ALL_OPEN);
const scheduleXiaoA = makeDefaultSchedule(ALL_OPEN);

// slotCount 一律由 duration 推导，不采用各项目里手写的值。
// 手写值在 1 小时制下本就对不上：90 分钟的项目写成 2 格（=2 小时）、30 分钟的写成 1 格（=1 小时）。
// 30 分钟粒度下 slotCount = ceil(duration / 30)，与真实耗时严格对应。
DEFAULT_SERVICES.forEach(function (s) {
  s.slotCount = slotsFromDuration(s.duration);
});

DEFAULT_ARTISTS[0].schedule = scheduleHanhan;
DEFAULT_ARTISTS[1].schedule = scheduleXiaomin;
DEFAULT_ARTISTS[2].schedule = scheduleXiaowei;
DEFAULT_ARTISTS[3].schedule = scheduleXiaoA;


// ===== 占位视觉（定制素材未到位前的统一口径） =====
// 项目图 = 项目名首字、化妆师头像 = 名字末字（涵/敏/伟/A），配 avatarColor 暖色底。
// 🔴 定制头像与项目图到位后：删掉下面两行，把 services[].image / DEFAULT_ARTISTS[].avatar 换成图片路径。
DEFAULT_SERVICES.forEach(s => { s.image = (s.name || '').trim().charAt(0); });
DEFAULT_ARTISTS.forEach(a => { const n = (a.name || '').trim(); a.avatar = n.charAt(n.length - 1); });
// 头像网图占位（randomuser.me 免费素材 128px，images/artist-<id>.jpg）
// 🔴 定制头像拍好后直接覆盖同名文件即可，代码不用动
DEFAULT_ARTISTS.forEach(a => { a.avatarImage = '/images/artist-' + a.id + '.jpg'; });
// 分类图标（icons8 ios 线性风 PNG，焦糖色）与项目小图（暂用所属分类图标）
// 🔴 定制素材到位后：覆盖 images/cat-<分类id>.png，或给 services[].imageIcon 换成实拍图路径
categories.forEach(c => { c.iconImage = '/images/cat-' + c.id + '.png'; });
categories.forEach(c => { c.photo = '/images/svc-' + c.id + '.jpg'; });   // 分类照片与该分类项目图同源
DEFAULT_SERVICES.forEach(s => { s.imageIcon = '/images/cat-' + s.categoryId + '.png'; });
// 项目照片（loremflickr CC 素材，按分类配图）——🔴 涵涵的真实客片到位后按分类覆盖 images/svc-<分类id>.jpg
DEFAULT_SERVICES.forEach(s => { s.photo = '/images/svc-' + s.categoryId + '.jpg'; });

// ===== 门店信息 =====
const shopInfo = {
  name: '涵涵美妆工作室',
  address: '北京市朝阳区示例路 88 号 2F',
  phone: '13800000000',
  hours: '07:00 ~ 24:00',   // 与时段模型一致（07:00 起可约早妆）
  wechatQr: '' // 老板微信二维码图片地址
};

// ===== 服务项目数据源 =====
//
// 云模式下权威数据在云集合 services（云函数 cloudfunctions/services，
// 见 doc/服务管理方案.md）。DEFAULT_SERVICES 退居「首次种子 + 离线兜底」。
// 🔴 模块不再导出 services / activeServices —— 一律走 getServices()，
//    留静态出口出去，新代码抄过去就读不到店长的改动了（artists 那次的教训）。
let serviceCache = null;

/** 归一化一条项目记录：补齐页面要用、但云端不存的字段 */
function normalizeService(x) {
  const id = Number(x.serviceId !== undefined && x.serviceId !== null ? x.serviceId : x.id);
  const name = String(x.name || '').trim();
  const duration = Number(x.duration) || SLOT_MINUTES;
  const categoryId = Number(x.categoryId) || 0;
  return Object.assign({}, x, {
    id: id,
    serviceId: id,
    name: name,
    duration: duration,
    // 占格数由时长兜底推导，云端没存也不会错
    slotCount: Number(x.slotCount) || Math.max(1, Math.ceil(duration / SLOT_MINUTES)),
    categoryId: categoryId,
    content: x.content || [],
    notice: x.notice || [],
    tags: x.tags || [],
    image: x.image || name.charAt(0),
    imageIcon: x.imageIcon || ('/images/cat-' + categoryId + '.png'),
    // 老板传过项目照片就用云存储地址，否则回退按分类共用的占位图
    photo: x.photoFileId || x.photo || ('/images/svc-' + categoryId + '.jpg'),
    enabled: x.enabled !== undefined ? (x.enabled !== false) : isServiceEnabled(id)
  });
}

/**
 * 注入云端项目列表。空表/非数组一律回退默认种子——
 * 宁可显示默认项目，也不能让顾客端出现空白的服务列表。
 */
function setServiceCache(list) {
  const src = (Array.isArray(list) && list.length) ? list : DEFAULT_SERVICES;
  serviceCache = src.map(normalizeService).sort(function (a, b) { return (a.sort || 0) - (b.sort || 0); });
  return serviceCache;
}

/**
 * 取项目列表。
 * @param {boolean} [includeDisabled] 含已下架（只有店长视角要传；顾客端不要传）
 */
function getServices(includeDisabled) {
  if (!serviceCache) setServiceCache(null);
  return includeDisabled ? serviceCache : serviceCache.filter(function (s) { return s.enabled !== false; });
}

/** 仅供测试重置模块缓存——生产代码不要调用 */
function resetServiceCache() { serviceCache = null; }

// ===== 化妆师数据源 =====
//
// 云模式下权威数据在云集合 artists（云函数 cloudfunctions/artists，
// 见 doc/化妆师管理方案.md）。DEFAULT_ARTISTS 退居「首次种子 + 离线兜底」：
// 云函数返空表、集合还没建、或本地演示模式（config.dataMode='local'）时用它，
// 保证小程序照常能用。
//
// 🔴 模块不再导出 artists 数组 —— 一律走 getArtists()。留个静态出口出去，
//    新代码抄过去就又变回读不到店长改动的死数据了。
let artistCache = null;

/**
 * 归一化一条化妆师记录：补齐页面要用、但云端不存的字段。
 *
 * 🔴 schedule 的回退分两种，别搞混（2026-08-29 体验版报障「选不了时间」的根因）：
 *    ① 云端记录只有资料没有 schedule 字段。**默认种子那几位**要回退到她们自带的
 *       默认排班（06:00 起），否则云端 schedules 一空，顾客一个时段都选不到——
 *       现象是预约页一直提示「排不下所有项目」。
 *    ② **云端新增的化妆师**在种子里查无此人，才是空排班：一格不开，
 *       要店长先去排班页排（2026-08-29 用户拍板，免得顾客约到没安排好的人）。
 * 🔴 id 别名必须留 —— 6 个页面的 wxml 都按 item.id 渲染、按 data-id 埋点。
 */
/** 默认种子里同 id 的排班；查无此人（云端新增的）返回空排班 */
function defaultScheduleOf(id) {
  const seed = DEFAULT_ARTISTS.find(function (d) { return d.id === id; });
  return (seed && seed.schedule) ? seed.schedule : {};
}

function normalizeArtist(a) {
  const id = Number(a.artistId !== undefined && a.artistId !== null ? a.artistId : a.id);
  const name = String(a.name || '').trim();
  return Object.assign({}, a, {
    id: id,
    artistId: id,
    name: name,
    specialties: a.specialties || [],
    schedule: a.schedule || defaultScheduleOf(id),
    // 占位视觉：头像用名字末字（定制素材到位前的统一口径，与 services 同理）
    avatar: a.avatar || name.charAt(name.length - 1),
    // 店长传过头像就用云存储地址，否则回退本地占位图 images/artist-<id>.jpg
    avatarImage: a.avatarFileId || ('/images/artist-' + id + '.jpg'),
    active: a.active !== false
  });
}

/**
 * 注入云端化妆师列表。
 * 空表 / 非数组一律回退默认种子——宁可显示 4 位默认化妆师，
 * 也不能让顾客端出现空白列表（云函数抖一下顾客就没人可约了）。
 * @param {Array} list 云函数 artists.list 返回的数组
 * @returns {Array} 归一化并按 sort 排好的列表
 */
function setArtistCache(list) {
  const src = (Array.isArray(list) && list.length) ? list : DEFAULT_ARTISTS;
  artistCache = src.map(normalizeArtist).sort(function (x, y) { return (x.sort || 0) - (y.sort || 0); });
  return artistCache;
}

/**
 * 取化妆师列表。
 * @param {boolean} [includeInactive] 含已停用（只有店长视角要传；顾客端不要传）
 */
function getArtists(includeInactive) {
  if (!artistCache) setArtistCache(null);
  return includeInactive ? artistCache : artistCache.filter(function (a) { return a.active !== false; });
}

/** 仅供测试重置模块缓存——生产代码不要调用 */
function resetArtistCache() {
  artistCache = null;
}

// ===== 排班存取 =====
//
// storage 是本演示版的唯一持久层，无法直接换成异步 API（换了会引入并发写覆盖）。
// 按团队规范 §1.1 的第一步做「热路径去重」：模块内存缓存 + 写时回写，
// storage 只在**首次读取**和**每次写入**时访问。
// 原实现 getArtistSchedule 每调一次读一次同步 storage，
// booking 页渲染 N 列档期就是 N 次同步读，直接阻塞 JS 线程。
// 依据：微信官方《启动性能优化 - 代码注入优化》§3.2
//       「getStorageSync/setStorageSync 应只用来进行数据的持久化存储，
//         不应用于运行时的数据传递」。
let scheduleCache = null;

/**
 * 取排班缓存；首次访问时从 storage 载入，缺省时用化妆师默认排班补齐并落盘。
 * 惰性初始化——不在 App.onLaunch 同步链上做，避免拖慢启动
 * （官方《代码注入优化》§3：启动生命周期里应尽量减少同步 API 调用）。
 */
function loadScheduleCache() {
  if (scheduleCache) return scheduleCache;
  const stored = wx.getStorageSync(SCHEDULE_KEY);
  scheduleCache = (stored && typeof stored === 'object') ? stored : {};
  const roster = getArtists(true);
  if (Object.keys(scheduleCache).length < roster.length) {
    roster.forEach(a => { if (!scheduleCache[a.id]) scheduleCache[a.id] = a.schedule || {}; });
    wx.setStorageSync(SCHEDULE_KEY, scheduleCache);
  }
  return scheduleCache;
}

function initScheduleCache() {
  loadScheduleCache();
}

function getArtistSchedule(artistId) {
  const cache = loadScheduleCache();
  if (cache[artistId]) return cache[artistId];
  const artist = getArtists(true).find(a => a.id === artistId);
  return (artist && artist.schedule) ? artist.schedule : {};
}

function saveArtistSchedule(artistId, schedule) {
  const cache = loadScheduleCache();
  cache[artistId] = schedule;
  wx.setStorageSync(SCHEDULE_KEY, cache);
}

/**
 * 注入云端排班（云模式：schedules 云函数拉回来后调用）。
 * 之后 getArtistSchedule 走内存，不再读 storage——云模式下 storage 不是权威源。
 * @param {Object} map { artistId: { '0'..'6': [时段] } }
 */
function setScheduleCache(map) {
  scheduleCache = {};
  getArtists(true).forEach(a => {
    // a.schedule 可能不存在（云端新增的化妆师没有这个字段），兜 {} —— 空排班 = 一格不开
    scheduleCache[a.id] = (map && map[a.id] && Object.keys(map[a.id]).length) ? map[a.id] : (a.schedule || {});
  });
  return scheduleCache;
}

/** 仅供测试重置模块缓存——生产代码不要调用 */
function resetScheduleCache() {
  scheduleCache = null;
}

// ===== 工具方法 =====

// 获取某化妆师某天可用起始时段（排除已被占用的）
// artistSchedule: 当天排班时段数组；bookedSlots: 当天已被占用的时段数组；slotCount: 服务占用格数
function getAvailableSlots(artistSchedule, bookedSlots, slotCount) {
  if (!artistSchedule || artistSchedule.length === 0) return [];
  const n = Math.max(1, slotCount || 1);
  const booked = bookedSlots || [];
  const result = [];
  // 连续性必须按「绝对时钟」判断，不能按排班数组下标：
  // 排班 ['09:00','10:00','14:00','15:00'] 时，下标相邻的 10:00 与 14:00 并不连续，
  // 按下标判断会让 2 格服务从 10:00 排到 12:00，跨进 11:00~13:00 的休息时段。
  artistSchedule.forEach(function (start) {
    const startIdx = SLOT_ALL.indexOf(start);
    if (startIdx < 0) return;
    if (startIdx + n > SLOT_ALL.length) return;   // 尾部放不下，不可作为起始格
    for (let j = 0; j < n; j++) {
      const slot = SLOT_ALL[startIdx + j];
      if (artistSchedule.indexOf(slot) < 0) return;  // 该格不在当天排班内（休息）
      if (booked.indexOf(slot) >= 0) return;         // 该格已被占用
    }
    result.push(start);
  });
  return result;
}

// 格式化时长（分钟 → 显示文案）
function formatDuration(minutes) {
  if (minutes < 60) return minutes + '分钟';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? h + '小时' + m + '分' : h + '小时';
}

// 根据起始时段 + 占格数计算结束时间（09:00 + 1 格 = 10:00）
/**
 * 当天已经过去的时段（只对「今天」有意义）
 * @param {Array<string>} daySchedule 当天排班内的时段，如 ['09:00','10:00']
 * @param {Date} now 当前时间
 * @returns {Array<string>} 起始时刻已过（含正好等于当前时刻）的时段
 */
function getPassedSlots(daySchedule, now) {
  if (!daySchedule || daySchedule.length === 0) return [];
  const cur = now || new Date();
  const nowMinutes = cur.getHours() * MINUTES_PER_HOUR + cur.getMinutes();
  // 必须按 HH:MM 解析：原实现用 parseInt('09:30') 只取到小时，半点格会判错
  return daySchedule.filter(function (t) {
    return slotToMinutes(t) <= nowMinutes;
  });
}

/**
 * 某化妆师某天已被占用的时段（含已占用的连续格）
 * 收拢自 booking.js 与 schedule.js 两处重复实现——规则改动只需改这一处。
 * @param {Array} bookings 全部订单
 * @param {number} artistId
 * @param {string} date 'YYYY-MM-DD'
 * @returns {Array<string>} 被占用的时段
 */
function getBookedSlots(bookings, artistId, date) {
  const out = [];
  (bookings || []).forEach(function (b) {
    if (b.artistId !== artistId || b.date !== date) return;
    if (b.status === 'cancelled') return;   // 已取消不占档期
    const startIdx = SLOT_ALL.indexOf(b.startTime);
    if (startIdx < 0) return;
    // totalSlotCount 是多项目订单的总占格数；旧订单（单项目结构）回落到 service.slotCount。
    // 订单存在用户手机本地，改结构不能把已有订单读坏。
    const n = b.totalSlotCount || (b.service && b.service.slotCount) || 1;
    for (let i = 0; i < n; i++) {
      if (startIdx + i < SLOT_ALL.length) out.push(SLOT_ALL[startIdx + i]);
    }
  });
  return out;
}

/**
 * 构建「化妆师 × 时间」档期网格（PRD 3.6.2）
 * 纵轴时间、横轴化妆师，一屏看清谁在什么时间有空。
 * @param {Object} p
 *   p.artists     化妆师列表（决定列顺序）
 *   p.schedules   { artistId: { weekday: [slots] } }
 *   p.bookings    全部订单
 *   p.date        'YYYY-MM-DD'
 *   p.slotCount   本单需要的连续格数
 *   p.now         当前时间（判断今天已过时段）
 *   p.isToday     所选日期是否今天
 * @returns {Object} { slots, columns, rows }
 *   columns[i] = { artistId, name, avatar, avatarColor, isBoss, cells: {slot: state} }
 *   state: ok 可约 / booked 已约 / rest 休息 / passed 已过 / nofit 容纳不下
 *   rows[i]    = { time, okCount, okArtistIds }
 */
function buildDayGrid(p) {
  const artists = p.artists || [];
  const schedules = p.schedules || {};
  // 🔴 占用按**真实时长**算（2026-09-20「任意分钟」）。老调用方只传 slotCount 时
  //    回退到 slotCount×30，保证既有用例与历史行为不变。
  const durationMin = Number(p.durationMin) > 0
    ? Number(p.durationMin)
    : Math.max(1, p.slotCount || 1) * SLOT_MINUTES;
  const weekday = new Date(String(p.date).replace(/-/g, '/')).getDay();
  const passed = p.isToday ? getPassedSlots(START_ALL, p.now) : [];
  const dayEnd = SLOT_END_HOUR * MINUTES_PER_HOUR;

  const columns = artists.map(function (a) {
    const daySlots = ((schedules[a.id] || {})[weekday] || []).slice();
    const schedRanges = scheduleRangesOf(daySlots);
    const busy = bookedRangesOf(p.bookings, a.id, p.date);
    const cells = {};
    START_ALL.forEach(function (t) {
      const s = slotToMinutes(t);
      const e = s + durationMin;
      // 本时刻不在排班内 → 休息
      if (!(schedRanges.some(function (r) { return r.s <= s && s < r.e; }))) { cells[t] = 'rest'; return; }
      // 本时刻已被别的单压住 → 已约
      if (busy.some(function (r) { return r.s <= s && s < r.e; })) { cells[t] = 'booked'; return; }
      if (passed.indexOf(t) >= 0) { cells[t] = 'passed'; return; }
      // 本时刻空闲，还要看**整段时长**排不排得下：
      // 排班要盖满、不能压到别的单、不能跨过 24:00
      const fit = e <= dayEnd && rangesCover(schedRanges, s, e) && !rangesOverlap(busy, s, e);
      cells[t] = fit ? 'ok' : 'nofit';
    });
    return {
      artistId: a.id, name: a.name,
      avatar: a.avatar || '',
      // 头像底色：仓内 artist-card / index / schedule 三处都用 avatarColor 作背景，网格保持一致
      avatarColor: a.avatarColor || '',
      avatarImage: a.avatarImage || '',
      isBoss: !!a.isBoss,
      cells: cells
    };
  });

  const rows = START_ALL.map(function (t) {
    const okIds = columns.filter(function (c) { return c.cells[t] === 'ok'; }).map(function (c) { return c.artistId; });
    return { time: t, okCount: okIds.length, okArtistIds: okIds };
  });

  return { slots: START_ALL.slice(), columns: columns, rows: rows };
}

/**
 * 「该时间任意化妆师」的分配（PRD 5.2）
 * 在候选人中选当日已接单量最少的一位；并列时取当前在职名单里靠前的。
 */
function pickLeastLoadedArtist(bookings, date, candidateIds, artistList) {
  const ids = candidateIds || [];
  if (ids.length === 0) return null;
  const order = (artistList || getArtists()).map(function (a) { return a.id; });
  const load = {};
  ids.forEach(function (id) { load[id] = 0; });
  (bookings || []).forEach(function (b) {
    if (b.date !== date || b.status === 'cancelled') return;
    if (load[b.artistId] === undefined) return;
    load[b.artistId] += 1;
  });
  let best = null;
  ids.slice().sort(function (x, y) { return order.indexOf(x) - order.indexOf(y); })
     .forEach(function (id) { if (best === null || load[id] < load[best]) best = id; });
  return best;
}

/** 开工时刻 + 真实时长（分钟）→ 结束时刻。「任意分钟」下一律用它，别再用格数算 */
function calcEndTimeByMinutes(startTime, durationMin) {
  const startMinutes = slotToMinutes(startTime);
  if (isNaN(startMinutes)) return startTime;
  return minutesToSlot(startMinutes + Math.max(1, Number(durationMin) || SLOT_MINUTES));
}

function calcEndTime(startTime, n) {
  // 按分钟推算：支持 30 分钟格与半点起始，末格 23:30 + 1 格 = 24:00
  const startMinutes = slotToMinutes(startTime);
  if (isNaN(startMinutes)) return startTime;
  return minutesToSlot(startMinutes + Math.max(1, n || 1) * SLOT_MINUTES);
}


// ── 上下架（默认配置在 data/service-catalog.js，上云后以云集合 services 的 enabled 为准）──
// DEFAULT_SERVICES / categories 是全量表：历史订单要靠它查当时的项目名与价格，不能因为下架就查不到。
// 「顾客能看到、能约的」那一份走 getServices()，浏览面一律用它。
//
// 🔴 分类筛选栏必须跟着**当前**项目算，不能再是启动时算死的常量：
//    老板把某分类最后一个项目下架后，那个分类要立刻从筛选栏消失
//    （点进去空列表是反人类的）。
function getActiveCategories() {
  const live = getServices();
  return categories.filter(function (c) {
    if (c.id === 0) return true;   // 「全部」常在
    return live.some(function (s) { return s.categoryId === c.id; });
  });
}

/** 该项目是否上架（可浏览、可新约）；历史订单展示不受此限 */
function isServiceEnabled(id) { return serviceCatalog.isEnabled(id); }

module.exports = {
  categories,
  getActiveCategories,
  isServiceEnabled,
  DEFAULT_SERVICES,
  setServiceCache,
  getServices,
  resetServiceCache,
  SHOP_NOTES: serviceCatalog.SHOP_NOTES,
  DEFAULT_ARTISTS,
  setArtistCache,
  getArtists,
  resetArtistCache,
  shopInfo,
  SLOT_ALL,
  START_ALL,
  START_STEP_MINUTES,
  calcEndTimeByMinutes,
  scheduleRangesOf,
  bookedRangesOf,
  SLOT_DAWN,
  START_DAWN,
  START_AM,
  START_PM,
  START_EVE,
  SLOT_AM,
  SLOT_PM,
  SLOT_EVE,
  SCHEDULE_KEY,
  initScheduleCache,
  setScheduleCache,
  resetScheduleCache,
  getArtistSchedule,
  saveArtistSchedule,
  getAvailableSlots,
  getPassedSlots,
  getBookedSlots,
  buildDayGrid,
  pickLeastLoadedArtist,
  formatDuration,
  calcEndTime,
  SLOT_MINUTES,
  NOON_MINUTES,
  EVENING_MINUTES,
  slotToMinutes,
  minutesToSlot,
  slotsFromDuration
};
