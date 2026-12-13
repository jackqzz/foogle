# 付款资料关闭核对实施计划

目标是让任务列表准确说明流程停在哪里，避免误点击及误报成功。使用 Node、Playwright 和现有任务状态。

1. 在 `scripts/test-payments-review.js` 用本地路由模拟确认、重验证、无响应和受限页面。运行 `node --test scripts/test-payments-review.js` 确认原实现会漏判。
2. 在 `src/google/payments.js` 限定入口和观察范围，记录脱敏时序并在结束时解除监听。用独立读取的设置页核对结果。重复运行上述测试，检查无请求数据泄露、无误提交。
3. 在 `src/runner.js` 让独立动作及组合任务显示待核对原因。验证 `node scripts/test-chain-plan.js`、语法和文件差异，核对服务器版本后同步。只有无活动任务和窗口时才能按项目脚本重启。
