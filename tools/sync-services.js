#!/usr/bin/env node
// tools/sync-services.js —— 由 data/mock.js + data/service-catalog.js 生成云端价目表
//
// 为什么要这个脚本：云函数按自己那份 services-data.js 计价（不信任端上传参），
// 所以改价 / 上下架必须两边同步。原来靠注释提醒「记得两处改」，靠不住 ——
// 现在客户端是唯一真源，云端那份一律生成出来，不手改。
//
//   用法：node tools/sync-services.js        （或 node tools/sync-services.js）
//        node tools/sync-services.js --check （只校验是否已同步，不写文件；CI/单测用）

const fs = require('fs');
const path = require('path');

const mock = require('../data/mock.js');
const OUT = path.join(__dirname, '..', 'cloudfunctions', 'createBooking', 'services-data.js');

// 服务端只需要计价字段 + 上架标记；enabled=false 的项目保留在表里，
// 这样历史订单仍能按 id 查到当时的名称与价格，只是不允许新下单。
const table = mock.DEFAULT_SERVICES.map((s) => ({
  id: s.id,
  name: s.name,
  price: s.price,
  duration: s.duration,
  slotCount: s.slotCount,
  enabled: mock.isServiceEnabled(s.id)
}));

const header = [
  '// 服务端价目表快照 —— 由 tools/sync-services.js 从 data/mock.js + data/service-catalog.js 生成。',
  '// 🔴 不要手改本文件：改价改 data/mock.js，上下架改 data/service-catalog.js，然后跑',
  '//        node tools/sync-services.js',
  '//    一致性由 test/lifecycle-test.js「云函数价目表与客户端一致」断言守着。',
  '// enabled=false 表示已下架：仍留在表里供历史订单查名字与价格，但服务端拒绝新下单。',
  'module.exports = '
].join('\n');

const content = header + JSON.stringify(table, null, 2) + '\n';

if (process.argv.indexOf('--check') >= 0) {
  const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
  if (cur === content) { console.log('✅ 云端价目表已同步（' + table.filter(t => t.enabled).length + ' 项上架 / 共 ' + table.length + ' 项）'); process.exit(0); }
  console.error('❌ 云端价目表与客户端不同步，请跑：node tools/sync-services.js');
  process.exit(1);
}

fs.writeFileSync(OUT, content);
console.log('✅ 已生成 ' + path.relative(path.join(__dirname, '..'), OUT));
console.log('   上架 ' + table.filter(t => t.enabled).length + ' 项，下架 ' + table.filter(t => !t.enabled).length + ' 项，共 ' + table.length + ' 项');
console.log('   ⚠️ 云函数改了要重新部署 createBooking 才生效');
