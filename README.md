# audio-plugin-pack

社区维护的开放 `.codaplugin` 音频扩展包集合（静态分发 + 可选独立 HTTP 分发器）。

## 目录结构

- `plugins/`：各扩展包源码与清单元数据
- `dist/catalog.json`：标准扩展索引（包含相对路径的 `.codaplugin` 包地址、图标地址与 SHA-256 校验值）
- `dist/packages/*.codaplugin`：已打包的独立扩展包
- `dist/icons/*.png`：各扩展图标
- `dist/index.html`：静态浏览与 `codaomni://hub?url=...` 深链引导页

## 静态 CDN 分发

- 目录：`https://cdn.jsdelivr.net/gh/CICDGO/audio-plugin-pack/dist/catalog.json`
- 页面：`https://cdn.jsdelivr.net/gh/CICDGO/audio-plugin-pack/dist/index.html`

建议使用不带 `@main` 的默认分支地址；jsDelivr 对 `@main` 分支别名的缓存刷新可能晚于默认地址。目录与安装包中的会员档位声明必须保持一致，`npm run verify` 会逐包校验。

## 构建、校验与本地运行

```bash
# 重新打包全部 .codaplugin 与 dist/catalog.json
npm run build

# 运行全平台静态清单、hosts 白名单与沙盒能力契约校验
npm run verify

# 运行全平台实网接口冒烟校验（支持环境变量 CODA_TEST_COOKIE_<PLATFORM> 校验登录态歌单）
npm run verify:live

# 可选：本地启动插件分发与 Apple Music 解码 HTTP 服务（默认 0.0.0.0:47900）
npm start
```

## Apple Music 会员整曲播放（跨客户端）

插件提供「会员整曲 AAC 256K」档位。客户端播放该档位时，插件把当前账号的 `media-user-token` 提交给 Hub 的 `POST /api/itunes/drm/resolve`；Hub 先确认账号订阅有效，再通过 Apple 的 `webPlayback` 获取加密音频、用 Widevine 许可与 CDM 解出内容密钥，最终转封装为普通 M4A，并通过支持 Range 的短期地址返回。Windows、Web、Android、Apple 等客户端只需要安装插件，不需要在客户端安装 Python、ffmpeg 或任何原生解码组件。

整曲能力依赖账号本身的有效订阅：没有订阅会返回 `vip_required`，登录失效或凭据不适用于网页整曲会返回 `login_required`，曲目在账号地区不可用会返回 `track_unavailable`。默认使用订阅账号可用的 AAC 256K 整曲（`aac-legacy`），同时提供 `alac` 扩展 HLS 档位；如果该曲目的扩展 HLS 只提供 FairPlay 许可，会返回 `drm_protected` 并提示改用 AAC 256K，此时需要 wrapper 或等价 FairPlay 许可服务才能输出 ALAC。

### 服务端准备

```bash
# Python 3.10+ 与 Widevine 客户端依赖
python -m pip install -r requirements-apple-drm.txt

# 解密与转封装工具，ffmpeg/ffprobe 需要在 PATH 中
ffmpeg -version
ffprobe -version

# 可选：再跑一遍本地模拟账号/HLS/转封装的集成测试
python scripts/verify_apple_drm_worker.py
```

`server/apple_music_device.wvd` 来自参考项目内置的 Widevine L3 设备数据，仅用于还原其解码链路；生产部署可通过 `APPLE_DRM_WVD_FILE` 指向自有设备文件。`mp4decrypt` 为可选回退，缺少时仍使用 ffmpeg 解密。

```bash
# 本地联调（其他设备访问时换成局域网或公网地址）
export PUBLIC_BASE_URL=http://127.0.0.1:47900
export APPLE_DRM_ORIGIN=http://127.0.0.1:47900
npm start
```

公开部署必须使用 HTTPS，并让 `PUBLIC_BASE_URL` 与 `APPLE_DRM_ORIGIN` 指向客户端可访问的同一地址；反向代理需要保留 `/api/itunes/drm/` 与 `/api/qishui/drm/` 的 POST、Range 与 `Content-Range`，关闭这些路径的缓存并把请求超时调到 120 秒以上。`npm start` 启动时会按当前环境变量重建插件包，把解码服务来源写入 `plugin.json` 的 `hosts` 白名单。

只托管静态目录时，先设置 `APPLE_DRM_ORIGIN`（未设置时若 `PUBLIC_BASE_URL` 是合法 HTTPS 来源会自动采用）再执行 `npm run build`，然后分发 `dist/packages/itunes.codaplugin`。Hub 解码服务仍需单独在线运行。

未配置解码来源时，构建器会自动移除 Apple Music 与汽水音乐的会员档位，并把描述改成“部署 Hub 后可启用”，避免发布包声明了会员能力但包内没有服务地址。GitHub Actions 的构建与校验步骤会读取仓库变量 `APPLE_DRM_ORIGIN` 和 `PUBLIC_BASE_URL`；要发布带会员整曲的静态包，请先在仓库 Variables 配置同一公开来源，用相同环境执行 `npm run build` 并提交更新后的 `dist/` 再推送。

| 变量 | 用途 |
| --- | --- |
| `APPLE_DRM_ORIGIN` | 写入插件的解码服务公开来源；未设置且 `PUBLIC_BASE_URL` 为 HTTPS 时自动采用 |
| `PUBLIC_BASE_URL` | Hub 对外地址，用于生成短期音频流 URL |
| `APPLE_DRM_PYTHON` | Python 可执行文件，默认 `python`（Windows）或 `python3` |
| `APPLE_DRM_WVD_FILE` | 覆盖内置 Widevine 设备文件路径 |
| `APPLE_DRM_FFMPEG`、`APPLE_DRM_MP4DECRYPT` | 覆盖 ffmpeg / mp4decrypt 可执行文件 |
| `APPLE_DRM_CACHE_DIR` | 解码输出临时目录，默认系统临时目录下的 `coda-apple-drm` |
| `APPLE_DRM_TTL_MS` | 短期播放地址有效期，默认 30 分钟 |
| `APPLE_DRM_MAX_BYTES` | 单曲下载与输出上限，默认 80 MB |
| `APPLE_DRM_JOB_TIMEOUT_MS` | 单曲解码超时，默认 90 秒 |
| `APPLE_DRM_DISABLED` | 设为 `1` 可关闭 Hub 解码接口 |

### 登录与使用

启用整曲解码后，插件使用 `media-user-token` 网页会话凭据。支持 `webLoginCookie` 声明的宿主（当前 Coda-Omni Windows NativeLab）会在隔离 WebView2 中打开 Apple 官方登录页，用户登录后仅读取声明的 `media-user-token` 并交给插件校验，不需要手动复制 Cookie；尚未实现该协议的客户端仍会显示手动粘贴入口作为回退。插件不会收集 Apple 账号密码，Hub 也不会把该令牌写入日志或磁盘。

选择「会员整曲 AAC 256K」后，Hub 异步开始解码并立即返回短期播放地址；客户端的音频请求会等待解码完成后按 Range 读取。播放地址默认 30 分钟过期，令牌只存在于内存任务中，过期后自动删除临时文件。

## 汽水音乐会员原声

汽水音乐插件同时保留公开 SEO 试听档位和 `original` 会员原声档位。播放 `original` 时，插件把账号 Cookie（或包含 `cookies`、`iid`、`device_id`、`x_helios`、`x_medusa` 的完整 JSON 凭据）提交给 Hub 的 `POST /api/qishui/drm/resolve`；Hub 请求官方 `track_v2` 与 `PlayInfoList`，下载会员流，提取 `PlayAuth` 中的 Spade key，解密 CENC 样本并输出支持 Range 的 MP3/M4A/FLAC 流。未登录返回 `login_required`，账号无会员返回 `vip_required`。

该链路复用 Apple 整曲的 Hub 来源配置和 Python 环境，额外支持：

| 变量 | 用途 |
| --- | --- |
| `QISHUI_DRM_PYTHON` | 覆盖汽水音乐解码所用 Python，未设置时沿用 `APPLE_DRM_PYTHON` |
| `QISHUI_DRM_CACHE_DIR` | 汽水音乐临时输出目录，默认系统临时目录下的 `coda-soda-drm` |
| `QISHUI_DRM_TTL_MS` | 汽水播放地址有效期，默认 30 分钟 |
| `QISHUI_DRM_DISABLED` | 设为 `1` 关闭汽水会员解码接口 |

服务端依赖仍为 `requirements-apple-drm.txt`（包含 `pywidevine` 所带的 `pycryptodome`）。

## Apple Music 官方播放器兜底

安装更新的插件后，在支持 `profile.playback.webPlayer` 的 Web 客户端重新搜索歌曲或刷新资料库。点曲名旁或底部播放栏的「会员播放」，在 [Apple 官方播放器](https://artists.apple.com/support/1117-apple-music-marketing-tools) 登录有有效订阅的账号，再点播放。若浏览器限制第三方登录或受保护媒体，点「前往 music.apple.com 播放」打开同一曲目。订阅状态和曲目在账号地区的可用性由 Apple 确认。

- 登录资料库后优先使用账号地区。未确认地区时按中国大陆生成播放链接，公开搜索使用港区目录补充结果。个别曲目可能在当地未上架。
- 播放器自行管理登录与播控，关闭后停止播放。插件不会把资料库凭据传给播放器。未启用整曲解码、选择试听档位或旧宿主只使用音频接口时，试听结果始终标记为 `isTrial`。私人上传且没有公开目录编号的曲目不显示会员整曲或官方播放器入口。
- 开发时运行 `npm run build` 后安装 `dist/packages/itunes.codaplugin`，构建器会将目录转换模块合并到单文件入口。
- 上线验收时，用已订阅的测试账号播放一首超过两分钟的可用曲目，确认能超过试听区间并跳到结尾。再验证未订阅账号、跨区不可用曲目、关闭播放器和重新登录。

## 自动化 CI 校验

本仓库已配置 `.github/workflows/verify-plugins.yml`，在每次 Push / PR 以及每日定时巡检时自动执行：

1. **构建与契约门禁**：校验全部 `plugin.json`、`hosts` 白名单覆盖（防止类似 `host-denied` 静默中断登录/接口）、沙盒内实际注册的能力方法完整度、输出全平台对标矩阵，并确保 `dist/` 产物与源码完全同步。
2. **全平台实网冒烟**：自动在隔离沙盒内实测各平台推荐、热搜、搜曲/歌手/专辑/歌单、详情、歌词与评论；如在仓库 Secrets 中配置了 `CODA_TEST_COOKIE_NETEASE` / `CODA_TEST_COOKIE_QQMUSIC` / `CODA_TEST_COOKIE_KUGOU` / `CODA_TEST_COOKIE_BILIBILI` / `CODA_TEST_COOKIE_ITUNES`，还会一并验证登录态资料与云端歌单同步。

## 音源解析对比

当前插件与 musicdl 在搜索、取流、音质、会员权限和回退策略上的逐平台对比见 [music-source-comparison.md](docs/music-source-comparison.md)。

## 免责声明

本仓库扩展包仅供学习交流与开放协议测试使用，插件脚本在用户选择的运行环境中执行。静态分发页面不提供音频流；启用 Apple Music 会员整曲解码后，Hub 仅在内存任务中短暂使用授权令牌向 Apple 申请播放许可并输出临时音频流，不保存令牌。请仅使用本人有效订阅账号，并遵守各服务提供方的用户协议与适用法律法规。
