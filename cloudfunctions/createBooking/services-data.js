// 服务端价目表快照 —— 由 data/mock.js services 生成（字段裁剪到计价所需）。
// 🔴 改价必须两处同步：data/mock.js 与本文件。一致性由 test/lifecycle-test.js
// 「云函数价目表与客户端一致」断言守着，不同步测试会挂。
module.exports = [
  {
    "id": 1,
    "name": "吹干发",
    "price": 10,
    "duration": 30,
    "slotCount": 1
  },
  {
    "id": 2,
    "name": "自带睫毛（1 对）",
    "price": 10,
    "duration": 30,
    "slotCount": 1
  },
  {
    "id": 3,
    "name": "修眉",
    "price": 15,
    "duration": 30,
    "slotCount": 1
  },
  {
    "id": 4,
    "name": "直发 / 男生发型",
    "price": 30,
    "duration": 60,
    "slotCount": 2
  },
  {
    "id": 5,
    "name": "卷发",
    "price": 38,
    "duration": 60,
    "slotCount": 2
  },
  {
    "id": 6,
    "name": "编发 / 盘发",
    "price": 50,
    "duration": 60,
    "slotCount": 2
  },
  {
    "id": 7,
    "name": "男士简妆",
    "price": 68,
    "duration": 30,
    "slotCount": 1
  },
  {
    "id": 8,
    "name": "男生精致妆",
    "price": 88,
    "duration": 60,
    "slotCount": 2
  },
  {
    "id": 9,
    "name": "日常淡妆",
    "price": 88,
    "duration": 60,
    "slotCount": 2
  },
  {
    "id": 10,
    "name": "精致妆",
    "price": 108,
    "duration": 60,
    "slotCount": 2
  },
  {
    "id": 11,
    "name": "淡妆 + 睫毛",
    "price": 108,
    "duration": 60,
    "slotCount": 2
  },
  {
    "id": 12,
    "name": "淡妆 + 拉直 / 卷发",
    "price": 118,
    "duration": 90,
    "slotCount": 3
  },
  {
    "id": 13,
    "name": "淡妆 + 睫毛 + 半披 / 盘发",
    "price": 138,
    "duration": 90,
    "slotCount": 3
  },
  {
    "id": 14,
    "name": "精致妆 + 睫毛",
    "price": 138,
    "duration": 90,
    "slotCount": 3
  },
  {
    "id": 15,
    "name": "精致妆 + 睫毛 + 拉直 / 卷发",
    "price": 158,
    "duration": 120,
    "slotCount": 4
  },
  {
    "id": 16,
    "name": "精致妆 + 睫毛 + 半披 / 盘发",
    "price": 168,
    "duration": 120,
    "slotCount": 4
  },
  {
    "id": 17,
    "name": "私人定制妆",
    "price": 188,
    "duration": 120,
    "slotCount": 4
  },
  {
    "id": 18,
    "name": "个人美妆教学",
    "price": 200,
    "duration": 60,
    "slotCount": 2
  }
];
