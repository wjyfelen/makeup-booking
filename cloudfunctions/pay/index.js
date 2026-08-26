// 云函数：微信支付统一下单（押金制：金额为押金）
// 调用方式：wx.cloud.callFunction({ name: 'pay', data: { orderNo, totalFee, body } })
// totalFee 单位：分（1元 = 100分）
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { orderNo, outTradeNo, totalFee, body } = event
  const tradeNo = orderNo || outTradeNo

  if (!tradeNo || !totalFee) {
    return { code: -1, msg: '参数不完整' }
  }

  try {
    const res = await cloud.cloudPay.unifiedOrder({
      body: body || '美妆预约押金',
      outTradeNo: tradeNo,
      spbillCreateIp: '127.0.0.1',
      totalFee, // 单位：分
      envId: cloud.DYNAMIC_CURRENT_ENV,
      functionName: 'payCallback' // 支付结果回调云函数
    })

    // 返回给前端的支付参数（wx.requestPayment 直接使用）
    return { code: 0, payment: res.payment }
  } catch (e) {
    console.error('统一下单失败', e)
    let msg = '下单失败，请稍后重试'
    const err = (e.errMsg || e.message || '') + ''
    if (err.indexOf('商户号') > -1 || err.indexOf('mch') > -1) {
      msg = '未绑定微信支付商户号，请在云开发控制台「设置-全局设置-微信支付」中配置'
    } else if (err) {
      msg = err
    }
    return { code: -1, msg }
  }
}
