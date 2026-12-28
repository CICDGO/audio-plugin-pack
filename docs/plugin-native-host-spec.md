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
| `windows-x86_64` | `itunes_core.dll` | ~2.0–2.5 MB | ~1.0–1.2 MB | 纯 Rust，零外部 DLL 依赖 |
| `android-arm64-v8a` | `libitunes_core.so` | 2.43 MB | ~1.1 MB | 16 KiB 页对齐，仅依赖 `libc/libdl/libm` |
| `android-armeabi-v7a` | `libitunes_core.so` | 1.60 MB | ~0.7 MB | 16 KiB 页对齐 |
| `android-x86_64` | `libitunes_core.so` | 2.73 MB | ~1.2 MB | 16 KiB 页对齐（模拟器/平板） |

> 相比此前需要 `libcoda_apple_core.so` + `libcoda_apple_android.so` + `CodaAppleNative.kt`，采用通用 `coda_plugin_native_v1` ABI 后，Android 侧每 ABI 仅需**单一 `libitunes_core.so`**，主端无需任何平台绑定 Kotlin 类。

### 2.2 `plugin.json` 新增的 `native` 清单扩展

```json
{
  "coda": 1,
  "id": "itunes",
  "version": "1.5.0",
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

### 2.3 `dist/catalog.json` 平台变体分发（避免 Git 仓库膨胀与移动端误下 `.dll`）

不将数 MB 的 `.dll` / `.so` 直接提交进 Git 主干，而是由 GitHub Actions 在构建发布时编译各目标 `.codaplugin` 并上传到 GitHub Releases，同时在 `dist/catalog.json` 中通过可选 `variants` 索引：

```json
{
  "id": "itunes",
  "version": "1.5.0",
  "url": "packages/itunes.codaplugin",
  "sha256": "<纯 JS 兼容包 sha256，约 23 KB>",
  "sizeBytes": 23350,
  "variants": {
    "windows-x86_64": {
      "url": "https://github.com/CICDGO/audio-plugin-pack/releases/download/itunes-v1.5.0/itunes-windows-x86_64.codaplugin",
      "sha256": "<64-hex>",
      "sizeBytes": 1200000
    },
    "android-arm64-v8a": {
      "url": "https://github.com/CICDGO/audio-plugin-pack/releases/download/itunes-v1.5.0/itunes-android-arm64-v8a.codaplugin",
      "sha256": "<64-hex>",
      "sizeBytes": 1150000
    },
    "android-armeabi-v7a": {
      "url": "https://github.com/CICDGO/audio-plugin-pack/releases/download/itunes-v1.5.0/itunes-android-armeabi-v7a.codaplugin",
      "sha256": "<64-hex>",
      "sizeBytes": 760000
    },
    "android-x86_64": {
      "url": "https://github.com/CICDGO/audio-plugin-pack/releases/download/itunes-v1.5.0/itunes-android-x86_64.codaplugin",
      "sha256": "<64-hex>",
      "sizeBytes": 1250000
    }
  }
}
```

- **拉取规则**：
  - 支持 `coda.native` 的新版宿主插件中心按本机 `<os>-<arch>` 匹配 `variants[target]` 下载并校验 SHA-256（每台设备仅下 ~1 MB）；
  - 未命中对应架构或旧版宿主自动回退顶层 `url`（23 KB 纯 JS 包），零破坏性升级。
- **本地离线打包**：`scripts/build_plugins.mjs` 后续新增可选 `--native-dir <dir>` 参数，读取预先构建好的 `windows-x86_64/` 与 `android-*/` 目录，自动计算各动态库 SHA-256、写入 `plugin.json.native` 并产出按平台分包或单文件 Fat 包（~4.2 MB）。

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
