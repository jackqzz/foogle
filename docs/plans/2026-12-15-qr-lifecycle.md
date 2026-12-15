# QR 生命周期 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 给扫码人明确的进度、可控的等待上限和可回溯的结果。

**Architecture:** 服务端维护换码时间和会话归属，在现有任务内限制等待时间。两个页面共用同一组件，以服务器时间和本地经过时间更新状态。

**Tech Stack:** Node.js、原生 DOM、Playwright、node:test。

### 1. 等待与记账

1. 在 `scripts/test-qr-lifecycle.js` 使用临时数据和模拟时钟，断言换码不生成临时会话、重试一次、超时终止和取消后不再发布结果。
2. 运行 `node --test scripts/test-qr-lifecycle.js`，确认原行为失败。
3. 在 `src/qr-delivery.js`、`src/store.js`、`src/runner.js` 和 `src/server.js` 增加计时、终止、换码互斥和技术异常记账。到期条件为 `now >= mtime + 300000`，只在等扫码时应用。
4. 重跑测试及 `scripts/test-qr-queue-roles.js`，通过后提交。

### 2. 卡片与报表

1. 在 `scripts/test-qr-cards.js` 和 `scripts/test-qr-report.js` 通过离线浏览器覆盖两页、筛选、折叠、过期和结果保留。
2. 运行 `node --test scripts/test-qr-cards.js scripts/test-qr-report.js`，确认新增断言失败。
3. 在 `src/qr-queue.html`、`src/qr-report.html`、`src/server.js`、`public/qr-queue.js` 和 `public/qr-queue.css` 实现共用组件、阶段显示与历史视图。
4. 重跑测试并检查窄屏、深色和亮色，提交界面改动。

### 3. 回归与发布

运行 `node --test scripts/test-qr-{cards,lifecycle,report,daily,queue-roles,verdict}.js` 和 `git diff --check`。验证账号归属、跨天计数和原有扫码判定，核对服务是否空闲再安排发布。
