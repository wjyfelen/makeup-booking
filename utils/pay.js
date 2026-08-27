// utils/pay.js - 支付工具（真实支付 / 模拟支付 双模式）
// 配置 config.js 中 useCloudPay: true 后走真实微信支付；否则走模拟支付（本地直接成功）
const config = require('../config.js');
const util = require('./util.js');

/**
 * 发起支付
 * @param {Object} order 订单对象（含 id 订单号、serviceName、servicePrice）
 * @returns {Promise<{mock: boolean}>} 支付成功时 resolve
 */
/**
 * 解析当前支付模式（全局唯一入口，app.getPayMode() 也走这里）
 * 'cloud'    真实微信支付：config.useCloudPay = true 或 config.payMode = 'cloud'
 * 'simulate' 模拟支付（默认）
 */
function resolveMode() {
  if (config.useCloudPay === true || config.payMode === 'cloud') return 'cloud';
  return 'simulate';
}

function payForOrder(order) {
  return resolveMode() === 'cloud' ? cloudPay(order) : mockPay(order);
}

// ---------- 模拟支付（未接入真实支付前，方便先跑通完整流程） ----------
function mockPay(order) {
  return new Promise((resolve) => {
    util.showLoading('拉起支付中...');
    setTimeout(() => {
      util.hideLoading();
      resolve({ mock: true });
    }, 300);   // 模拟支付不做长转圈，300ms 示意即可
  });
}

// ---------- 真实支付（微信云开发） ----------
function cloudPay(order) {
  return new Promise((resolve, reject) => {
    // 定金制：支付金额 = 定金（order.payAmount / order.deposit），不是服务全款
    const payAmount = Number(order.payAmount || order.deposit || 0);
    const totalFee = Math.round(payAmount * 100); // 元 → 分
    util.showLoading('下单中...');

    wx.cloud.callFunction({
      name: 'pay',
      data: {
        orderNo: order.id,
        totalFee,
        subMchId: config.mchId || '',
        body: `美妆预约-${order.serviceName || '服务'}（定金）`
      },
      success: (res) => {
        util.hideLoading();
        const result = res.result || {};
        if (result.code !== 0 || !result.payment) {
          reject(new Error(result.msg || '下单失败，请稍后重试'));
          return;
        }
        // 拉起微信支付收银台
        wx.requestPayment({
          timeStamp: result.payment.timeStamp,
          nonceStr: result.payment.nonceStr,
          package: result.payment.package,
          signType: result.payment.signType || 'MD5',
          paySign: result.payment.paySign,
          success: () => resolve({ mock: false }),
          fail: (err) => {
            const msg = (err.errMsg || '') + '';
            if (msg.indexOf('cancel') > -1) {
              reject(new Error('已取消支付'));
            } else {
              reject(new Error('支付失败，请重试'));
            }
          }
        });
      },
      fail: () => {
        util.hideLoading();
        reject(new Error('网络异常，请稍后重试'));
      }
    });
  });
}

module.exports = { payForOrder: payForOrder, resolveMode: resolveMode };
