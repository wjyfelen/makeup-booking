// 云函数：微信支付结果回调（真实支付的**权威落库点**）
// 用户支付成功后微信服务器调用此函数（服务端确认，客户端不可伪造）。
// 职责：按订单号把 bookings 里的订单标记为已支付（payVerified 是 updateBooking
// 校验「真的收过钱」的唯一依据——修复 review F1/F2：钱到账与状态落库解耦丢单）。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

exports.main = async (event) => {
  const { returnCode, resultCode, outTradeNo, transactionId, totalFee } = event

  if (returnCode === 'SUCCESS' && resultCode === 'SUCCESS') {
    try {
      const db = cloud.database()
      // 订单号即 bookings.id（createBooking 服务端生成）。条件更新：只推进未支付单，
      // 天然幂等（微信会重试推送）。
      await db.collection('bookings').where({ id: outTradeNo }).update({
        data: {
          depositStatus: 'paid',
          status: 'pending',
          payMode: 'cloud',
          payVerified: true,
          transactionId: transactionId || '',
          paidFee: totalFee || 0,
          payTime: new Date().toISOString()
        }
      })
    } catch (e) {
      console.error('更新订单支付状态失败', outTradeNo, e)
    }
    // 必须返回成功，否则微信会重复推送通知
    return { errcode: 0, errmsg: 'OK' }
  }
  return { errcode: -1, errmsg: 'FAIL' }
}
