# audio-plugin-pack

社区维护的开放 `.codaplugin` 音频扩展包集合（静态分发 + 可选独立 HTTP 分发器）。

## 目录结构

- `plugins/`：各扩展包源码与清单元数据
- `dist/catalog.json`：标准扩展索引（包含相对路径的 `.codaplugin` 包地址、图标地址与 SHA-256 校验值）
- `dist/packages/*.codaplugin`：已打包的独立扩展包
- `dist/icons/*.png`：各扩展图标
- `dist/index.html`：静态浏览与 `codaomni://hub?url=...` 深链引导页

## 构建、校验与本地运行

```bash
# 重新打包全部 .codaplugin 与 dist/catalog.json
npm run build

# 运行全平台静态清单、hosts 白名单与沙盒能力契约校验
npm run verify

# 运行全平台实网接口冒烟校验（支持环境变量 CODA_TEST_COOKIE_<PLATFORM> 校验登录态歌单）
npm run verify:live

# 可选：本地启动轻量静态 HTTP 服务（默认 0.0.0.0:47900）
npm start
```

## 自动化 CI 校验

本仓库已配置 `.github/workflows/verify-plugins.yml`，在每次 Push / PR 以及每日定时巡检时自动执行：

1. **构建与契约门禁**：校验全部 `plugin.json`、`hosts` 白名单覆盖（防止类似 `host-denied` 静默中断登录/接口）、沙盒内实际注册的能力方法完整度、输出全平台对标矩阵，并确保 `dist/` 产物与源码完全同步。
2. **全平台实网冒烟**：自动在隔离沙盒内实测各平台推荐、热搜、搜曲/歌手/专辑/歌单、详情、歌词与评论；如在仓库 Secrets 中配置了 `CODA_TEST_COOKIE_NETEASE` / `CODA_TEST_COOKIE_QQMUSIC` / `CODA_TEST_COOKIE_KUGOU` / `CODA_TEST_COOKIE_BILIBILI` / `CODA_TEST_COOKIE_ITUNES`，还会一并验证登录态资料与云端歌单同步。

## 免责声明

本仓库扩展包仅供学习交流与开放协议测试使用，所有脚本均在用户设备本地沙盒运行，不提供音频流代理，也不接触或留存任何用户账号凭据。请严格遵守各服务提供方的用户协议与适用法律法规。
