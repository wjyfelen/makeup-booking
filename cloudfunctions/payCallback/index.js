// 云函数：微信支付结果回调
// 用户支付成功后，微信服务器会调用此云函数（防篡改的服务端确认）
// 职责：把订单标记为已支付（云端对账记录）
//
// 说明：本项目演示阶段订单存在用户本地缓存；生产环境应将订单同步存入
// 云数据库，这里会顺带更新云端订单的支付状态，作为服务端对账依据。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

exports.main = async (event) => {
  const { returnCode, resultCode, outTradeNo, transactionId, totalFee } = event

  // 支付成功
  if (returnCode === 'SUCCESS' && resultCode === 'SUCCESS') {
    try {
      const db = cloud.database()
      await db.collection('orders').where({ orderNo: outTradeNo }).update({
        data: {
          payStatus: 'paid',
          transactionId,
          totalFee,
          payTime: db.serverDate()
        }
      })
    } catch (e) {
      // 云端没有对应订单属正常情况（演示模式订单在本地），不阻断回调
      console.error('更新云端订单失败', e)
    }
    // 必须返回成功，否则微信会重复推送通知
    return { errcode: 0, errmsg: 'OK' }
  }

  // 支付失败
  return { errcode: -1, errmsg: 'FAIL' }
}
