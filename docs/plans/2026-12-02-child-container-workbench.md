# 子号容器分步工作台 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 分开登录和 Cloud Shell，并在母号详情内提供按所选子号串行运行的入口。

**Architecture:** 后端 Runner 同时保护账号和浏览器容器。专用批量路由验证本母号的子号，复用现有任务队列、去重与 SSE。批量浏览器操作只走 Google 官方页面，人工确认清晰标注，失败关闭任务而非容器。

**Tech Stack:** 原生 Node.js ESM、现有浏览器上下文和零构建面板、离线 node:test。

---

1. 在 `scripts/test-container-workbench.js` 用临时 `DATA_DIR`、受控 Promise 和假浏览器测试无自动串联、同容器 FIFO、不同容器可并行、失败释放锁、输入验证及任务等待/复核。先执行 `node --test scripts/test-container-workbench.js` 观察红灯。
2. 修改 `src/runner.js`，移除登录后的提交；在 `pump()` 保护实际容器（含母号的 childenv 操作）。新增 `src/container-workbench.js`：限定登录及 Shell 两种操作，控制官方页面和人工步骤，既不购买手机号也不提交密码。在调用时再次验证母号归属。
3. `src/server.js` 加入容器作用域的提交及人工确认端点；`public/app.js` 的母号子号列表使用完整而非筛选后的数据，选择与首页隔离，提供单选、全选、提交、确认与跳过。更新项目运行说明。
4. 跑 `node --test scripts/test-container-workbench.js` 及相关离线基线，验证 `node --check`，不操作真实账户、不访问接码平台。本目录没有 Git 元数据，不创建提交。
