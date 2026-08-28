#!/bin/bash
# 覆盖率门槛检查：语句 ≥90%（2026-08-28 用户拍板）
# 用法：./coverage.sh
# c8 装在 scratchpad，没有就先 npm i c8
set -e
C8="${C8_BIN:-$(command -v c8 || echo /private/tmp/claude-502/-Users-felen-wang/b05f0d4c-be99-4148-8857-02bf718a3c9b/scratchpad/cov/node_modules/.bin/c8)}"
if [ ! -x "$C8" ]; then echo "❌ 未找到 c8：npm i -g c8 或设置 C8_BIN"; exit 1; fi
"$C8" --reporter=text --check-coverage --lines 90 --statements 90 \
  --include='app.js' --include='config.js' --include='data/**' --include='utils/**' \
  --include='cloudfunctions/**' --include='pages/**' \
  --exclude='**/.bak*/**' --exclude='test/**' \
  node test/lifecycle-test.js
