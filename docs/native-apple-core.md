# Coda Apple 原生核心（C ABI v3）与发布状态（2026-12-28）

本文件记录 `native/apple-core/` 的统一架构、已验证范围、ALAC 暂不可用说明以及面向 `Coda-Omni` 的接入契约。

## 1. 定位与当前状态

- **统一纯本地 AAC 256K 核心（已就绪，默认启用）**：Windows Hub 与 Android 独立安装包共用同一份纯 Rust 核心 `native/apple-core/`（默认 `default = []`，**零 C++ SDK、零 Python、零 FFmpeg、零 wrapper/第三方在线解码服务**），实现 `media-user-token` → `webPlayback` → `30:cbcp256`/`34:cbcp64` HLS → 本地 Kotone FairPlay SPC v2 / CKC v1 → 逐样本 `cbc2` 解密 + Faststart M4A 重封装。
- **无损 ALAC（暂不可用，默认暂停）**：由于 Apple 服务端当前阻断全新本地设备的匿名 Store 注册（`POST https://gsa.apple.com/grandslam/MidService/startMachineProvisioning` 无 HTTP 响应关闭），无法在全新机器上签出 Store 会话与 ALAC 许可。Hub 与插件默认将 ALAC 设为暂停（`alacPaused: true`，动态音质列表不展示，显式请求返回 `400 quality_unsupported` 并明确提示改用 `aac-256`）。`apple-auth` 桥与 `store_alac.rs` 保留在可选 feature `apple-auth` 后，待后续上游恢复或合规引入已授权 Store 会话后再恢复。

## 2. 目录结构

```text
native/apple-core/
  Cargo.toml / Cargo.lock / build.rs                      # 默认纯 Rust（default=[]）；可选 --features apple-auth
  src/web_aac.rs                                          # 端到端纯 Rust AAC 256K 解析器（HTTPS + HLS + FairPlay + cbc2）
  src/cbc2.rs                                             # Legacy FairPlay cbc2 逐样本解密 + Faststart M4A 重封装
  src/fairplay_license.rs, fairplay_session_constants.rs  # 纯 Rust Kotone 移植：SPC v2 生成、CKC v1 解包
  src/alac.rs, remux.rs, decrypt.rs, input.rs, media.rs   # CBCS/CENC 解密、ALAC END 帧修复、M4A 重封装（Gamdl 5.0 MIT 适配）
  src/store_playback.rs                                   # Store playback sbsync proof（302/308 wire 向量）
  src/apple_auth.rs, store_alac.rs                        # 可选 feature="apple-auth"：暂停中的 Store ALAC 桥
  src/main.rs                                             # Windows/Linux JSON-lines CLI worker（info/web-aac/decrypt-cbc2/...）
  src/lib.rs                                              # C ABI v3（coda_apple_resolve_web_aac_to_file 等 7 个导出符号）
  vendor/certs/{mozilla-ca.pem,apple-roots.pem}           # 内置 TLS 根证书（rustls）
  fixtures/fps_certbundle.bin                             # Apple 公开 FairPlay 证书包（编译期内嵌，支持环境变量覆盖）
  android/{jni/coda_apple_android.c,kotlin/CodaAppleNative.kt,README.md}
  LICENSES/{Gamdl-MIT.txt,Kotone-MIT.txt}
scripts/build_native_windows.ps1                          # Windows x64 纯 Rust 核心构建脚本
scripts/build_native_android.ps1                          # Android 多 ABI（arm64-v8a/armeabi-v7a/x86_64）构建脚本
```

## 3. 验证证据清单

| 项目 | 验证方式与结果 | 结论 |
| --- | --- | --- |
| 纯 Rust 核心单测（`lib` + `bin`） | `cargo test --release --offline`（26 passed, 0 failed：涵盖 `web_aac`、`cbc2`、`fairplay_license`、`cbcs`/`alac`、`remux`、`store_playback`、`main` CLI） | 通过 |
| Rust ↔ Python Kotone SPC TLLV | 同种子 `12345`、`now=1700000000`，TLLV 6,624 B，SHA-256 `766d88195da12c5460047cb151e5cee35197a82cbc5e8f3a12a0cd1413d7f65e` | 字节一致 |
| Rust ↔ Python `cbc2` AAC 解密重封装 | 使用 FFmpeg 实生成 AAC 封装为双分片 `cbc2` fMP4，`coda_apple_core.dll` 与 `coda-apple-core.exe` 输出 16,460 B M4A 与 Python `fairplay_local.py` **逐字节完全一致**，FFmpeg 可正常解码 PCM | 字节一致 |
| Rust `web-aac` 实网 TLS / DevToken / AMP 鉴权 | `coda-apple-core.exe` 实网拉取 `music.apple.com` 公开开发者 JWT 并请求 `amp-api.music.apple.com/v1/me/account`，正确完成 TLS 握手并将 Apple HTTP 401 映射为 `login_required` | 通过（不含个人凭据） |
| Hub + 插件契约与回归 | `npm run verify`（10 个 `.codaplugin` 契约 + `verify_apple_drm.mjs` 含 `coda.apple` 进程内宿主、`alacPaused` 门控、Range 流、Widevine 回退） | 全部通过 |
| Python 回退链路离线集成 | `fairplay_local.py --selftest` + `verify_apple_drm_worker.py`（FairPlay `cbc2` + Widevine 回退） | 全部通过 |
| Android 全 ABI 交叉编译 + JNI | `scripts/build_native_android.ps1 -Abis arm64-v8a,armeabi-v7a,x86_64 -Profile release`（NDK r27c API 26，16 KiB 页对齐），全部 3 个 ABI 导出 7 个 C ABI v3 符号 + 5 个 JNI 方法 | 交叉编译通过（待在 Coda-Omni Android 真机集成） |
| 历史 AAC 256K 实网整曲验证 | 曾以真实 `media-user-token` 验证《晴天》`535824738` 的 `30:cbcp256`（44.1 kHz stereo，269.79 s）完整解码 | 历史实网已证 |
| Store 登录与 ALAC 无损实网播放 | `gsa.apple.com/grandslam/MidService/startMachineProvisioning` `POST` 对端 0 字节关闭 | **暂不可用（Apple 端阻断，已默认暂停）** |

## 4. C ABI v3 与宿主接入契约

导出符号（`libcoda_apple_core.so` / `coda_apple_core.dll`）：

- `uint32_t coda_apple_core_version(void)` — 返回 `3`
- `int32_t coda_apple_resolve_web_aac_to_file(const char *track_id, const char *media_user_token, const char *language, const char *output_path, size_t max_bytes, CodaBuffer *result_json_out)`
  - 返回 `0` 成功，非零失败；无论成功或失败均向 `result_json_out` 写入 UTF-8 JSON（调用方必须以 `coda_apple_buffer_free` 释放）。
  - 成功 JSON：`{"ok":true,"outputPath":"...","bytes":...,"codec":"aac","title":"...","artist":"...","album":"...","flavor":"30:cbcp256","requestedCodec":"aac-legacy","storefront":"...","decryption":"fairplay-local-rust"}`
  - 失败 JSON：`{"ok":false,"code":"login_required|vip_required|track_unavailable|drm_protected|network_error|decrypt_failed","message":"...","widevineOnly":false}`
  - 安全约束：`media_user_token` 与内容密钥仅驻留内存，绝不写入日志、错误文案或返回 JSON。
- `int32_t coda_apple_decrypt_cbc2_to_m4a(...)`
- `int32_t coda_apple_decrypt_to_m4a(...)` / `coda_apple_decrypt_fmp4(...)`
- `int32_t coda_apple_store_playback_proof(...)`
- `void coda_apple_buffer_free(CodaBuffer *buffer)`

### `itunes` 插件与宿主原生桥接契约（演进说明）

> **架构红线更新（2026-12-28）**：按 `Coda-Omni/AGENTS.md` 纯插件零内置红线，主端**不再挂载 Apple 专有的 `coda.apple` 命名空间**，也**不内置任何 `coda_apple_core` 动态库**；Apple Music 专有逻辑与 `.dll` / `.so` 将全部留在 `.codaplugin` 插件包内，改由主端提供平台无关的通用原语 `coda.native` + `coda.media`。完整规范、通用 C ABI v1 签名与随平台打包方案见 [`docs/plugin-native-host-spec.md`](plugin-native-host-spec.md)。

以下保留 v1.4.0 过渡期 `coda.apple` 契约记录（待双端切至通用 `coda.native` + `coda.media` 后退役）：

```js
coda.apple = {
  // 可选：返回该音质是否由进程内原生核心支持（当前仅 'aac-256' 为 true，'alac' 为 false）
  isAvailable(quality) { return quality === 'aac-256'; },
  // 必需：在后台线程调用 CodaAppleNative.nativeResolveAacToFile(...) 并将本地缓存路径转为 file:// URI
  async resolvePlayback({ trackId, mediaUserToken, language, quality }) {
    // 成功：{ url: 'file:///.../cache/apple/<trackId>.m4a', quality: 'aac-256' }
    // 失败：{ ok: false, code: 'vip_required', message: '...' } 或 { unavailable: true, reason: '...', message: '...' }
  }
};
```

`plugins/itunes/main.js` 检测到 `coda.apple.resolvePlayback` 后：
- `aac-256` 直接走进程内原生核心，**绝不访问 `127.0.0.1:47900`**；
- `alac` 直接返回 `quality_unsupported`（明确提示 ALAC 无损暂不可用）。

## 5. ALAC 无损暂不可用的排查证据（留档）

2026-12-28 脱敏逐跳排查结果（不含任何账号凭据）：

1. `init.itunes.apple.com` `GET /bag.xml` → HTTP 200（~0.3 s）
2. `gsa.apple.com` `GET /grandslam/GsService2/lookup` → HTTP 200（~1–5 s）
3. `gsa.apple.com/grandslam/MidService/startMachineProvisioning` `POST` → 2–4 秒后对端返回 0 字节直接断连（`UnexpectedEof`）

已排除项：TLS 根证书（内置 `apple-roots.pem` 对普通 GSA 路径正常返回 HTTP 响应）、直连 vs 代理、HTTP/2（ALPN 为 `http/1.1`）、连接复用、`ureq` 分帧、以及与 vendored `store.cpp` / 参考项目 `Hiro` 的请求头差异。同期社区也有全新本地匿名 Anisette provisioning 失败的报告（`malmeloo/FindMy.py#286`）。因此当前版本暂停 ALAC，后续若 Apple 端策略恢复或合规导入已有已授权 Store 状态，只需启用 `APPLE_DRM_ENABLE_EXPERIMENTAL_ALAC=1` 并配合 `--features apple-auth` 即可重新评估。

## 6. 构建命令

```powershell
# Windows x64 纯 Rust 核心（默认无需 C++ SDK）
pwsh -NoProfile -File scripts/build_native_windows.ps1
cargo test --release --manifest-path native/apple-core/Cargo.toml

# Android 全 ABI（arm64-v8a / armeabi-v7a / x86_64，需 NDK r27c + 对应 Rust target）
pwsh -NoProfile -File scripts/build_native_android.ps1 -Abis arm64-v8a,armeabi-v7a,x86_64 -Profile release
```

## 7. 许可证与供应链

- **Kotone**（SyngUp/Kotone，MIT，Copyright WorldObservationLog）：`server/vendor/kotone/` 与 Rust `fairplay_license.rs` 参考移植；见 `native/apple-core/LICENSES/Kotone-MIT.txt`。
- **Gamdl 5.0**（MIT）：Rust `alac.rs`/`decrypt.rs`/`input.rs`/`remux.rs` 适配（移除 PyO3）；见 `native/apple-core/LICENSES/Gamdl-MIT.txt`。
- **apple-auth 0.1.5**（MIT，Copyright yummy1gay）：vendored 在 `native/apple-core/vendor/vendor/apple-auth/`，**默认构建不编译不链接**（仅 `--features apple-auth` 实验模式使用，未进入当前 Windows/Android 交付二进制，无 LGPL 静态链接问题）。
- **TLS 根证书**：来自 Mozilla CA bundle 与 Apple 公开根证书，仅用于 HTTPS 校验。
