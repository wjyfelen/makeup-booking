// config.js - 全局配置（严格按 PRD v1.1 定金制）
// 微信支付正式接入时，只需要修改这个文件即可
module.exports = {
  // 1. 支付模式（PRD 3.9，二选一，小写）
  //   'simulate' = 模拟支付（默认，无需资质即可跑通全流程，点击支付即成功，退款同样模拟到账）
  //   'cloud'    = 真实微信支付（需要：云开发环境 + 绑定微信支付商户号 + 部署云函数）
  payMode: 'simulate',

  // 1.5 数据模式（上云方案 doc/上云方案.md）
  //   'local' = 演示版：订单/排班存本机 storage，各手机各一份，顾客下单老板看不见
  //   'cloud' = 云数据库：订单走云函数读写，全端同一份数据（需云环境 + 部署云函数）
  dataMode: 'cloud',

  // 2. 微信云开发环境ID（payMode='cloud' 或 dataMode='cloud' 时需要）
  cloudEnv: 'cloud1-d2gv0gbc183b726cb',

  // 3. 微信支付商户号（mchid）
  mchId: '',

  // 4. 上线切换开关（PRD 3.9：开通微信支付商户号后改 1 个开关即切换真实收款）
  useCloudPay: false,

  // 4.5 订阅消息模板 ID（mp.weixin.qq.com「订阅消息」申请后填入；空 = 跳过授权弹窗）
  //   confirm  发给顾客的「预约确认」——下单支付前请求一次授权，正好对应发一条
  //   newOrder 发给店长的「新订单提醒」——老板模式打开订单页时静默请求，攒授权次数
  //             （店长第一次授权时勾选「总是保持以上选择」，之后不再弹窗）
  //   ⚠️ 云函数侧同名模板 ID 配在 updateBooking 的环境变量 TMPL_CONFIRM / TMPL_NEW_ORDER
  subscribeTmpl: {
    confirm: 'DpsmSvotOqW1DjxSQWmdHFfxmT9X6weizkRrSWiwfmw',   // 预约提醒 → 顾客
    newOrder: 'Ty2X-qPczxu2ZuQdhTPKoP7Ga2cGBAkfstnkjNIACw0'   // 新订单提醒 → 店长
  },

  // 5. 定金与退款规则（PRD 5.3 / 5.4）
  // 🔴 2026-09-01 起这两个值只是**兜底默认**：涵涵在「门店管理 → 收费设置」里
  //    按时段配的规则优先（云集合 settings/timeRules），她没配过才用这里的。
  //    分时段配置见 doc/金额与时段规则方案.md、utils/amount.js。
  deposit: {
    amount: 50,               // 定金上限（元）默认值；每段实收 = min(该段定金, 订单合计)
    cancelDeadlineHours: 2    // 距预约开始不足 N 小时取消，定金不退；≥N 小时全额退（边界含等于：恰好 N 小时视为可退）
  },

  // 6. 预约规则（PRD 5.2）
  booking: {
    futureDays: 14,           // 可预约未来 N 天
    // 支付窗口（分钟）：档期只在付款过程中被持有。
    // 正常流程里放弃/失败会**立即**释放（updateBooking action:'abandon'），
    // 这个超时只兜底「付款中断网/闪退」这类没走到放弃逻辑的情况。
    // 2026-08-28 用户拍板「必须交钱才能占用档期」，从 15 分钟收紧到 3 分钟。
    unpaidExpireMinutes: 3,

    // 是否支付即确认。🔴 默认 false —— **店长接单是必经步骤**（2026-08-28 用户确认）：
    // 系统只知道排班表，不知道店长临时有事/不想接这个妆，「已确认」必须由她的真实动作产生。
    // ⚠️ 服务端以云函数环境变量 AUTO_CONFIRM 为准（=1 才开），本项仅供端上文案判断，两处要一致。
    autoConfirm: false
  },

  // 7. 可排时段范围与粒度（00:00~24:00 全时段，30 分钟一格，共 48 格）
  //    末端 24:00 是最后一格（23:30~24:00）的结束时刻，起始格到 23:30。
  //    全时段开放（2026-08-28 拍板）：不设营业时间硬限制，实际可约与否由排班决定。
  businessHours: {
    start: '00:00',
    end: '24:00',
    slotMinutes: 30
  }
};
