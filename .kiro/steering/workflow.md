---
inclusion: always
---

# 开发流程与命令

- 启动：`npm start` 或 `npm run dev`。启动脚本会先删除 `ELECTRON_RUN_AS_NODE`，不要改回直接调用 electron。
- 语法检查：`npm run check`。新增 `.js` 文件时，必须把对应的 `node --check` 加进 `package.json` 的 `check` 脚本。
- 测试：`npm test`，使用 `node --test`。新增测试文件时同步加入 `test` 脚本和 `check` 脚本。
- 提交改动前，`npm run check` 与 `npm test` 必须全部通过。
- 项目目前没有 Git 仓库。做较大改动前先备份，不要执行 `git init`、clone、commit、push，除非用户要求。
- 不要启动、停止或重启用户的 Electron 进程，除非用户要求。

## 不要触碰
- `usage-config.json`：含用户本机配置，不要改动。需要新增配置项时只改 `usage-config.example.json`。
- 用户凭据、第三方内部数据库、原始日志：只读，不修改。
- `.accounting-backups/`、`.cache/`、`.workbuddy/`、`node_modules/`：不要编辑。
- `docs/` 下的审计文档记录已落地的修复，不是方案。修复后需要更新时，写新日期的文件或追加章节。