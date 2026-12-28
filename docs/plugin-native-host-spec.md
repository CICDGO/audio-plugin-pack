# 纯插件自包含原生模块与通用宿主原语规范（零内置 / 零 Node.js 方案）

> 本文档面向 `Coda-Omni`（主端）与 `Coda-Omni-Hub`（外部插件源）联合评审，严格遵循 `Coda-Omni/AGENTS.md` 的**纯插件零内置红线**：
> - **主端零商业平台代码**：`Coda-Omni` 主仓（Windows `bridge-rs` / NativeLab、Android `QuickJsPluginHost` / Media3）严禁内置 Apple Music / FairPlay / ALAC / Kotone / 汽水 Spade 等任何商业平台逻辑、证书、动态库或 `coda.apple` 专有命名空间。
> - **插件包完全自包含**：Apple Music 专有逻辑与 `native/apple-core` 编译出的 `.dll` / `.so` 全部留在 `Coda-Omni-Hub` 分发的 `.codaplugin` 插件包内。
> - **彻底脱离本机 Node.js**：终端用户无需安装 Node.js 或启动 `hub_server.mjs`，直接通过主端提供的**平台无关通用原语**在隔离沙盒中加载插件自带动态库并输出受控本地音频流。

---

## 一、`itunes` 插件所需的通用宿主原语最小清单

### 1.1 为什么仅靠现有 QuickJS 原语无法纯 JS 完成

在决定新增最小宿主原语前，已逐项核对 `Coda-Omni` 现有 `coda.*` 能力：

| 现有宿主原语 | 当前状态 | `itunes` AAC 256K 整曲解码缺口 |
| --- | --- | --- |
| `coda.net.fetch` | 已有，按 `hosts` 白名单发 HTTPS | `bridge-rs` 单沙盒响应体预算 `SANDBOX_BYTES = 16 MiB`（`http_body.rs`）；HLS 加密流含多个分片（单曲 8–15 MB），纯 JS 内存拷贝易超配额 |
| `coda.crypto` | 已有 `md5`/`sha1`/`sha256`/`aes`/`rsa` | Android `PluginCryptoOps.kt` 尚缺 `oaep-sha256`（仅支持 `none`/`oaep`(SHA-1)/`pkcs1`），且两端均无 X.509 DER 证书解析；`cbc2` 需对单曲上万个 AAC 样本独立 AES-128-CBC 解密，纯 JS 跨 RPC 开销过高 |
| **本地媒体输出通道** | **缺失（硬阻塞）** | QuickJS 沙盒无文件写入、无 Blob URL、无受控本地流票据接口，无法把解密重封装后的 8–15 MB M4A 交给 Windows `NativeLab`（仅认 `/api/proxy/audio?ticket=<32hex>`）或 Android Media3 |
| **插件原生模块执行** | **缺失（硬阻塞）** | 宿主尚不能加载 `.codaplugin` 自带的 `.dll` / `.so` |
| `auth@1.webLoginCookie` | Windows 未合入分支已有，Android 缺失 | 需要通用网页隔离登录 Cookie 捕获（平台无关，非 Apple 专有） |

**结论**：主端不需要、也绝不应提供 `coda.apple`；主端只需新增 **2 个 100% 平台无关的通用原语（`coda.native` + `coda.media`）** 以及 **3 项现有通用能力的轻量补齐**，即可同时支撑 `itunes`（AAC 256K FairPlay）、未来 `qishui`（Spade/CENC）及任意社区二进制插件。

---

### 1.2 最小通用宿主原语清单（全平台无关，零商业平台词汇）

#### 原语 1：`coda.native` — 沙盒加载并调用插件自带动态库

- **职责**：由宿主按当前 `<os>-<arch>` 加载**插件安装包内自带并声明 SHA-256 的动态库**（`.dll` / `.so`），在后台阻塞线程池执行统一通用 C ABI v1 入口，返回 JSON 结果给插件 JS。
- **JS 侧接口（`permissions` 需包含 `"native"`）**：
  ```js
  // 查询当前宿主平台/ABI 是否已加载并可用插件声明的指定模块（默认 "main"）
  coda.native.isAvailable(moduleId?: string): boolean

  // 在宿主后台阻塞线程异步调用插件动态库的统一 JSON 入口
  // - moduleId: 对应 plugin.json 中 native.modules 的键名（如 "core"）
  // - op: 插件自定义操作名（宿主透明透传，不解析业务含义）
  // - payload: 纯 JSON 对象
  // - options.timeoutMs: 单次调用超时（宿主上限钳制为 60_000 ms）
  await coda.native.call(
    moduleId: string,
    op: string,
    payload: Record<string, unknown>,
    options?: { timeoutMs?: number }
  ): Promise<Record<string, unknown>>
  ```
- **统一通用 C ABI v1（`coda_plugin_native_v1`，仅 3 个平台无关导出符号）**：
  插件自带的 `.dll` / `.so` 只需导出以下 3 个通用 C 符号，宿主**完全不感知任何平台专有函数名**：
  ```c
  #include <stddef.h>
  #include <stdint.h>

  typedef struct {
    uint8_t *data;
    size_t len;
    size_t capacity;
  } CodaPluginBuffer;

  // 1. 返回通用插件原生 ABI 版本（固定返回 1）
  uint32_t coda_plugin_abi_version(void);

  // 2. 通用 JSON-in / JSON-out 同步执行入口（由宿主在后台线程调用）
  //    - op_utf8: UTF-8 动作名（如 "resolve_web_aac"）
  //    - req_json_utf8: UTF-8 JSON 请求体
  //    - work_dir_utf8: 宿主为当前插件分配的专属私有缓存目录绝对路径
  //                     （插件仅允许向此目录写入临时输出文件，返回相对路径）
  //    - resp_json_out: 无论成功或失败均写入 UTF-8 JSON，调用方以 coda_plugin_buffer_free 释放
  //    返回 0 表示成功，非零表示失败。
  int32_t coda_plugin_call(
      const char *op_utf8,
      const char *req_json_utf8,
      const char *work_dir_utf8,
      CodaPluginBuffer *resp_json_out
  );

  // 3. 释放由插件动态库分配的缓冲区
  void coda_plugin_buffer_free(CodaPluginBuffer *buf);
  ```
- **宿主双端实现对照（均零 Apple 代码）**：
  - **Windows `bridge-rs`**：使用 `libloading` 加载 `<plugin_dir>/native/windows-x86_64/<file>.dll`（加载前做目录边界与 SHA-256 校验），经 `tokio::task::spawn_blocking` 调用 `coda_plugin_call`；插件卸载/升级时先卸载动态库句柄（或按包 SHA-256 分目录安装避免 Windows DLL 文件锁）。
  - **Android `QuickJsPluginHost`**：主端内置**唯一一个 100% 通用的极薄 JNI 加载器**（如 `libcodaplugin_native.so`，约 80 行 C 代码），仅做 `dlopen(path, RTLD_LOCAL | RTLD_NOW)` + `dlsym("coda_plugin_abi_version" / "coda_plugin_call" / "coda_plugin_buffer_free")`，**不再需要 `CodaAppleNative.kt` 或 `libcoda_apple_android.so` 这种含商业平台命名的 JNI 胶水**。在 `Dispatchers.IO` 执行，并按 Android 14+ 要求将解压后的 `.so` 设为只读（`setReadOnly()` / `0444`）。

#### 原语 2：`coda.media` — 受控私有缓存文件发布为宿主可播流

- **职责**：插件自带动态库在宿主分配的 `work_dir` 内产出明文音频文件（如 `1440857781.m4a`）后，插件 JS 调用 `coda.media.publishLocalFile` 将该**相对路径**换取宿主受控播放地址，彻底杜绝任意本地文件读取漏洞与回环 SSRF 冲突。
- **JS 侧接口（`permissions` 需包含 `"media.local"` 或复用 `"native"`）**：
  ```js
  // relativePath 必须为安全相对路径（禁止前导 /、驱动器盘符、..、符号链接），
  // 宿主严格 canonicalize 后确认位于该插件专属 work_dir 内且为普通文件。
  coda.media.publishLocalFile(
    relativePath: string,
    options?: { mimeType?: string, ttlMs?: number }
  ): { url: string, expiresAt: number }
  ```
- **宿主双端映射（播放器侧零改协议）**：
  - **Windows `bridge-rs`**：`ProxyTicketStore` 支持受控 `LocalFile` 票据类型，直接签发 `http://127.0.0.1:<bridge_port>/api/proxy/audio?ticket=<32hex>`（`/api/proxy/audio` 对该票据直接按 `Range` 读取 `work_dir` 内目标文件，不经公网 `is_safe_external_url` 检查，也不放宽外链 SSRF 防护），`NativeLab` 与 `core/native` 零改动播放与拖动。
  - **Android `QuickJsPluginHost`**：校验文件位于 `context.cacheDir/plugin-media/<plugin_id>/` 后返回 `file://...` URI，Media3 `DefaultDataSource` 零改动直接播放。
- **生命周期与存储配额**：
  - 宿主统一管理 `<plugin_work_dir>` 的容量上限（建议单插件 256 MB LRU + TTL 30 分钟自动清理），插件退出/卸载/登出时宿主自动清空对应目录。

#### 原语 3：现有通用宿主能力的最小补强（全平台共用）

| 补强项 | 目标位置（`Coda-Omni`） | 说明 |
| --- | --- | --- |
| **音频解析超时预算** | `bridge-rs/src/http/media_playback.rs`（当前 8.5s/15s）、Android `LocalAudioResolver.kt`（当前 8.5s） | 对声明 `"native"` 权限或 `profile.playback.resolveTimeoutMs` 的插件，将单曲解析上限放宽至 `35_000–45_000 ms`（防冷解码中断）；`NativeLab` 切音质限时对齐 |
| **通用网页 Cookie 捕获** | `auth@1.webLoginCookie`（合入 Windows 已有分支并对齐 Android `PluginWebAuthDialog`） | 通用网页隔离登录捕获机制，服务任意基于官方网页登录的插件 |
| **通用 `coda.crypto` 补齐** | Android `PluginCryptoOps.kt::handleRsaEncrypt` | 补齐 `"oaep-sha256"` 与 `bridge-rs` 对齐（为纯 JS 插件及后续轻量加密铺路） |
| **通用编码格式展示名** | Windows `stage/controls.rs`、Android `MusicModels.kt` | 在通用音频格式兜底表补齐 `"aac-256"`（`AAC 256K`）与 `"alac"`（`无损 ALAC`），与现有 `flac`/`mp3`/`atmos` 同级 |

---

## 二、插件包内随平台打包 `.dll` / `.so` 的结构与分发方案

### 2.1 `.codaplugin` 包内目录结构（兼容 `coda: 1`）

现有 `native/apple-core/`（纯 Rust，默认 `default = []`，零 C++/Python/FFmpeg）只需在 `src/lib.rs` 额外导出 `coda_plugin_abi_version`、`coda_plugin_call`、`coda_plugin_buffer_free` 三个通用符号（内部路由 `op = "resolve_web_aac"` 调用 `resolve_web_aac_to_file`，输出文件强制限定在 `work_dir` 内并返回相对路径 `relativePath`），即可同时编译出 Windows `.dll` 与 Android `.so`：

```text
itunes-<target>.codaplugin (ZIP)
├── plugin.json                              # 声明 permissions 与 native.modules 目标表及 SHA-256
├── main.js                                  # 合并 catalog.js 后的单入口纯 JS（零 Node.js）
├── assets/
│   └── icon.png
└── native/
    └── <os>-<arch>/                         # 单平台包只含对应目录；离线全架构包可并存多个目录
        └── itunes_core.dll | libitunes_core.so
```

**实测二进制体积与现有限额核对**（全部远低于 `bridge-rs` `zip_util.rs` 的 16 MiB 单文件 / 64 MiB 解压总上限）：

| 目标标识（`<os>-<arch>`） | 文件名 | 原始体积（release 实测） | ZIP Deflate 预估 | 备注 |
| --- | --- | --- | --- | --- |
| `windows-x86_64` | `itunes_core.dll` | **4,088,832 B**（v1.4.2 `apple-auth` + DPAPI） | 包 2,013,984 B | 静态链接 app-auth/mbedtls；系统仅用自带 DLL |
| `android-arm64-v8a` | `libitunes_core.so` | **4,594,456 B**（v1.4.2 `apple-auth` + ring AES-GCM） | 包 2,344,002 B | ELF64 AArch64，4×PT_LOAD `0x4000` 对齐，静态链接 C++ 运行时 |
| `android-armeabi-v7a` | `libitunes_core.so` | 1,637,240 B（旧纯 AAC stage） | ~0.7 MB | **无预建 Store SDK**：只支持纯 AAC；不虚报 ALAC |
| `android-x86_64` | `libitunes_core.so` | 2,791,904 B（旧纯 AAC stage） | ~1.2 MB | 同上：仅纯 AAC；不虚报 ALAC |

> 相比此前需要 `libcoda_apple_core.so` + `libcoda_apple_android.so` + `CodaAppleNative.kt`，采用通用 `coda_plugin_native_v1` ABI 后，Android 侧每 ABI 仅需**单一 `libitunes_core.so`**，主端无需任何平台绑定 Kotlin 类。v1.4.2 的 Store/ALAC 交付只覆盖 `windows-x86_64` 与 `android-arm64-v8a` 两个变体；其余 Android ABI 不构建 `apple-auth`，仍可纯 AAC/试听回退。

### 2.2 `plugin.json` 新增的 `native` 清单扩展

```json
{
  "coda": 1,
  "id": "itunes",
  "version": "1.4.2",
  "permissions": ["net", "storage", "secrets", "ui.web", "native"],
  "native": {
    "abi": 1,
    "modules": {
      "core": {
        "targets": {
          "windows-x86_64": {
            "path": "native/windows-x86_64/itunes_core.dll",
            "sha256": "<64-hex>"
          },
          "android-arm64-v8a": {
            "path": "native/android-arm64-v8a/libitunes_core.so",
            "sha256": "<64-hex>"
          },
          "android-armeabi-v7a": {
            "path": "native/android-armeabi-v7a/libitunes_core.so",
            "sha256": "<64-hex>"
          },
          "android-x86_64": {
            "path": "native/android-x86_64/libitunes_core.so",
            "sha256": "<64-hex>"
          }
        }
      }
    }
  }
}
```

- **向后兼容**：不支持 `native` 字段的旧版宿主直接忽略该字段，仅加载 `main.js` 并自动走试听预览，不报错、不崩溃。
- **v1.4.2 补充**：变体 `plugin.json` 由打包器写入 `nativeAddons["x86_64-pc-windows-msvc"]` 与 `nativeAddons["aarch64-linux-android"]`（path+sha256）；顶层 `secrets:["apple_store_session_v1","apple_store_session_key_v1"]` 为 `coda.secrets` 白名单（实际宿主 Rust `models` 将顶层 `secrets` 作为 allowed_secrets；未声明会被 permission-denied）；`permissions` 含 `native`、`native-addon`。顶层纯 JS 包保持 `aac-256` 可选、`alac` 静态 `available:false,selectable:false`（“需要 Store 登录”），运行时 `getTrackQualities` 探测原生能力与会话后才动态列出 ALAC；旧宿主仍可加载纯 JS 包播 AAC/试听预览。

### 2.3 `dist/catalog.json` 平台变体分发（避免 Git 仓库膨胀与移动端误下 `.dll`）

不将数 MB 的 `.dll` / `.so` 直接提交进 Git 主干，而是由 GitHub Actions 在构建发布时编译各目标 `.codaplugin` 并上传到 GitHub Releases，同时在 `dist/catalog.json` 中通过可选 `variants` 索引：

```json
{
  "id": "itunes",
  "version": "1.4.2",
  "url": "packages/itunes.codaplugin",
  "sha256": "<纯 JS 兼容包 sha256，约 23 KB>",
  "sizeBytes": 23350,
  "variants": {
    "windows-x86_64": {
      "targetTriple": "x86_64-pc-windows-msvc",
      "url": "https://github.com/CICDGO/audio-plugin-pack/releases/download/v1.4.2/itunes-windows-x86_64.codaplugin",
      "sha256": "<64-hex>",
      "sizeBytes": 2014000
    },
    "android-arm64-v8a": {
      "targetTriple": "aarch64-linux-android",
      "url": "https://github.com/CICDGO/audio-plugin-pack/releases/download/v1.4.2/itunes-android-arm64-v8a.codaplugin",
      "sha256": "<64-hex>",
      "sizeBytes": 2344000
    }
  }
}
```

- **拉取规则**：
  - 支持 `coda.native` 的新版宿主插件中心按本机 `<os>-<arch>` 匹配 `variants[target]` 下载并校验 SHA-256（每台设备仅下 ~1 MB）；
  - 未命中对应架构或旧版宿主自动回退顶层 `url`（23 KB 纯 JS 包），零破坏性升级。
- **本地离线打包（已实装）**：`node scripts/build_plugins.mjs --native-dir <dir>` 读取预先构建好的 `windows-x86_64/itunes_core.dll`（或 `coda_apple_core.dll`）与 `arm64-v8a/libcoda_apple_core.so`，自动计算 SHA-256、写入 `plugin.json.native` 与 `nativeAddons`，产出 `dist/variants/itunes-windows-x86_64.codaplugin` 与 `itunes-android-arm64-v8a.codaplugin`（v1.4.2 实测体积/SHA 见 `docs/native-apple-core.md` 第 3 节）。

---

## 三、`plugins/itunes/main.js` 脱离 Node.js 与 `coda.apple` 的调用流

已按本规范与 `Coda-Omni/docs/PLUGIN_PROTOCOL.md`（提交 `9ce66134`）在 `native/apple-core/src/lib.rs`、`scripts/build_plugins.mjs` 与 `plugins/itunes/main.js` 完成双契约兼容落地：

- **原生动态库双 C ABI v1 导出**：同时导出 3 符号 `coda_plugin_abi_version` / `coda_plugin_call` / `coda_plugin_buffer_free`（支持 `work_dir` 受控相对路径写入与 `audioBase64` 模式）及 `PLUGIN_PROTOCOL.md` §5 的 4 符号 `coda_addon_abi_version` / `coda_addon_info` / `coda_addon_invoke` / `coda_addon_free`。
- **插件侧双路径无缝适配**：`plugins/itunes/main.js` 优先通过 `coda.native.call` 或 `coda.native.invoke` 调用插件自带动态库，并自动将结果交由 `coda.media.publishLocalFile` 或主端 `9ce66134` 已实装的 `coda.media.createAudioBlob` / `appendAudioChunk` / `finishAudioBlob` / `publishAudio`（`coda-blob://` / `file://`）发布，完全零 Node.js、零 `coda.apple`。

```js
// 1. 能力探测（同时兼容 coda.native.call 与 coda.native.invoke，以及 publishLocalFile / Blob 通道）
const nativeMode = await detectNativeCoreMode(); // 'call' | 'invoke' | ''

// 2. 会员整曲 AAC 256K 解析（完全进程内、零 Node.js、零外部 Hub）
const rawReply = nativeMode === 'call'
  ? await coda.native.call('core', 'resolve_web_aac', payload, { timeoutMs: 45000 })
  : await coda.native.invoke('resolve_web_aac', payload);

// 3. 通过通用 coda.media 发布为受控可播流（publishLocalFile 或 createAudioBlob 分块写入）
const published = publishNativeAudio(nativeRes);
return {
  url: published.url,
  mimeType: published.mimeType,
  quality: 'aac-256',
  isTrial: false,
  resolvedBy: 'Apple Music · 插件内置原生核心',
  expiresAt: published.expiresAt || 0,
};
```

---

## 四、安全边界、Android 合规说明与远期 WASM 演进

1. **防越权与供应链安全**：
   - 安装含 `"native"` 权限的插件包时，宿主在插件中心弹窗明示「该扩展包含本机二进制模块」，用户确认后方可安装。
   - 每次加载 `.dll` / `.so` 前强制复核 `plugin.json` 中记录的 SHA-256 与路径白名单；卸载插件前释放模块句柄并清理 `work_dir`。
   - `mediaUserToken` 与内容密钥仅在插件动态库内存中使用，绝不写入日志、错误文案或 `resp_json_out`。
2. **Android 14/15（`targetSdk = 35`）动态加载约束**：
   - 严禁在可写目录 `execve` 子进程；必须通过通用加载器 `dlopen` 共享库，且解压后将 `.so` 权限设为只读（`0444`）并确保 16 KiB 页对齐（`scripts/build_native_android.ps1` 已默认启用 `-z max-page-size=16384`）。
   - 该机制适用于侧载 APK / GitHub Release 分发；若未来需上架禁止动态下载原生代码的应用商店（如 Google Play），可沿用同一套 `coda.native.call(moduleId, op, payload)` JSON 边界，将后端切换为 **WASM（`wasm32` + WASI / 宿主 `coda.net` 桥接）**，插件 JS 与 `coda.media` 契约零改动。
3. **双仓协作分工清单**：
   - **`Coda-Omni`（主端，严格零平台代码）**：实现通用 `coda.native`（Windows `libloading` / Android 通用 `dlopen` JNI 加载器）、通用 `coda.media.publishLocalFile`（Windows 受控本地文件票据 / Android `file://`）、`catalog.json` `variants` 按架构选包、超时放宽与 `webLoginCookie` / `oaep-sha256` 补齐。
   - **`Coda-Omni-Hub`（插件仓，承载全部平台逻辑与二进制）**：在 `native/apple-core/src/lib.rs` 增加 `coda_plugin_abi_version` / `coda_plugin_call` / `coda_plugin_buffer_free` 导出、`scripts/build_plugins.mjs` 支持打包 `native/<os>-<arch>/` 与 `variants`、`plugins/itunes/main.js` 切换调用 `coda.native` + `coda.media` 并移除对 `coda.apple` 与默认 Node Hub 的依赖。

---

## 五、v1.4.2 跨平台持久 Store 会话、自包含登录与 `invokeToBlob` ALAC

### 5.1 跨平台封存与存储槽位（全部插件侧，主端仅给通用 `coda.secrets`）

- `plugin.json` 顶层 `secrets` 声明两槽：`apple_store_session_v1`（封存会话）与 `apple_store_session_key_v1`（仅 AES 平台密钥）；`permissions` 含 `secrets`、`native`、`native-addon`。
- 原生核心 `info` 返回 `storePersistence`（当前生效：Windows `windows-dpapi-v1`；Android/非 Windows `ring-aes256gcm-v1`）、`storeSealSchemes`、`storeInteractiveLogin`、`storeTwoStepLogin`、`alacPaused:false`（`apple-auth` 构建）与 `qualities:["aac-256","alac"]`。插件 `nativeStoreScheme(info)` 动态接受任一已声明方案，**不写死 DPAPI**；需要 `ops` 包含 `store_session_status,store_resolve_alac,store_login_begin,store_login_verify`、`aac-256+alac` 与宿主 `coda.native.invokeToBlob`。
- Windows：`coda-dpapi-v1:` + Base64(DPAPI blob，当前用户、固定应用 entropy、UI_FORBIDDEN)；无需第二密钥槽（`store_session_key_v1` 不存在或被清理）。
- 非 Windows/Android：`coda-aes256gcm-v1:<base64(nonce12||ciphertext||tag16)>`，AAD=`coda-omni-hub/apple-store-session/aes-256-gcm/v1`；密钥随机 32 B，`coda-aes256gcm-v1-key:<64-hex>` 只存独立槽；每次封存 re-random nonce，解封校验标签；缺钥/错钥/篡改/跨方案信封（如把 DPAPI 密文给 AES 包）均清两槽并要求重登。
- 自动恢复：插件激活时若存在 `coda.native` 与 `coda.secrets` 则后台预热（纯 JS 宿主不发起任何探测）；`getTrackQualities` 对已保存密文调用原生 `store_session_status(probe:true)` 并经真实 Apple Store 认证探测成功才展示 ALAC（`onlineVerified` 只来自探测）；网络错误保留密文/密钥、`onlineVerified:false` 且不误报 ALAC；`login_required/login_failed` 清两槽；`logout` 清两槽与内存临时 2FA 流；插件/客户端关闭重开后从槽中密文自动恢复，无需重新登录（Apple 会话仍有效即可）。

### 5.2 两步登录状态机（无 Win32 弹窗平台必用）

1. `auth@1.storeLoginBegin({email,password})` → 原生 `store_login_begin`：直接成功则返回 `{ok:true,loggedIn:true,credential:"apple-store-session:v1",...}` 并持久化密文(+密钥)；Apple 要求 2FA 则返回 `{ok:false,loggedIn:false,needsTwoFactor:true,pendingToken,challengeId,flowId,verifyMethod:"storeLoginVerify",expiresAt}`。`pendingToken` 是插件 JS 每次登录流随机生成的 opaque id（仅本进程内存 Map、10 分钟 TTL、不落盘、不写 storage/secrets/日志）；封密的原生 `pendingSession`（原生密封临时凭据挑战，含 email/password+SDK 中断状态）只在 JS 闭包 Map 中用于下一次原生调用，AES 平台连同该临时密钥仅在本次内存流内循环使用，不写入 `coda.secrets`。插件 JS **不保存密码**，原生返回也从不回显密码。
2. `auth@1.storeLoginVerify({pendingToken,code})` 或 `passwordLogin({pendingToken,twoFactor})` → 原生 `store_login_verify(pendingSession,twoFactor[,sessionKey])`：原生短暂解封挑战、调用 SDK 2FA 回调登录、清零明文；成功返回最终 `sealedSession`(+`sessionKey`) 并提交到两槽；错码/临时网络错误返回仍可用的刷新挑战（同一 flow token，无需重输密码）；挑战过期/篡改返回 `login_required` 并清除该 flow；完成后旧 flow 再验证 fail-closed。`passwordLogin` 另兼容无 `pendingToken` 时按邮箱匹配最新挑战、或一次调用同时带 `email+password+6位码`，以及 Windows 平台 `interactive:false`/`preferTwoStep` 强制纯两步不弹窗。
3. Windows 原生包：`passwordLogin` 在 begin 返回 2FA 挑战后调用原生 `store_login_interactive`，由插件 DLL 自绘 Win32 登录窗口（邮箱/密码/6 位验证码、状态、登录/验证/取消；密码只进 DLL 内存并退出即清零；窗口续验只接收密封 `pendingSession`，无需主端 Apple 表单）；取消/窗口异常仍可用两步 `storeLoginVerify` 完成。直接 `interactiveStoreLogin` 也可在 Windows 开窗首登，其他平台返回 `unsupported_op`。
4. `auth@1` 同时保留既有 `validate` / `restoreSession` / `credentialLogin` / `getProfile` / `getMembership` / `logout` / `webLogin*`。Store 凭据用非秘密标记 `apple-store-session:v1`；`restoreSession` 对 marker 异步自动恢复并返回 `{ok,loggedIn,storefront,onlineVerified}`（失效返回 `{ok:false,loggedIn:false,reason:"login_required"}`）；旧 `media-user-token` 路径保持**同步、零额外网络请求**，避免影响现有资料库/离线回归。
5. 插件 JS 还输出仅供提示的 `loginUi*` 与 `storeLogin{beginMethod,verifyMethod,fields,...}`；宿主不需要解析业务，只需用通用登录容器承接 `passwordLogin`/`storeLoginBegin/Verify` 的文本/OTP 输入。

### 5.3 ALAC 经 `coda.native.invokeToBlob`（零 64MB Base64、零 Hub 回环）

- 插件 `resolveStoreAlac(trackId,mode,scheme)`：读取当前方案会话（+AES 独立密钥）→ `coda.native.invokeToBlob('store_resolve_alac',{sealedSession,trackId,sessionKey?},{mimeType:'audio/mp4',ext:'m4a',timeoutMs:60000})` → 宿主分配 staging 临时输出并直传 `outputPath` 给原生核心（若宿主以 `work_dir` 方式传目录则原生回退为 `work_dir` 内自动命名并由宿主发布为 Blob）→ 原生 `store_resolve_alac` 解码 ALAC M4A 直写该文件并刷新 `sealedSession`(+`sessionKey`) → 插件校验 `quality==='alac'&&codec==='alac'`、持久化刷新密文并返回 `{url:'coda-blob://...',mimeType,quality:'alac',isTrial:false,resolvedBy:...}`。成功音频不转入 JS 内存，全曲实测 **68,724,270 B**，超过主端当前 `MAX_SINGLE_BLOB_BYTES=64MiB`；宿主需自行放宽该通用上限（用户确认由主端自行调整，本仓不改主端）。
- AAC 256K 与试听/资料库路径保持 v1.4.1 行为（`resolve_web_aac` + `publishLocalFile`/Blob 回退；不强制新接口）；当宿主只有旧 `coda.native.call` 无 `invokeToBlob` 时 ALAC 在调用原生前即明确返回 `quality_unsupported`，不访问 Hub、不报不存在的注册阻断。

### 5.4 主端后续需补齐的**通用壳子**清单（Coda-Omni；不含任何 Apple 业务/UI；本次未改主端）

> 原则：主端仅提供平台无关通用能力；登录表单、2FA、Apple Account 流程、会话加解密与 ALAC 全部在本仓库插件与自带原生库中。下面只是把当前通用壳子能力缺口单列，便于排期；本仓实现不阻塞、不依赖主端加 Apple 专有代码。

1. **Android 通用 C-ABI 动态库加载器（阻断 Android Store AAC/ALAC 真机验收）**：截至本次检查，Android `QuickJsPluginHost` 的 `PluginNativeBridge.kt` 里 `native_info` 返回 `null`，`native_invoke` / `native_invoke_blob` 返回 `native-not-approved`（尚未实际 `dlopen` 插件自带 `libitunes_core.so`）。需落地平台无关的 `dlopen(path, RTLD_LOCAL|RTLD_NOW) + dlsym`（解析 `coda_plugin_abi_version/coda_plugin_call/coda_plugin_buffer_free` 及/或 `coda_addon_abi_version/info/invoke/free`）、按 `plugin.json.native.modules.core.targets["android-arm64-v8a"].sha256` 校验、解压只读 `0444` 到应用私有目录、后台 IO 执行、超时放宽至 ≥60s（本插件 `store_resolve_alac` 请求 60,000 ms，ALAC 实测约 9s、登录可能更长）。
2. **`coda.native.invokeToBlob` 在 Android 的真实实现与输出直写**：给 native 传 staging `outputPath`（或允许 `work_dir` 由原生直写后 `finish_external`/发布为 Blob）；要求允许输出文件 >64MiB（实测 ALAC 68,724,270 B，主端 `MAX_SINGLE_BLOB_BYTES`/暂存/读取/播放链路均需同步放宽，用户已表示自行放开）并按临时文件清理；保证 MIME `audio/mp4`/ext `m4a` 且 Range 播放由 Media3/支持 ALAC 的本机解码链路承担。
3. **`coda.secrets` 在 Android 的安全落地与白名单**：`plugin.json` 顶层 `secrets` 两槽（`apple_store_session_v1`、`apple_store_session_key_v1`）需被宿主实际放行（Android 目前仅 Rust 端检查到 allowed_secrets 机制；Android `QuickJsPluginHost` 的 `secrets` 实现需确认/补齐权限声明、独立原子存储与只读生命周期）；可选：在 Android Keystore/加密存储内包裹这两槽，提供平台级密钥保护（插件现在的 AES-GCM+独立密钥槽已与普通 storage 隔离，不要求主端知道 Apple 协议）。
4. **通用登录容器 / 两步验证输入承接**：主端无需任何 Apple 专有表单，但需要一个平台无关的插件登录 UI 壳子，能：调用 `auth@1.passwordLogin(params)` / `storeLoginBegin(params)` 显示邮箱+密码（密码不落盘、不进日志）；读取返回的通用提示字段 `needsTwoFactor`/`pendingToken` 后弹出 6 位数字输入框并调用 `passwordLogin({...,twoFactor,pendingToken})` 或 `storeLoginVerify({pendingToken,code})`；展示 `message`、支持重试/取消；将 `credential/cookie=apple-store-session:v1` 按现有 auth session 机制保存并在启动时调用 `restoreSession`/`validate`（返回 `loggedIn/ok` 决定登录状态）；宿主不接触明文 Apple SDK 快照、不写 Apple 代码。若暂时不做通用 OTP 框，插件也能在宿主只支持旧 `passwordLogin` 时通过重复调用/一步带码回退完成登录（见 5.2）。
5. **（可选）通用 `coda.media` 发布接口形态统一**：Windows 目前走 `invokeToBlob` Blob 句柄，Android 侧可复用相同 `coda-blob://` URL 或 `publishLocalFile` 票据；只要返回 `{url,mimeType,expiresAt}` 与 Range 可播，插件已验证兼容。
6. 以上之外无需改主端：Windows `coda.native` / `invokeToBlob`、`coda.secrets`、`auth@1` 已可支撑 v1.4.2 原生插件包；旧 Hub 模式的 `alacPaused` 默认值与账号登录接口属于旧服务端网关，不在本次主线。
