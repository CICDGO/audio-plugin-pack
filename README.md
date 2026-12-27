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

## Apple Music 会员播放

安装更新的插件后，在支持 `profile.playback.webPlayer` 的 Coda-Omni Web 端重新搜索歌曲或刷新资料库。点曲名旁或底部播放栏的「会员播放」，在 [Apple 官方播放器](https://artists.apple.com/support/1117-apple-music-marketing-tools) 登录有有效订阅的账号，再点播放。若浏览器限制第三方登录或受保护媒体，点「前往 music.apple.com 播放」打开同一曲目。订阅状态和曲目在账号地区的可用性由 Apple 确认。

- 登录资料库后优先使用账号地区。未确认地区时按中国大陆生成播放链接，公开搜索使用港区目录补充结果。个别曲目可能在当地未上架。
- 播放器自行管理登录与播控，关闭后停止播放。插件不会把资料库凭据传给播放器。普通播放按钮、原生端及旧宿主仍通过音频接口试听，试听结果始终标记为 `isTrial`。私人上传且没有公开目录编号的曲目不显示会员入口。
- 开发时运行 `npm run build` 后安装 `dist/packages/itunes.codaplugin`，构建器会将目录转换模块合并到单文件入口。
- 上线验收时，用已订阅的测试账号播放一首超过两分钟的可用曲目，确认能超过试听区间并跳到结尾。再验证未订阅账号、跨区不可用曲目、关闭播放器和重新登录。

## 可选的 MusicKit 资料库授权

默认静态包不会启用直接授权。没有开发者配置时，插件保留公开内容和已有凭据入口，并说明当前状态。配置完成后，安装更新的插件即可在支持该能力的客户端内发起授权。服务提供方负责账号密码、双重验证和授权确认，插件使用返回的音乐访问令牌校验账号所在地区和读取歌单。该授权不代表会员或完整播放权限。

1. 运营方在 [Apple Developer](https://developer.apple.com/musickit/) 创建音乐服务标识和对应私钥，按 [开发者令牌说明](https://developer.apple.com/documentation/applemusicapi/generating-developer-tokens) 配置签名。私钥只挂载在服务端仓库和静态目录之外，不进入镜像、插件、客户端或日志。
2. 将 Node 服务放在独立的 HTTPS 来源之后。反向代理保留原始 `Host`，仅把 `/auth/itunes/` 及其下的路径转发到服务，关闭缓存。授权页不能加载其他不受信任的站点内容、统计或第三方脚本。授权站点与 Web 播放器应使用不同来源。
3. 设置以下环境变量后执行 `npm start`。启动时会重建目录，将公开 HTTPS 来源及其主机白名单写进独立插件。发布配置变更时同步更新插件版本并重新分发。只托管静态目录时，使用相同的 `MUSICKIT_AUTH_ORIGIN` 执行 `npm run build`，授权服务仍需单独在线运行。

| 变量 | 用途 |
| --- | --- |
| `MUSICKIT_AUTH_ORIGIN` | 独立 HTTPS 来源，例如 `https://auth.example.org`，不含路径 |
| `MUSICKIT_TEAM_ID`、`MUSICKIT_KEY_ID` | 对应开发者团队和 MusicKit 密钥标识 |
| `MUSICKIT_KEY_FILE` | 只读私钥文件的本机路径，例如 `/run/secrets/music.p8` |
| `MUSICKIT_WEB_ORIGINS` | 允许接收授权结果的 Web 播放器 HTTPS 来源，英文逗号分隔。默认只允许原生应用 |
| `PUBLIC_BASE_URL` | 分发服务的公开地址。若通过代理分发插件，应明确设置 |

授权页使用[官方 MusicKit JS](https://js-cdn.music.apple.com/musickit/v3/docs/iframe.html?path=/story/user-authorization--page)。开发者令牌有效期 30 分钟，限定授权来源，临近过期自动刷新。用户授权结果只在当前窗口与请求方之间传递。插件直接请求官方 API，不把用户音乐令牌发到 Hub。若宿主配置了远程 Bridge，验证和会话存储由该 Bridge 执行。请确认 Bridge 可信。授权失败时不会把新凭据改发到旧接口。

`npm run verify` 使用临时密钥和模拟 SDK 检查页面回调、取消、过期、来源校验、拒绝访问和资料库同步。上线前仍需在配置好的 HTTPS 站点上用测试账号核对官方登录、双重验证、订阅权限、退出和撤销授权。

## 自动化 CI 校验

本仓库已配置 `.github/workflows/verify-plugins.yml`，在每次 Push / PR 以及每日定时巡检时自动执行：

1. **构建与契约门禁**：校验全部 `plugin.json`、`hosts` 白名单覆盖（防止类似 `host-denied` 静默中断登录/接口）、沙盒内实际注册的能力方法完整度、输出全平台对标矩阵，并确保 `dist/` 产物与源码完全同步。
2. **全平台实网冒烟**：自动在隔离沙盒内实测各平台推荐、热搜、搜曲/歌手/专辑/歌单、详情、歌词与评论；如在仓库 Secrets 中配置了 `CODA_TEST_COOKIE_NETEASE` / `CODA_TEST_COOKIE_QQMUSIC` / `CODA_TEST_COOKIE_KUGOU` / `CODA_TEST_COOKIE_BILIBILI` / `CODA_TEST_COOKIE_ITUNES`，还会一并验证登录态资料与云端歌单同步。

## 免责声明

本仓库扩展包仅供学习交流与开放协议测试使用，插件脚本在用户选择的运行环境中执行。分发服务不提供音频流代理，授权服务不接收用户账号密码或音乐访问令牌。请严格遵守各服务提供方的用户协议与适用法律法规。
