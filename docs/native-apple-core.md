# Coda Apple 原生核心（C ABI v3）与 v1.4.2 发布状态（2026-12-28）

本文件记录 `native/apple-core/` 的架构、v1.4.2 的跨平台封存与 Store ALAC 状态、验证证据及面向 `Coda-Omni` 的接入契约。

## 1. 定位与当前状态

- **统一纯本地 AAC 256K 核心（默认启用）**：Windows Hub 与 Android 独立安装包共用同一份纯 Rust 核心 `native/apple-core/`（默认 `default = []`，纯 AAC 路径零 C++ SDK、零 Python、零 FFmpeg、零 wrapper/第三方在线解码服务），实现 `media-user-token` → `webPlayback` → `30:cbcp256`/`34:cbcp64` HLS → 本地 Kotone FairPlay SPC v2 / CKC v1 → 逐样本 `cbc2` 解密 + Faststart M4A 重封装。
- **Store ALAC 与持久会话（v1.4.2，原生插件包启用 `apple-auth`）**：
  - **Windows x64（已实测）**：`itunes_core.dll`（4,088,832 B，仅 --lib 构建，不覆盖旧 Hub worker exe）带 `apple-auth` SDK 与 `store_session.rs`。插件自带 Win32 登录窗口（邮箱/密码/6 位 2FA，由 DLL 自身绘制，密码不写盘、不写日志，退出即清零），也提供无窗口的两步原生操作。**DPAPI**（`CryptProtectData` 当前用户范围，固定应用 entropy，`CRYPTPROTECT_UI_FORBIDDEN`）把 AppleAuth SDK 完整状态封成 `coda-dpapi-v1:<base64>`；插件只把密文写入 `coda.secrets` 白名单槽 `apple_store_session_v1`，重启后由自带原生库解封并做一次无害的真实 Store 探测，成功后自动恢复，不需要重新登录。
  - **Android arm64-v8a / 非 Windows（构建通过，待主端壳子真机验收）**：`libitunes_core.so`（4,594,456 B，ELF64 AArch64，NDK r27 API 26，4 个 `PT_LOAD` 全为 `0x4000` 对齐）链接同一 `apple-auth` SDK 静态库，使用 `ring` **AES-256-GCM** 封存会话：每次随机 12 字节 nonce、16 字节认证标签、固定域分离 AAD，密文 `coda-aes256gcm-v1:<base64(nonce||ciphertext||tag)>`；256-bit 密钥随机生成，以 `coda-aes256gcm-v1-key:<64 hex>` 独立存于第二个白名单槽 `apple_store_session_key_v1`，与密文槽分开，不写普通 storage/日志；解封用独立槽中的密钥并校验标签，篡改/错钥/缺钥均 fail-closed 并清空两槽。无 Win32 弹窗的平台走两步 `store_login_begin` / `store_login_verify`。
  - 原生能力探测（`info` / `capabilities`）返回 `qualities:["aac-256","alac"]`、`alacPaused:false`（仅 `apple-auth` 构建）、`storePersistence`（本平台生效方案）、`storeSealSchemes`、`storeInteractiveLogin`（Windows true / 其他 false）、`storeTwoStepLogin:true` 与 `ops` 列表。`$schema` 无、`store_login_interactive` 在非 Windows 返回 `unsupported_op`。插件 JS 依据能力而非写死 `windows-dpapi-v1` 判断；`store_session_status` 的结果中 `onlineVerified` 只来自真实探测，网络不通时保留密文并返回 `onlineVerified:false`，档位查询不会把未在线验证的会话展示为可用 ALAC。
- **旧实验 Hub 模式的 ALAC 仍默认暂停**：`server/apple_music_drm.mjs` 的 `alacPaused:true` 保持不变（未启用 `APPLE_DRM_ENABLE_EXPERIMENTAL_ALAC` 时，历史匿名设备注册阻断记录见第 5 节）。它不影响 v1.4.2 插件自带原生包的 Store 链路；本仓没有改主端代码。

## 2. 目录结构（v1.4.2 新增标注）

```text
native/apple-core/
  Cargo.toml / Cargo.lock / build.rs                      # 默认纯 Rust；apple-auth 链接 Windows MSVC 或 Android arm64 NDK 静态库
  src/store_seal.rs                                       # 新增：跨平台封存抽象（Windows DPAPI；非 Windows ring AES-256-GCM + 独立密钥槽）
  src/store_session.rs                                    # 重写：session_status、login_begin/login_verify（密封临时凭据挑战）、resolve_alac、seal_existing_snapshot、Win32 自绘登录窗口
  src/apple_auth.rs, store_alac.rs                        # apple-auth 桥与 Store ALAC 解析（未改动核心算法）
  src/web_aac.rs, cbc2.rs, fairplay_license.rs, alac.rs, remux.rs, decrypt.rs, store_playback.rs, main.rs
  src/lib.rs                                              # 双 C ABI v1 导出 + Store 操作分发 + info 能力字段
  android/{jni/coda_apple_android.c,kotlin/CodaAppleNative.kt,README.md}
  fixtures/fps_certbundle.bin
scripts/build_native_windows.ps1                          # 新增 -PureAac/-LibOnly；默认带 apple-auth 构建，-OutDir 同时产出 itunes_core.dll/coda_apple_core.dll
scripts/build_native_android.ps1                          # 新增 -AppleAuth/-AppleAuthLib/-SkipVerify；-AppleAuth 仅 arm64-v8a；校验 7 符号与 16 KiB 对齐
scripts/build_plugins.mjs                                 # 静态 ALAC 说明改为需 Store 登录；--native-dir 生成双平台变体与 nativeAddons/SHA
plugins/itunes/main.js, plugin.json                       # v1.4.2 跨平台封存/密钥槽/两步登录/自动恢复/invokeToBlob ALAC
scripts/verify_apple_store_v142.mjs                       # 新增：Windows/Android 两种封存模拟、重启自动恢复、两步登录、老宿主兼容回归
scripts/verify_apple_drm.mjs                              # 更新到 v1.4.2 断言；旧实验结果仍保留
```

## 3. 验证证据清单（v1.4.2 最终构建）

| 项目 | 验证方式与结果 | 结论 |
| --- | --- | --- |
| 原生单测（`--features apple-auth`） | `cargo test --release --offline --features apple-auth`：lib **39 passed**、bin 1 passed。含 `store_seal::aes_gcm_roundtrip_uses_unique_nonces_and_prefix`、`aes_gcm_rejects_tamper_wrong_key_and_malformed_envelopes`、`dpapi_roundtrip_and_tamper_rejection`、`sealed_envelope_is_not_plaintext_and_roundtrips_state`、`pending_challenge_is_encrypted_and_wrong_type_rejected`、输入校验不回显凭据 | 通过 |
| 原生单测（默认纯 AAC） | `cargo test --release --offline`：27 passed、0 failed（`ring` 已加入依赖，纯 AAC 默认包不链接 C++ SDK）；需把 `TEMP/TMP` 指向可写目录（受完整性限制的系统 temp 会写到 workspace 可写目录） | 通过 |
| Windows 真实会话跨进程恢复 | 用最终 `itunes_core.dll` 经 ctypes `coda_plugin_call`：`info` → `storePersistence=windows-dpapi-v1`, `storeInteractiveLogin=true`, `storeTwoStepLogin=true`, `alacPaused=false`；载入保留的旧快照封存的 17,646 字符 `coda-dpapi-v1:` 密文，独立进程 `store_session_status(probe:true)` → `loggedIn=true, onlineVerified=true, storefront=143465-2,31`（约 1.37 s），输出刷新密文仍 17,646 字符且不含明文/密码 | 通过 |
| Windows v1.4.2 ALAC 真实输出 | 同一最终 DLL `store_resolve_alac(trackId=6771326787, outputPath=<私有测试目录>/alac-6771326787-v142.m4a)` → `rc=0, ok=true, quality=alac, codec=alac, bytes=68724270, relativePath=alac-6771326787-v142.m4a, title=太阳之子`，耗时约 8.9 s；输出文件与 v1.4.1 真实文件 **SHA-256 相同**（`4f76fdc1…f367f8a`，68,724,270 B）；`ffprobe`：ALAC 48 kHz stereo 24-bit、297.371042 s、3485 帧、1,848,079 bps；`ffmpeg -v error -xerror` 全曲解码退出 0，`volumedetect` mean -9.6 dB / max -0.6 dB；文件头 `ftypM4A`；返回 JSON 不含密码/明文快照 | 通过（实测会话来自用户已登录测试窗口，未改动原窗口/原 Hub） |
| Android arm64 Store `.so` 构建 | `scripts/build_native_android.ps1 -Abis arm64-v8a -AppleAuth -SkipJni`：NDK r27 API 26，链接 `libapple_auth_sdk.a` + `libplist.a` + `libmbedx509.a` + `libmbedcrypto.a` + `libmbedtls.a` + NDK `libc++_static.a`/`libc++abi.a`；`llvm-readelf -l` 4 个 `PT_LOAD` align=`0x4000`；`llvm-nm -D` 导出 `coda_addon_abi_version/info/invoke/free` 与 `coda_plugin_abi_version/call/buffer_free`；`.rodata` 含 `store_resolve_alac`、`store_login_begin`、`store_login_verify`、`ring-aes256gcm-v1` | 交叉编译通过；**未在 Android 真机运行**（主端 `PluginNativeBridge` `native_info=null`、`invoke/invoke_blob=native-not-approved`，缺通用 dlopen 壳子） |
| 插件跨平台回归 | `node scripts/verify_apple_store_v142.mjs`：模拟 Windows DPAPI 与 Android AES 两种 `coda.secrets` 双槽；`info` 能力探测；无会话不展示 ALAC/显式 `login_required`；begin 成功或 2FA challenge；错误密码/错误码；两步 `storeLoginVerify` 与不带头部 token 的 `passwordLogin` 回退；重启（新 VM、共享 secrets）自动恢复且不重新登录；失效 `login_required` 清两槽；网络错误保留密文不假报在线；logout 清空；跨方案/缺钥/旧宿主 fail-closed；旧 `call`+`publishLocalFile` AAC 路径不变；manifest 版本/权限/secrets | 全部通过 |
| 插件与 Hub 校验 | `npm run verify`：10 个 `.codaplugin` 静态契约/白名单/沙盒能力 + `verify_apple_drm.mjs` + `verify_apple_store_v142.mjs` + 其余平台回归全部 `[OK]`（exit 0） | 全部通过 |
| 双平台变体包 | `node scripts/build_plugins.mjs --native-dir C:\CodaHubRuntime\coda-apple-native-stage-142 --variants-base-url https://github.com/CICDGO/audio-plugin-pack/releases/download/v1.4.2` 后 ZIP 校验：`dist/variants/itunes-windows-x86_64.codaplugin`（2,013,987 B）与 `itunes-android-arm64-v8a.codaplugin`（2,344,005 B），`version=1.4.2`，`secrets` 两项，`nativeAddons`/`native.modules.core.targets` SHA-256 与包内库一致（Windows DLL `feff599d…3090`；Android `.so` `cb54f914…cdbe`），`zipfile.testzip()=None` | 通过 |
| Android AES-GCM 单元测试 | Windows 主机上直接运行跨平台 `store_seal::aes_gcm` 测试（同源代码，条件编译仅在 `open_sealed` 选择当前平台方案），验证随机 nonce 唯一、密文与明文完全不同、认证标签/篡改/错钥/截断拒绝、独立密钥槽前缀（32B 原始密钥→64 hex + 前缀） | 通过（原生算法级；非 Android 平台实际解封，后者在 arm64 `.so` 上只做了导出/构建校验） |
| 旧实验 Hub 模式 / 历史留档 | 未改 `server/apple_music_drm.mjs`；`verify_apple_drm.mjs` 仍验证默认 `alacPaused` 门控与 Range 流；历史 AAC 实网验证与旧匿名注册阻断证据保留在下文 | 保持 |

> 注：`.tmp_ref/` 为 ignored 私有测试目录；本仓没有提交或输出 `store-state.b64`、`sealed-session.v1`、ALAC 文件等私有内容。`dist/` 属构建产物（`dist/variants/` 被 `.gitignore` 忽略；普通 `dist/` 的发布动作按团队惯例另行处理）。

## 4. C ABI v3、通用 C ABI v1 与插件原生操作

原有导出不变：

- `uint32_t coda_apple_core_version(void)` — 返回 `3`
- `int32_t coda_apple_resolve_web_aac_to_file(...)`、`coda_apple_decrypt_cbc2_to_m4a(...)`、`coda_apple_decrypt_to_m4a(...)`、`coda_apple_decrypt_fmp4(...)`、`coda_apple_store_playback_proof(...)`、`void coda_apple_buffer_free(CodaBuffer*)`。
- 通用插件 C ABI v1：`coda_plugin_abi_version` / `coda_plugin_call` / `coda_plugin_buffer_free`，以及 `PLUGIN_PROTOCOL §5` 的 `coda_addon_abi_version` / `coda_addon_info` / `coda_addon_invoke` / `coda_addon_free`。`coda_addon_invoke` 返回的 JSON 顶层为 `{"ok":<payload>}`（成功）或 `{"error":{"code","message"}}`（失败），插件 JS `unwrapNativeReply` 已兼容；`coda_plugin_call` 返回扁平对象。

### 4.1 v1.4.2 原生操作（`apple-auth` 构建的 `dispatch_plugin_op`）

| op | 请求核心字段 | 成功/挑战返回 | 说明 |
| --- | --- | --- | --- |
| `info` / `capabilities` | — | `ok,name,abiVersion,engine,qualities,alacPaused,storePersistence,storeSealSchemes,storeInteractiveLogin,storeTwoStepLogin,ops,methods` | Windows 启用 SDK 时 `qualities` 含 `alac`，`alacPaused:false`；纯 AAC 默认构建 `alacPaused:true`、`storePersistence:"unavailable"` |
| `store_session_status` | `sealedSession`, `probe`（可选）, `sessionKey`（AES 平台） | 有效：`ok:true,loggedIn:true,onlineVerified,storefront,sealedSession,sessionKey(仅AES),storePersistence`；失效：`ok:false,code:"login_required",clearSaved:true` | 只解封并做轻量真实探测；绝不返回明文。Windows 兼容旧 `coda-dpapi-v1:` 快照 |
| `store_login_begin` | `email`, `password`, `sessionKey`（可选，AES 已有密钥） | 直接登录成功：`ok:true,loggedIn:true,sealedSession,sessionKey(仅AES),storefront`；2FA：`ok:true,loggedIn:false,needsTwoFactor:true,pendingSession,sessionKey(仅AES)` | 两步流程步骤 1；`pendingSession` 是原生密封的临时凭据挑战（内部含 email/password+SDK 中断状态），非最终登录态，不回显密码 |
| `store_login_verify` | `pendingSession`, `twoFactor`（6 位）, `sessionKey`（AES 平台） | 成功：`ok:true,loggedIn:true,sealedSession,sessionKey,storefront`；错误码/网络错：`needsTwoFactor:true,pendingSession` 可重试；挑战过期/损坏：`code:"login_required"` | 两步流程步骤 2；6 位格式先校验；解封只在当前原生调用内短暂使用并清零；不需要也不接受插件再次发送密码 |
| `store_login`（旧别名） | 同上一次带凭据字段 | 同 `login` | 兼容保留；插件优先用 begin/verify |
| `store_logout` | — | `ok:true,loggedIn:false,cleared:true`（原生无持久句柄，实际清槽由插件做） | 插件会清两个 secrets 槽 |
| `store_session_import` | `legacySnapshotBase64`, `sessionKey`（可选） | `ok:true,sealedSession,sessionKey,storePersistence` | 将旧明文 SDK base64 快照迁移为当前平台密封；`coda-dpapi-v1:` 保持兼容 |
| `store_login_interactive` | `pendingSession`（推荐）、可选 `email/password` 仅用于无 pending 时手工首登 | 同 begin/verify（DLL Win32 自包含窗口） | 仅 Windows 编译；非 Windows 返回 `ok:false,code:"unsupported_op"`；窗口不接收宿主表单 |
| `store_resolve_alac` | `sealedSession`, `trackId`, `sessionKey`（AES）, `outputPath`（宿主 invokeToBlob 直写路径）或 `work_dir` | `ok:true,quality:"alac",codec:"alac",bytes,title,artist,album,decryption:"fairplay-local-rust",relativePath,mimeType:"audio/mp4",ext:"m4a",sealedSession,sessionKey(仅AES),storefront` | 成功刷新密封会话；错误结构化 `login_required/vip_required/track_unavailable/drm_protected/network_error/quality_unsupported/rate_limited/decrypt_failed`，addon 路径同时保留 `code: message` 前缀便于宿主兼容；绝不返回密码/明文快照 |

安全不变量：DPAPI 密文仅当前 Windows 用户+固定应用 entropy 能解；AES-256-GCM 每次封存 random 96-bit nonce，密钥 32 字节由 `ring::rand::SystemRandom` 生成并只存独立 `coda.secrets` 槽，日志/返回值仅携带密文与（AES 平台必需的）密钥值，**任何密码、SDK 明文状态、明文 media token 不省略、不写入 secrets 之外的存储**。

### 4.2 插件 `auth@1`（v1.4.2）与宿主通用壳子契约

插件 `auth@1` 兼容既有方法：`validate(creds)`、`restoreSession(creds)`、`passwordLogin(params)`、`getProfile/getMembership`、`logout`，以及 `webLogin*` 等原有字段。Store 会话用凭据 `apple-store-session:v1`（`STORE_SESSION_MARKER`，非秘密，仅标记“去 `coda.secrets` 取密文”）。新增方法（宿主无需 Apple 专有代码）：

- `storeLoginBegin({ email, password })` → `{ok,loggedIn,needsTwoFactor,pendingToken,challengeId,flowId,verifyMethod:'storeLoginVerify',expiresAt}` 或直接登录成功结果；
- `storeLoginVerify({ pendingToken, code })` → 登录成功结果或仍带 `pendingToken` 的挑战（错码/临时网络错误可重试；过期返回 `login_required`）；
- `passwordLogin` 同时支持：① 直接邮箱+密码（Windows 原生包未传 `interactive:false` 时用插件自带 Win32 窗口续 2FA；其他平台/`interactive:false`/`preferTwoStep` 返回 `pendingToken`）；② 带 `pendingToken`+`twoFactor/code`（或向 `storeLoginVerify`）；③ 不带 `pendingToken` 但带 6 位码时按 `email` 匹配最新挑战；④ 单次调用带 `email+password+6位码` 时在 begin 得到挑战后直接 verify 成功；⑤ 旧 AAC `media-user-token` 同步逻辑照旧，**不带 Store 的会话不发额外请求**；
- `interactiveStoreLogin(params)`（可选专题调用，Windows 专用；非 Windows 返回 `unsupported_op` 并提示改用两步方法）；
- 元信息字段 `loginUi` / `loginUiLabel` / `loginUiHint` / `storeLogin{beginMethod,verifyMethod,fields,...}` 仅作通用宿主搭建登录容器时的提示，不依赖主端实现 Apple 表单。

`restoreSession`：`apple-store-session:v1` 分支异步调用注册在闭包里的自动恢复（读白名单 secrets 槽 → 原生 `store_session_status` 探测 → 刷新密文/密钥槽 → 返回 `{ok,loggedIn,storefront,onlineVerified}`；失效清两槽返回 `{ok:false,loggedIn:false,reason:'login_required'}`）；旧 `media-user-token` 路径保持 **同步** `setSession`、不触发网络，兼容其他插件/资料库测试。`validate` 对 Store 标记要求登录且在线验证（或可重试的网络错误）才返回 true；`getProfile/getMembership` 对 Store 标记返回本地可解封且登录的档案；`logout` 清 `savedCookie`、两个 secrets 槽、内存临时挑战并调用原生 `store_logout`。插件激活时仅当宿主有 `coda.native` 与 `coda.secrets` 才后台预热恢复（纯 JS 宿主零探测）。

**旧 v1.4.0 过渡 `coda.apple` 记录**（主端不挂载 Apple 命名空间；保留仅为兼容旧宿主说明）：

- `coda.apple.isAvailable(quality)`（旧示例仅 `'aac-256'` 为 true）
- `coda.apple.resolvePlayback({ trackId, mediaUserToken, language, quality })`（旧宿主注入；当前主路线使用通用 `coda.native` + `coda.media` / `coda.native.invokeToBlob`）
- v1.4.2 插件在检测到 `coda.native` 时，`aac-256` 走 `resolve_web_aac` + `publishLocalFile`/Blob；`alac` 走 `store_resolve_alac` + `coda.native.invokeToBlob`（**不访问 127.0.0.1 Hub**；没有 `invokeToBlob` 时明确返回 `quality_unsupported`，不误报）。

## 5. 历史实验 Hub 模式 ALAC 暂停的排查证据（留档，不影响 v1.4.2 原生包）

2026-12-28 早先针对旧实验 Hub 网关的脱敏逐跳排查结果（不含任何账号凭据）：

1. `init.itunes.apple.com` `GET /bag.xml` → HTTP 200（~0.3 s）
2. `gsa.apple.com` `GET /grandslam/GsService2/lookup` → HTTP 200（~1–5 s）
3. `gsa.apple.com/grandslam/MidService/startMachineProvisioning` `POST` → 2–4 秒后对端返回 0 字节直接断连（`UnexpectedEof`）

已排除项：TLS 根证书（内置 `apple-roots.pem` 对普通 GSA 路径正常返回 HTTP 响应）、直连 vs 代理、HTTP/2（ALPN 为 `http/1.1`）、连接复用、`ureq` 分帧、以及与 vendored `store.cpp` / 参考项目 `Hiro` 的请求头差异。同期社区也有全新本地匿名 Anisette provisioning 失败的报告（`malmeloo/FindMy.py#286`）。**该问题后来通过直连+清理代理环境（`CODA_APPLE_PROXY=direct`）实测 Store 登录与 ALAC 成功解决（v1.4.2 最终实测见第 3 节）；旧 Hub 服务端代码未在本次改动范围内，仍默认 `alacPaused:true`，待维护者单独决定是否提高默认值。**

## 6. 构建命令（v1.4.2）

```powershell
Remove-Item Env:HTTP_PROXY,Env:HTTPS_PROXY,Env:ALL_PROXY,Env:http_proxy,Env:https_proxy,Env:all_proxy -ErrorAction SilentlyContinue
$env:CODA_APPLE_PROXY = 'direct'
$t = Join-Path (Get-Location) '.tmp_ref\tmp-test'; New-Item -ItemType Directory -Force $t | Out-Null
$env:TEMP=$t; $env:TMP=$t

# Windows x64 Store/ALAC + DPAPI 原生 DLL（只构建 lib，避免覆盖正在运行的旧 worker exe）
pwsh -NoProfile -File scripts/build_native_windows.ps1 -Profile release -Offline -LibOnly -OutDir 'C:\CodaHubRuntime\coda-apple-native-stage-142\windows-x86_64'
# 纯 AAC 仅旧核心：追加 -PureAac；若需同时重建 CLI exe 则去掉 -LibOnly（确认不在使用该 exe）
cargo test --release --offline --manifest-path native/apple-core/Cargo.toml --features apple-auth
cargo test --release --offline --manifest-path native/apple-core/Cargo.toml

# Android arm64 Store/AES-GCM 原生 .so（需要 arm64 apple-auth 静态库，默认 C:\CodaHubRuntime\apple-auth-build-android）
pwsh -NoProfile -File scripts/build_native_android.ps1 -Abis arm64-v8a -AppleAuth -SkipJni -Profile release -Offline -OutDir 'C:\CodaHubRuntime\coda-apple-native-stage-142'
# 其他 ABI（仅纯 AAC，无 apple-auth）：-Abis armeabi-v7a,x86_64 且不要传 -AppleAuth
# 需要 JNI 胶水时去掉 -SkipJni（链接 libcoda_apple_core.so）；正式 coda.native 路线只需要 libcoda_apple_core.so/libitunes_core.so

# 平台变体打包（生成 dist/variants/*.codaplugin 及指向 GitHub Release v1.4.2 的 catalog.json variants）
node scripts/build_plugins.mjs --native-dir 'C:\CodaHubRuntime\coda-apple-native-stage-142' --variants-base-url 'https://github.com/CICDGO/audio-plugin-pack/releases/download/v1.4.2'
npm run verify
```

`build.rs` 说明：`CODA_APPLE_AUTH_SKIP=1` 为显式不链接；Windows 用 `CODA_APPLE_AUTH_LIB`（默认 `C:/CodaHubRuntime/apple-auth-build-win-ninja`）+ `apple_auth_sdk,plist,mbedx509,mbedcrypto` 与系统 `crypt32` 等；Android `target_os=android && target_arch=aarch64` 用 `CODA_APPLE_AUTH_ANDROID_LIB`（默认 `C:/CodaHubRuntime/apple-auth-build-android`）+ `apple_auth_sdk,plist,mbedx509,mbedcrypto,mbedtls` + NDK `c++_static,c++abi` + `dl,log,m`；其他目标或 Android 非 arm64 不链接 SDK，`info` 不会虚报 ALAC。`-SkipVerify` 可跳过脚本内 `llvm-readelf` 校验但不推荐。

## 7. 许可证与供应链

- **Kotone**（SyngUp/Kotone，MIT，Copyright WorldObservationLog）：`server/vendor/kotone/` 与 Rust `fairplay_license.rs` 参考移植；见 `native/apple-core/LICENSES/Kotone-MIT.txt`。
- **Gamdl 5.0**（MIT）：Rust `alac.rs`/`decrypt.rs`/`input.rs`/`remux.rs` 适配（移除 PyO3）；见 `native/apple-core/LICENSES/Gamdl-MIT.txt`。
- **apple-auth 0.1.5**（MIT，Copyright yummy1gay）：vendored 在 `native/apple-core/vendor/vendor/apple-auth/`。v1.4.2 起 Windows 与 Android arm64 正式变体包**显式启用** `--features apple-auth` 并静态链接相应 `libapple_auth_sdk.a`（MIT）；默认纯 AAC 构建（`default=[]`）仍不链接任何 C++ SDK。旧 Hub worker `coda-apple-core.exe` 未被本次 v1.4.2 构建覆盖（仍为 16:16:45 的 v1.4.1 临时文件）。
- **ring 0.17.14**（OpenSSL/ISC 等宽松许可，crates.io 校验 `a4689e6c…83b7`）：v1.4.2 新增直接依赖，用于跨平台 AES-256-GCM 与随机数，并已被 `rustls` 间接使用；Windows 上仍需 MSVC C 编译器编译其 C/汇编（release 构建已通过；debug 的 `cl -Z7` 调试记录受机器环境影响，非本次代码问题）。
- **TLS 根证书**：来自 Mozilla CA bundle 与 Apple 公开根证书，仅用于 HTTPS 校验。
