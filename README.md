# audio-plugin-pack

社区维护的开放 `.codaplugin` 音频扩展包集合（静态分发 + 可选独立 HTTP 分发器）。

## 目录结构

- `plugins/`：各扩展包源码与清单元数据
- `dist/catalog.json`：标准扩展索引（包含相对路径的 `.codaplugin` 包地址、图标地址与 SHA-256 校验值）
- `dist/packages/*.codaplugin`：已打包的独立扩展包
- `dist/icons/*.png`：各扩展图标
- `dist/index.html`：静态浏览与 `codaomni://hub?url=...` 深链引导页

## 构建与本地运行

```bash
# 重新打包全部 .codaplugin 与 dist/catalog.json
npm run build

# 可选：本地启动轻量静态 HTTP 服务（默认 0.0.0.0:47900）
npm start
```

## 免责声明

本仓库扩展包仅供学习交流与开放协议测试使用，所有脚本均在用户设备本地沙盒运行，不提供音频流代理，也不接触或留存任何用户账号凭据。请严格遵守各服务提供方的用户协议与适用法律法规。
