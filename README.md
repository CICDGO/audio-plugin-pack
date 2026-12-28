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

## Apple Music 会员整曲播放（纯本地解码，v1.4.2）

> **状态说明（2026-12-28 v1.4.2）：Windows 原生包已实网打通 Store 登录态持久化恢复与 ALAC 无损整曲输出；Android arm64-v8a 原生包已带 Store/ALAC 能力交叉编译并校验，待主端通用 dlopen 壳子接通后在真机验收；旧实验 Hub 模式的 ALAC 仍默认暂停。**
>
> - ✅ **会员整曲 AAC 256K（可用）**：由共享纯 Rust 原生核心 `native/apple-core/` 完整承担（`media-user-token` → Apple `webPlayback` → `30:cbcp256` / `34:cbcp64` HLS → 内置 Kotone FairPlay SPC v2 / CKC v1 → 逐样本 `cbc2` 解密 + Faststart M4A 重封装），**零 Python、零 FFmpeg、零 C++ SDK、零 wrapper / 第三方在线解码服务**。
> - ✅ **无损 ALAC（v1.4.2 Windows 已实测；Android arm64 构建通过待真机）**：插件自带 `apple-auth` 原生核心完成 Store 登录（Windows 插件 DLL 自带 Win32 登录窗口；所有平台均可用两步 `store_login_begin` / `store_login_verify` 完成 6 位 2FA），**会话快照只以密文存入 `coda.secrets` 声明的槽位**：Windows 使用当前用户 DPAPI（`coda-dpapi-v1:`），Android/非 Windows 使用 `ring` AES-256-GCM（`coda-aes256gcm-v1:` + 独立密钥槽 `apple_store_session_key_v1`），客户端/插件关闭重开后自动解封并经原生探测恢复，不要求再次登录。ALAC 通过原生核心直写宿主 `coda.native.invokeToBlob` 输出，不经过 Node Hub；**主端 `MAX_SINGLE_BLOB_BYTES` 64 MiB 上限需由主端自行放宽（实测 68,724,270 B）**。
> - ⏸️ **旧实验 Hub 模式**：`server/apple_music_drm.mjs` 的 ALAC 网关在未显式启用 `APPLE_DRM_ENABLE_EXPERIMENTAL_ALAC` 时仍保持 `alacPaused: true`（历史匿名设备注册阻断记录见 `docs/native-apple-core.md` 第 5 节）；它不影响原生插件包 v1.4.2 的新链路。
> - 🔁 **兼容回退**：Node Hub 保留既有 Python worker（`server/apple_music_drm.py` + `server/fairplay_local.py`）用于极少数仅提供 legacy Widevine 流的曲目或未编译 Rust 核心的环境。

### 共享纯 Rust 核心（`native/apple-core`，C ABI v3）

- **默认构建零 C++ 依赖**：`Cargo.toml` 默认 features 为空（`default = []`），仅包含纯 Rust FairPlay Kotone SPC/CKC（`fairplay_license.rs`）、纯 Rust Web AAC 解析器（`web_aac.rs`）、`cbc2` 解密与 Faststart M4A 重封装（`cbc2.rs`）、CBCS/ALAC 媒体引擎（`decrypt.rs`/`remux.rs`/`alac.rs`）与 `ureq` + `rustls`（内置 Mozilla/Apple 根证书）。v1.4.2 起还包含跨平台封存层 `store_seal.rs`（`ring` AES-256-GCM）与 `apple-auth` Store 会话模块（`store_session.rs`），由两个平台的正式原生包显式启用 `--features apple-auth`。
- **C ABI v3 统一导出**（`src/lib.rs`）：
  - `coda_apple_core_version() -> 3`
  - `coda_apple_resolve_web_aac_to_file(track_id, media_user_token, language, output_path, max_bytes, result_json_out)` — 端到端纯本地解析并输出明文 AAC 256K M4A 文件，返回结构化 JSON（不回显或落盘 `media_user_token`）
  - `coda_apple_decrypt_cbc2_to_m4a(...)` — 纯内存 `cbc2` AAC fMP4 解密重封装
  - `coda_apple_decrypt_to_m4a(...)` / `coda_apple_decrypt_fmp4(...)` / `coda_apple_store_playback_proof(...)` / `coda_apple_buffer_free(...)`
- **Windows CLI worker**：`native/apple-core/target/release/coda-apple-core.exe`（JSON-lines stdin/stdout，支持 `info` / `web-aac` / `decrypt-cbc2` / `decrypt` / `decrypt-fmp4` / `proof`）。
- **Android 独立 JNI 库**：`native/apple-core/android/jni/coda_apple_android.c` + `kotlin/CodaAppleNative.kt`（16 KiB 页对齐，支持 `arm64-v8a` / `armeabi-v7a` / `x86_64` 三个 ABI）。

详细架构、验证证据、ALAC 阻断排查记录与许可见 [`docs/native-apple-core.md`](docs/native-apple-core.md) 与 [`native/apple-core/android/README.md`](native/apple-core/android/README.md)；遵循 `Coda-Omni` 纯插件零内置红线的**通用宿主原语（`coda.native` + `coda.media`）与 `.codaplugin` 内随平台打包 `.dll`/`.so` 方案**见 [`docs/plugin-native-host-spec.md`](docs/plugin-native-host-spec.md)。

### Coda-Omni 接入方式

1. **插件订阅（Windows / Android 共用同一个 `itunes v1.4.2` 插件源码与两份平台变体包）**：
   - 使用目录地址的 `itunes.codaplugin`（v1.4.2 纯 JS/通用壳子包，v1.4.1 及不支持 native 的宿主仍可加载它，AAC 256K 与试听预览照常工作；ALAC 在运行时检测到原生能力与登录后才展示）。
   - 支持 `variants` 的新版宿主会按平台选包：`itunes-windows-x86_64.codaplugin`（内含带 Store SDK + DPAPI 的 `itunes_core.dll`，4,088,832 B）或 `itunes-android-arm64-v8a.codaplugin`（内含带 Store SDK + ring AES-GCM 的 16 KiB 对齐 `libitunes_core.so`，4,594,456 B），目录中的 `variants[].url` 统一指向 GitHub Release `v1.4.2` 资产绝对地址。用 `node scripts/build_plugins.mjs --native-dir <stage> --variants-base-url https://github.com/CICDGO/audio-plugin-pack/releases/download/v1.4.2` 重新生成验证后的双平台变体包（需要本地先构建原生库，见下文命令）。
   - 插件清单 `secrets` 白名单仅两项：`apple_store_session_v1`（封存会话）与 `apple_store_session_key_v1`（仅 AES 平台使用的独立密钥）；会话与密钥不会写入普通 `storage`，密码不落盘、不写日志、不回传 JS 持久层。
   - 用户用应用内官方登录窗口完成**一次** `music.apple.com` 登录捕获 `media-user-token` 可同步资料库并播放 AAC 256K 整曲（旧路径不变）。Store ALAC 独立走 `auth@1` 的插件自包含登录：Windows 原生包中 `passwordLogin` 会调用插件 DLL 的 Win32 登录窗口（支持 6 位 2FA）；没有 Win32 窗口的宿主/平台使用两步 `storeLoginBegin` → `storeLoginVerify`（或重复 `passwordLogin` 带 `pendingToken` + 6 位码）。登录后关闭并重开客户端，下次激活自动从 `coda.secrets` 解封恢复，无需再次登录，只要 Apple 会话仍有效。
   - **主端仅是通用壳子**：两端 `Coda-Omni` 无需也不应包含 Apple 表单/登录逻辑或 Apple 专有库；插件侧已实现全部登录 UI/2FA 状态机与加密封存。Android 真机验收还依赖主端后续补齐的通用壳子项（`coda.native` 实际 dlopen 加载器、`invokeToBlob` 放宽 64 MiB 上限、通用登录容器/两步验证输入承接等，见 `docs/plugin-native-host-spec.md` 第四节与交付说明）。
2. **Windows 端接入（推荐进程内零 Node.js 方案，可选 Hub 模式）**：
   - **零 Node.js 进程内接入（推荐）**：构建 `coda_apple_core.dll` / `itunes_core.dll`（`pwsh -NoProfile -File scripts/build_native_windows.ps1 -LibOnly -OutDir <stage>`，v1.4.2 默认开启 `apple-auth`；纯 AAC 旧核心可加 `-PureAac`），将其作为 `.codaplugin` 内的原生库经主端通用 `coda.native` 调用，或直接作为 Rust crate 链接进 `bridge-rs` 复用同一原生核心。端到端免装 Node.js、不访问 `127.0.0.1:47900`。
   - **可选开发/自托管 Hub 模式**：默认静态 CDN 包 `dist/packages/itunes.codaplugin` 不再硬编码 `http://127.0.0.1:47900`。仅在显式配置 `APPLE_DRM_ORIGIN=http://127.0.0.1:47900`（或 HTTPS 来源）并重新构建启动 `node server/hub_server.mjs` 时，插件才回退到外部 Hub 的 `POST /api/itunes/drm/resolve`。
3. **Android 端接入（手机独立运行，无需 PC Hub）**：
   - v1.4.2 **Store/ALAC 仅交付 `arm64-v8a`**：`pwsh -NoProfile -File scripts/build_native_android.ps1 -Abis arm64-v8a -AppleAuth -SkipJni -OutDir <stage>`（需要 NDK r27 API 26 + 现成 arm64 `apple-auth` 静态库）。脚本校验 7 个 `coda_addon_*` / `coda_plugin_*` 导出符号与 4 个 `PT_LOAD` 全部 `0x4000` 对齐，`libitunes_core.so` 内嵌 `ring-aes256gcm-v1` 与 `store_login_begin/verify`、`store_resolve_alac`。`armeabi-v7a` / `x86_64` 只能构建纯 AAC 核心（无预建 SDK 时不要启用 `-AppleAuth`）。
   - 构建产物由打包器写入 `plugin.json` 的 `native.modules.core.targets` 与 `nativeAddons["aarch64-linux-android"]`，宿主按平台选 `variants["android-arm64-v8a"]` 下载校验；旧宿主仍用顶层纯 JS 包。
   - **Android 主端现状（如实标注）**：截至本次交付，主端 Android `PluginNativeBridge` 的 `native_info` 仍返回 `null`、`native_invoke` / `native_invoke_blob` 返回 `native-not-approved`，即尚未实际 `dlopen` 插件自带的 `.so`，因此 Android 侧 Store 登录与 ALAC 实机播放尚不能验收；本仓已完成插件侧全部 JS 状态机（含模拟回归）、Android arm64 `.so` 构建与变体包，等待主端补齐通用加载壳子后再做真机端到端。旧 AAC 256K 的 `coda.apple` / JNI 说明保留于 `native/apple-core/android/README.md`。

### 构建与校验命令

```bash
# 1. 构建并校验全部 10 个插件与回归测试
npm run build
npm run verify

# 2. 原生核心测试与 Windows Store/DPAPI 构建（v1.4.2；不覆盖旧 worker exe）
cargo test --release --offline --manifest-path native/apple-core/Cargo.toml --features apple-auth
cargo test --release --offline --manifest-path native/apple-core/Cargo.toml
pwsh -NoProfile -File scripts/build_native_windows.ps1 -LibOnly -Offline -OutDir 'C:\CodaHubRuntime\coda-apple-native-stage-142\windows-x86_64'

# 3. Android arm64 Store/AES-GCM 原生库（16 KiB 页对齐；其余 ABI 仅纯 AAC）
pwsh -NoProfile -File scripts/build_native_android.ps1 -Abis arm64-v8a -AppleAuth -SkipJni -Offline -OutDir 'C:\CodaHubRuntime\coda-apple-native-stage-142'

# 4. 把两个已验证的原生库打成 v1.4.2 平台变体包（指向 GitHub Release 绝对地址），再跑完整校验
node scripts/build_plugins.mjs --native-dir 'C:\CodaHubRuntime\coda-apple-native-stage-142' --variants-base-url 'https://github.com/CICDGO/audio-plugin-pack/releases/download/v1.4.2'
npm run verify
```

### Hub 环境变量

| 变量 | 用途 |
| --- | --- |
| `APPLE_DRM_ORIGIN` | 可选：写入插件的外部 Hub 来源（默认留空，不硬编码 `127.0.0.1:47900`，优先走客户端内置 `coda.apple`） |
| `PUBLIC_BASE_URL` | Hub 对外地址，用于生成短期音频流 URL |
| `APPLE_DRM_NATIVE_WORKER` | 原生 `coda-apple-core` 可执行文件路径，默认 `native/apple-core/target/release/coda-apple-core(.exe)` |
| `APPLE_DRM_PREFER_PYTHON` | 设为 `1` 时强制优先走 Python worker（默认优先纯 Rust 核心） |
| `APPLE_DRM_ENABLE_EXPERIMENTAL_ALAC` | 旧实验 Hub 网关的 ALAC 开关（默认关闭；不影响 v1.4.2 插件自带原生核心的 Store ALAC） |
| `APPLE_DRM_PYTHON` | 可选 Python 回退解释器，默认 `python` / `python3` |
| `APPLE_DRM_WVD_FILE`、`APPLE_DRM_FFMPEG`、`APPLE_DRM_MP4DECRYPT` | 可选：旧 Widevine AAC 回退路径覆盖 |
| `APPLE_FAIRPLAY_CERT_FILE` | 可选：覆盖内置 Apple FairPlay 公开证书包 |
| `APPLE_DRM_CACHE_DIR` | 解码临时输出目录，默认系统临时目录下 `coda-apple-drm` |
| `APPLE_DRM_ACCOUNT_DIR` | 仅实验性 ALAC 模式使用的私有 Store 状态目录 |
| `APPLE_DRM_ADMIN_TOKEN` | 非回环访问管理接口的令牌（≥16 字符） |
| `APPLE_DRM_TTL_MS` | 短期流有效期，默认 30 分钟 |
| `APPLE_DRM_MAX_BYTES` | 单曲下载上限，默认 80 MB |
| `APPLE_DRM_JOB_TIMEOUT_MS` / `APPLE_DRM_ALAC_TIMEOUT_MS` | AAC / ALAC 任务超时，默认 90 s / 240 s |
| `APPLE_DRM_DISABLED` | 设为 `1` 关闭 Apple DRM 接口 |
| `CODA_APPLE_PROXY` | 可选：Rust 原生核心显式代理 URL 或 `direct`；未设置时自动遵循 `ALL_PROXY/HTTPS_PROXY/HTTP_PROXY/NO_PROXY` |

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
