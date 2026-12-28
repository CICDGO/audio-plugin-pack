# Coda Apple 原生核心 — Android 独立接入指南（C ABI v3）

本目录提供 `Coda-Omni` Android 独立安装包所需的 JNI 胶水与 Kotlin 绑定。核心算法完全在 `native/apple-core/src` 中以**纯 Rust** 实现，与 Windows Hub 共用同一份代码：

- ✅ **支持手机独立播放 Apple Music 会员 AAC 256K 整曲**：内置 HTTPS（`ureq` + `rustls` + Mozilla/Apple 根证书）、`webPlayback`、Kotone FairPlay SPC v2 / CKC v1、`cbc2` 逐样本解密与 Faststart M4A 重封装。**无需 PC Hub、无需 Python、无需 FFmpeg、无需 C++ SDK**。
- ⏸️ **ALAC 无损暂不可用**：因 Apple 服务端当前阻断全新本地设备匿名 Store 注册（`startMachineProvisioning`），ALAC 链路已暂停，Android 端仅开放 `aac-256`（与试听预览）。

## 1. 构建脚本与产物

从仓库根目录运行：

```powershell
# 构建全部三个常用 ABI（推荐发布/接入 Coda-Omni）
pwsh -NoProfile -File scripts/build_native_android.ps1 -Abis arm64-v8a,armeabi-v7a,x86_64 -Profile release

# 仅构建单个 ABI
pwsh -NoProfile -File scripts/build_native_android.ps1 -Abis arm64-v8a -Profile release
```

构建产物默认输出至 `C:\CodaHubRuntime\coda-apple-android-out\jniLibs\`（可通过 `-OutDir` 覆盖）：

```text
jniLibs/
  arm64-v8a/
    libcoda_apple_core.so      # 纯 Rust 核心（16 KiB 页对齐，仅依赖 libc/libdl/libm）
    libcoda_apple_android.so   # JNI 胶水（16 KiB 页对齐）
  armeabi-v7a/
    libcoda_apple_core.so
    libcoda_apple_android.so
  x86_64/
    libcoda_apple_core.so
    libcoda_apple_android.so
```

已验证工具链：Android NDK r27c（`27.2.12479018`，API 26，clang 18）+ Rust `aarch64-linux-android` / `armv7-linux-androideabi` / `x86_64-linux-android`，所有 ELF `PT_LOAD` 段均按 `-z max-page-size=16384` 对齐以兼容 Android 15+ 16 KiB 页设备。

### 导出符号清单

- `libcoda_apple_core.so`（C ABI v3）：
  - `coda_apple_core_version`（返回 `3`）
  - `coda_apple_resolve_web_aac_to_file`
  - `coda_apple_decrypt_cbc2_to_m4a`
  - `coda_apple_decrypt_to_m4a`
  - `coda_apple_decrypt_fmp4`
  - `coda_apple_store_playback_proof`
  - `coda_apple_buffer_free`
- `libcoda_apple_android.so`（固定包名 `dev.codaomni.shared.CodaAppleNative`）：
  - `Java_dev_codaomni_shared_CodaAppleNative_nativeVersion`
  - `Java_dev_codaomni_shared_CodaAppleNative_nativeResolveAacToFile`
  - `Java_dev_codaomni_shared_CodaAppleNative_nativeDecryptCbc2ToM4a`
  - `Java_dev_codaomni_shared_CodaAppleNative_nativeDecryptToM4a`
  - `Java_dev_codaomni_shared_CodaAppleNative_nativeDecryptFmp4`

## 2. 在 `Coda-Omni` Android 中接入

1. **拷贝原生库**：将上述 `jniLibs/<abi>/libcoda_apple_core.so` 和 `libcoda_apple_android.so` 放入 `clients/android/shared/src/main/jniLibs/<abi>/`（或直接解压 GitHub Release 附带的 Android jniLibs 压缩包）。
2. **拷贝 Kotlin 绑定**：将 `native/apple-core/android/kotlin/CodaAppleNative.kt` 放到 `clients/android/shared/src/main/kotlin/dev/codaomni/shared/CodaAppleNative.kt`（包名必须为 `dev.codaomni.shared`）。
3. **检查 Gradle 打包配置**：
   ```kotlin
   android {
       sourceSets.getByName("main").jniLibs.srcDirs("src/main/jniLibs")
       defaultConfig {
           ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") }
       }
   }
   ```
4. **在插件宿主（QuickJS）挂载 `coda.apple`**：
   ```kotlin
   // 在 Dispatchers.IO 执行，禁止在主线程阻塞调用
   val outFile = File(context.cacheDir, "apple-drm/${trackId}.m4a").apply { parentFile?.mkdirs() }
   val rawJson = withContext(Dispatchers.IO) {
       CodaAppleNative.nativeResolveAacToFile(
           trackId = trackId,
           mediaUserToken = mediaUserToken, // 仅传内存值，不要写日志
           language = language.ifBlank { "zh-Hans-CN" },
           outputPath = outFile.absolutePath,
           maxBytes = 80L * 1024L * 1024L,
       )
   }
   val parsed = JSONObject(rawJson)
   if (parsed.optBoolean("ok", false)) {
       // 返回给 itunes 插件，随后由 Media3/ExoPlayer 播放本地 file:// URI
       mapOf("url" to outFile.toURI().toString(), "quality" to "aac-256")
   } else {
       // itunes 插件直接兼容 { ok: false, code, message }
       mapOf(
           "ok" to false,
           "code" to parsed.optString("code", "decrypt_failed"),
           "message" to parsed.optString("message", "Apple Music 音频解码失败"),
       )
   }
   ```
5. **插件侧行为**：`itunes v1.4.0` 插件会自动检测 `coda.apple.resolvePlayback` 与可选 `coda.apple.isAvailable('aac-256')`，优先走进程内 JNI 原生核心，**不会**尝试访问 `127.0.0.1:47900`；若请求 `alac`，直接返回 `quality_unsupported` 提示 ALAC 暂不可用。

## 3. 安全与资源边界

- `mediaUserToken` 与 FairPlay 内容密钥仅存在于 Rust 内存栈/堆中，绝不输出到 Logcat、异常文案或返回 JSON。
- 解码产物写入应用私有缓存目录（`context.cacheDir`），建议按 LRU 或 TTL 定期清理旧 `.m4a` 文件。
- 所有 JNI 方法均为同步阻塞操作，务必在 `Dispatchers.IO` 调用。
