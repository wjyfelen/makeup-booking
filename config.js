// config.js - 全局配置（严格按 PRD v1.1 押金制）
// 微信支付正式接入时，只需要修改这个文件即可
module.exports = {
  // 1. 支付模式（PRD 3.9，二选一，小写）
  //   'simulate' = 模拟支付（默认，无需资质即可跑通全流程，点击支付即成功，退款同样模拟到账）
  //   'cloud'    = 真实微信支付（需要：云开发环境 + 绑定微信支付商户号 + 部署云函数）
  payMode: 'simulate',

  // 2. 微信云开发环境ID（仅 payMode='cloud' 时需要）
  cloudEnv: '',

  // 3. 微信支付商户号（mchid）
  mchId: '',

  // 4. 上线切换开关（PRD 3.9：开通微信支付商户号后改 1 个开关即切换真实收款）
  useCloudPay: false,

  // 5. 押金与退款规则（PRD 5.3 / 5.4）
  deposit: {
    amount: 50,               // 押金金额（元），固定 ¥50，服务尾款到店付
    cancelDeadlineHours: 2    // 距预约开始不足 N 小时取消，押金不退；≥N 小时全额退（边界含等于：恰好 N 小时视为可退）
  },

  // 6. 预约规则（PRD 5.2）
  booking: {
    futureDays: 14,           // 可预约未来 N 天
    unpaidExpireMinutes: 15   // 待支付订单锁定时长（分钟），超时自动取消并释放档期
  },

  // 7. 营业时间（PRD 5.1：09:00~20:00 共 12 个整点时段）
  businessHours: {
    start: '09:00',
    end: '20:00'
  }
};
