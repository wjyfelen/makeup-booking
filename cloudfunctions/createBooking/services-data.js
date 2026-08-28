// 服务端价目表快照 —— 由 tools/sync-services.js 从 data/mock.js + data/service-catalog.js 生成。
// 🔴 不要手改本文件：改价改 data/mock.js，上下架改 data/service-catalog.js，然后跑
//        node tools/sync-services.js
//    一致性由 test/lifecycle-test.js「云函数价目表与客户端一致」断言守着。
// enabled=false 表示已下架：仍留在表里供历史订单查名字与价格，但服务端拒绝新下单。
module.exports = [
  {
    "id": 1,
    "name": "吹干发",
    "price": 10,
    "duration": 30,
    "slotCount": 1,
    "enabled": false
  },
  {
    "id": 2,
    "name": "自带睫毛（1 对）",
    "price": 10,
    "duration": 30,
    "slotCount": 1,
    "enabled": false
  },
  {
    "id": 3,
    "name": "修眉",
    "price": 15,
    "duration": 30,
    "slotCount": 1,
    "enabled": false
  },
  {
    "id": 4,
    "name": "直发 / 男生发型",
    "price": 30,
    "duration": 60,
    "slotCount": 2,
    "enabled": false
  },
  {
    "id": 5,
    "name": "卷发",
    "price": 38,
    "duration": 60,
    "slotCount": 2,
    "enabled": true
  },
  {
    "id": 6,
    "name": "编发 / 盘发",
    "price": 50,
    "duration": 60,
    "slotCount": 2,
    "enabled": true
  },
  {
    "id": 7,
    "name": "男士简妆",
    "price": 68,
    "duration": 30,
    "slotCount": 1,
    "enabled": true
  },
  {
    "id": 8,
    "name": "男生精致妆",
    "price": 88,
    "duration": 60,
    "slotCount": 2,
    "enabled": true
  },
  {
    "id": 9,
    "name": "日常淡妆",
    "price": 88,
    "duration": 60,
    "slotCount": 2,
    "enabled": true
  },
  {
    "id": 10,
    "name": "精致妆",
    "price": 108,
    "duration": 60,
    "slotCount": 2,
    "enabled": true
  },
  {
    "id": 11,
    "name": "淡妆 + 睫毛",
    "price": 108,
    "duration": 60,
    "slotCount": 2,
    "enabled": true
  },
  {
    "id": 12,
    "name": "淡妆 + 拉直 / 卷发",
    "price": 118,
    "duration": 90,
    "slotCount": 3,
    "enabled": true
  },
  {
    "id": 13,
    "name": "淡妆 + 睫毛 + 半披 / 盘发",
    "price": 138,
    "duration": 90,
    "slotCount": 3,
    "enabled": true
  },
  {
    "id": 14,
    "name": "精致妆 + 睫毛",
    "price": 138,
    "duration": 90,
    "slotCount": 3,
    "enabled": true
  },
  {
    "id": 15,
    "name": "精致妆 + 睫毛 + 拉直 / 卷发",
    "price": 158,
    "duration": 120,
    "slotCount": 4,
    "enabled": true
  },
  {
    "id": 16,
    "name": "精致妆 + 睫毛 + 半披 / 盘发",
    "price": 168,
    "duration": 120,
    "slotCount": 4,
    "enabled": true
  },
  {
    "id": 17,
    "name": "私人定制妆",
    "price": 188,
    "duration": 120,
    "slotCount": 4,
    "enabled": true
  },
  {
    "id": 18,
    "name": "个人美妆教学",
    "price": 200,
    "duration": 60,
    "slotCount": 2,
    "enabled": false
  }
]
