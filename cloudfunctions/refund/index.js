// 云函数：微信支付退款（API v3）
// 调用方式：wx.cloud.callFunction({ name: 'refund', data: { outTradeNo, totalFee, refundFee, refundDesc } })
// 金额单位：分（1元 = 100分）
const cloud = require('wx-server-sdk')
const crypto = require('crypto')
const https = require('https')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

// ===== 商户配置（启用真实退款前必须配置） =====
// 推荐在云函数「环境变量」中配置（密钥不随代码泄露），也可以在下方直接填写：
//   MCH_ID           商户号
//   API_V3_KEY       商户APIv3密钥（支付通知验签用）
//   MCH_SERIAL_NO    商户API证书序列号（商户平台「账户中心-API安全」查看）
//   MCH_PRIVATE_KEY  商户API私钥（apiclient_key.pem 的完整内容，含 -----BEGIN/END----- 行）
const MCH_ID = process.env.MCH_ID || ''
const API_V3_KEY = process.env.API_V3_KEY || ''
const MCH_SERIAL_NO = process.env.MCH_SERIAL_NO || ''
const MCH_PRIVATE_KEY = process.env.MCH_PRIVATE_KEY || ''

// 生成 APIv3 签名请求头
function buildAuth(method, urlPath, bodyStr) {
  const timestamp = Math.floor(Date.now() / 1000)
  const nonce = crypto.randomBytes(16).toString('hex')
  const message = `${method}\n${urlPath}\n${timestamp}\n${nonce}\n${bodyStr}\n`
  const signature = crypto.createSign('RSA-SHA256').update(message).sign(MCH_PRIVATE_KEY, 'base64')
  return `WECHATPAY2-SHA256-RSA2048 mchid="${MCH_ID}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestamp}",serial_no="${MCH_SERIAL_NO}"`
}

// 调用微信支付退款接口
function requestRefund(payload) {
  const urlPath = '/v3/refund/domestic/refunds'
  const bodyStr = JSON.stringify(payload)
  const auth = buildAuth('POST', urlPath, bodyStr)
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.mch.weixin.qq.com',
      path: urlPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: auth,
        'User-Agent': 'wx-miniprogram'
      }
    }, (res) => {
      let data = ''
      res.on('data', (chunk) => { data += chunk })
      res.on('end', () => {
        try {
          const obj = JSON.parse(data)
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(obj)
          } else {
            reject(new Error(obj.message || `退款接口异常(${res.statusCode})`))
          }
        } catch (e) {
          reject(new Error('退款响应解析失败'))
        }
      })
    })
    req.on('error', reject)
    req.write(bodyStr)
    req.end()
  })
}

exports.main = async (event) => {
  const { outTradeNo, totalFee, refundFee, refundDesc } = event

  if (!outTradeNo || !totalFee || !refundFee) {
    return { code: -1, msg: '参数不完整' }
  }
  if (!MCH_ID || !API_V3_KEY || !MCH_SERIAL_NO || !MCH_PRIVATE_KEY) {
    return {
      code: -1,
      msg: '退款云函数未配置商户密钥：请在云函数「配置-环境变量」中设置 MCH_ID / API_V3_KEY / MCH_SERIAL_NO / MCH_PRIVATE_KEY'
    }
  }

  try {
    // 幂等：out_refund_no 必须由订单号确定性推导，不能带时间戳。
    // 原实现用 Date.now()，每次调用都是一笔新的退款单号 —— 网络重试或用户重复点击
    // 会向微信发起多笔退款，而服务端没有任何状态校验可以拦住。
    // 同一 out_refund_no 重复提交时微信按同一笔退款处理，天然幂等。
    const outRefundNo = ('RF' + outTradeNo).slice(0, 60)
    const res = await requestRefund({
      out_trade_no: outTradeNo,
      out_refund_no: outRefundNo,
      amount: {
        refund: refundFee, // 退款金额（分）
        total: totalFee,   // 原订单金额（分）
        currency: 'CNY'
      },
      reason: refundDesc || '预约取消退还押金'
    })
    // 必须看 status，不能因为 HTTP 2xx 就当成功。
    // 微信退款状态：SUCCESS 退款成功 / PROCESSING 退款处理中 / CLOSED 退款关闭 / ABNORMAL 退款异常
    const status = res.status || ''
    if (status === 'SUCCESS') {
      return { code: 0, outRefundNo, status, refundId: res.refund_id }
    }
    if (status === 'PROCESSING') {
      // 已被微信受理，但尚未到账：告知前端「退款中」，不要显示「已退还」
      return { code: 1, outRefundNo, status, refundId: res.refund_id, msg: '退款已提交，微信处理中' }
    }
    console.error('退款未成功', status, res)
    return {
      code: -1,
      outRefundNo,
      status,
      msg: status === 'ABNORMAL' ? '退款异常，请在商户平台人工处理' : ('退款未成功（' + (status || '未知状态') + '）')
    }
  } catch (e) {
    console.error('退款失败', e)
    return { code: -1, msg: (e.message || '退款失败') + '' }
  }
}
