# musicdl 与当前插件音源解析对比

参考仓库：[CharlesPikachu/musicdl](https://github.com/CharlesPikachu/musicdl)，核对提交 `e204b2e2c3592d577b8e8443a407a2819dc07882`（2026-11-20）。仅对比音源发现、解析与取流，不比较下载器 UI、文件标签写入等能力。

## 总结

两个项目的定位不同：

- **musicdl** 是下载器：`search()` 时就会为每个搜索结果解析直链，逐个尝试官方接口和大量第三方解析接口，探测 URL 有效后才保留结果，随后下载文件。它支持更多平台音质和匿名兜底，但没有统一的详情、歌词、评论、资料库同步和插件契约。
- **当前插件集** 是宿主插件：搜索只返回元数据，播放时再走 `getAudioSource`；音质档位、试听标记、登录态和歌单同步都有明确结构，并避免依赖不稳定的第三方账号池。本轮已补齐共享平台的官方取流、解码和回退能力，并新增 Audius、ccMixter 两个开放平台；仍未移植 musicdl 的第三方匿名解析接口和其他小众平台。

## 逐平台对比

| 平台 | musicdl 的解析方式 | 当前插件实现 | 主要差距与建议 |
| --- | --- | --- | --- |
| 网易云 | 官方 `cloudsearch`；官方 EAPI `player/url/v1` 按档位取流；另串行尝试 20+ 个第三方 VIP/SVIP 解析接口，所有结果都只保留 URL 探测通过的项 | 官方 `cloudsearch`；普通表单取流失败或仅返回试听时自动重试官方 EAPI；六档音质至 `jymaster`；二维码/短信登录、评论、AMLL/TTML 歌词、资料库与每日推荐 | 本轮已补官方 EAPI 取流重试；仍无第三方匿名兜底，这是有意保留的账号与稳定性边界 |
| QQ 音乐 | 官方 mobile `musicu` 搜索；`GetVkey` 循环尝试多档音质，可选用加密端点 `GetEVkey`；无 Cookie 时尝试十余个第三方接口；每个结果探测后入队 | 官方搜索 + smartbox 兜底；`GetVkey` 批量请求 FLAC/320/128/M4A，自动补 `mediaMid`；识别试听和加密 `.mflac/.mgg`，不尝试解密；扫码/微信登录、QRC/TTML 歌词、评论、资料库 | 官方链路细节上已比较完整。主要差距是无匿名第三方兜底，以及没有 `GetEVkey`（本插件策略明确不碰加密音频，不建议打开）。可补取流 URL 探测和失败档位回退 |
| 酷狗 | `songsearch_v2` 搜索；官方 `getSongUrl` + `trackercdn` v2 取流；再尝试约 10 个第三方接口 | mobile 搜索失败自动回退 `song_search_v2`；登录后走 V5/V6，失败再用官方 `trackercdn` v2；支持 `sqHash/hqHash`、320/128、试听识别、设备/签名参数；扫码/短信登录、评论、KRC 歌词、资料库 | 官方搜索、V5/V6 与 trackercdn 回退已齐；仍无第三方匿名解析 |
| 酷我 | 官方搜索；官方 mobi `convert_url2` 循环请求多档（含 FLAC）；少量第三方兜底；`m.kuwo.cn` 元数据失败时回退 H5 HTML 解析 | 搜索保持快速协议；取流改为官方 mobi `convert_url2`（无损 FLAC、320K、128K），并保留 `antiserver` 兜底；新增 Cookie 校验、账号歌单与喜欢同步 | 无损/320K/128K、加密查询参数与资料库已补；仍无第三方匿名兜底，官方未返回时的元数据 H5 回退尚未接入 |
| 咪咕 | 官方搜索；官方 `listen-url/h5/v2.4` 按格式大小排序取流，跳过 `Z3D` 加密格式；响应带 `signature: 1` 时做异或流解密；失败回退 `listenSong.do` | 官方搜索；`listen-url/v2.4` 带登录头，支持 `signature: 1`/MAGIC 二进制响应解码；策略接口失败后用 `listenSong.do` 探测兜底；有资料库/歌词/评论 | 加密响应与 listenSong 回退已补；仍以固定 SQ/HQ/PQ 档位为主，未按曲目 rateFormats 全量枚举 |
| 哔哩哔哩 | 视频搜索；对投稿所有分 P 调 `playurl(fnval=16)`；按 FLAC → 杜比 → DASH 音轨顺序取最高带宽/最大文件，并保留备用 URL | 视频搜索后并发展开前几个投稿的多 P；播放优先 FLAC → 杜比 → DASH，支持 `backupUrl`；有登录、收藏夹、评论 | 多 P、FLAC/杜比、备用 URL 已补；仅在公开接口返回对应音轨时可用，未登录仍会回退高码 AAC |
| 汽水音乐（Soda） | 官方 `luna/search/track`；非会员用 SEO 页试听；会员走 `/luna/pc/track_v2` 拿 `PlayInfoList + PlayAuth`，下载后用 `SpadeDecryptor/AudioDecryptor` 解密；另有第三方解析 | 公开 SEO 档位保留；新增 `original` 会员原声档位：Hub 请求 `track_v2/url_player_info/PlayInfoList`，移植 Spade key 提取与 CENC 样本解密，输出 MP3/M4A/FLAC 与 Range 流 | 官方会员取流与 Spade 解密已补；仍需用户提供汽水网页 Cookie/设备头，且未接第三方解析 |
| Apple Music | 非会员走 iTunes 预览；会员用 `media-user-token` 走 `webPlayback` legacy AAC；旧曲目用本地 Widevine CDM 解密；FairPlay legacy AAC 由本地 Kotone SPC + Apple CKC 解密 | 统一纯 Rust 原生核心 `native/apple-core/`（C ABI v3，内置 Kotone FairPlay SPC/CKC、`cbc2` 解密与 Faststart M4A 重封装、零 Python/FFmpeg/wrapper），同时服务 Windows Hub 与 Android 独立 JNI（`coda.apple`）；Hub 保留 Python worker 作为旧 Widevine-only 曲目兼容回退。默认 VIP 档位为 `aac-256`。 | **ALAC 无损暂不可用**：Apple 服务端当前阻断全新本地设备匿名 Store 注册（`startMachineProvisioning` 0 字节断连），ALAC 已默认暂停（插件列表不展示、显式请求返回 `quality_unsupported`）；Windows/Android 均以纯本地 AAC 256K 交付。 |
| Audius | 官方开放 API 搜索与 `/tracks/{id}/stream` | 新增独立 Audius 插件：趋势推荐、歌曲/UP 主搜索、艺术家详情、歌单详情、热词与官方音频流 | 已接入；暂未接歌词/评论/登录等 Audius 非公开能力 |
| ccMixter | 官方 XSPF 搜索与 `<location>` 音频流，支持知识共享许可 | 新增独立 ccMixter 插件：XSPF 搜索、推荐、热词、许可信息与官方音频流 | 已接入；暂未接艺术家/专辑详情 |

## 搜索与播放架构差异

1. **解析时机**：musicdl 在搜索阶段就为每条结果换取直链并验证，搜索慢但结果基本都是可下载的；当前插件搜索和取流分离，界面响应更快，但可能展示暂时不可播的曲目。
2. **失败回退**：musicdl 用大量第三方接口兜底，能在无 Cookie 时拿到一部分会员曲目；当前插件主要依赖官方接口和用户自己的登录态，可预测性和账号边界更清楚。
3. **音质选择**：musicdl 多数平台是“从高到低逐个尝试，拿到第一个有效文件”；当前插件现在覆盖网易云/QQ/酷狗/酷我/咪咕/汽水/Apple/B 站的高品质数组，并保留试听识别与账号权限档位；相比 musicdl 多了统一音质声明和 Range 流。
4. **会员权限**：musicdl 的匿名兜底不等于用户会员；当前插件的 `vip_required`、`login_required`、`isTrial` 语义更适合多端统一展示，也更适合按账号权限计费和使用。
5. **安全边界**：参考项目在源码里包含大量第三方接口密钥、固定 Cookie 和临时域名；这些不适合直接复制到插件，且大部分域名不在宿主白名单内。建议只移植官方接口逻辑和可验证的解密算法。

## musicdl 有、当前插件没有的平台

参考项目的 `musicdl/modules/sources` 还包含：

`bodian`、`deezer`、`fivesing`、`fma`、`jamendo`、`jiosaavn`、`joox`、`moov`、`opengameart`、`qianqian`、`qobuz`、`soundcloud`、`spotify`、`streetvoice`、`suno`、`tidal`、`wikimediacommons`、`youtube` 等。

`audius`、`ccmixter` 已在本轮接入为独立插件；其余平台大多需要额外的官方客户端凭据、账号协议或第三方解析服务。

另有 18 个 `thirdpartysites` 站点解析器。它们大多依赖网页抓取或第三方服务，不能直接套用当前插件的 `recommendations/search/catalog/auth/library` 契约，需要单独做适配与域名白名单。

## 本轮已补齐

1. **汽水音乐会员链路**：`track_v2 → PlayInfoList/PlayAuth → Spade/AudioDecryptor` 已放入 Hub 解码服务，插件输出普通 Range 音频流。
2. **酷我**：已接官方 mobi `convert_url2`，补 FLAC/320K/128K、官方查询参数加密、Cookie 校验和云端歌单。
3. **哔哩哔哩**：已补 FLAC/杜比数组、备用 URL、多 P 展开和 `cid` 直达。
4. **咪咕**：已补 `signature: 1`/MAGIC 响应解码和 `listenSong.do` 兜底。
5. **网易云**：已补官方 EAPI 取流重试（普通表单空/试听时触发）。
6. **酷狗**：已补 `trackercdn` 官方回退和 `song_search_v2` 备用搜索。
7. **Apple Music**：落地共享纯 Rust 原生核心 `native/apple-core/`（C ABI v3，零 C++ SDK/Python/FFmpeg），通过 `media-user-token` + 本地 Kotone FairPlay SPC/CKC + `cbc2` 解密重封装统一支持 Windows Hub 与 Android 独立 JNI（`arm64-v8a` / `armeabi-v7a` / `x86_64`），并保留 Python worker 作为旧 Widevine 曲目兼容回退；**ALAC 无损因 Apple 端阻断全新本地设备 Store 注册已明确标为暂不可用并默认暂停**。
8. **平台扩展**：新增 Audius、ccMixter 独立插件，目前共 10 个插件。

## 仍保留的边界

- 不复制 musicdl 里的第三方匿名解析接口、固定令牌和临时域名，避免不可控的账号池与供应链风险；需要时再按平台单独评审。
- 除 Audius、ccMixter 外，musicdl 独有平台尚未逐一移植；其中大多数依赖第三方解析或受保护客户端协议。
- Apple 纯本地：会员整曲 **AAC 256K** 已由共享纯 Rust 核心（Windows Hub + Android 独立 JNI）统一承载，并保留 Python Widevine 回退；**ALAC 无损暂不可用**（Apple 端阻断全新本地设备 Store `startMachineProvisioning`），默认暂停且插件不会误标可用。当前不依赖 wrapper 或任何第三方在线解码服务。
