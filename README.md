# Zhang 的 Orbis 插件订阅

个人 Orbis 连接器订阅目录。以后新增插件都放进这个仓库，订阅链接不变。

## 订阅链接

在 Orbis 里：我的 → 来源管理 → 订阅源目录 → 右上角「仓库」→ 输入下面任意一个 → 订阅 → 选择连接器、确认域名权限并安装。

国内可直连的镜像（订阅与插件 ZIP 下载都走它）：

```text
https://gh-proxy.org/https://raw.githubusercontent.com/zzh-ziyu/orbis-plugins/main/index.json
```

备用链接：

```text
https://cdn.jsdelivr.net/gh/zzh-ziyu/orbis-plugins@main/index.json
https://zzh-ziyu.github.io/orbis-plugins/index.json
https://raw.githubusercontent.com/zzh-ziyu/orbis-plugins/main/index.json
```

也可以直接输入仓库名：`zzh-ziyu/orbis-plugins`

如果添加时报「插件不能访问本机或局域网地址」，多半是 VPN/代理的 fake-ip DNS 把域名解析成了保留地址，Orbis 的防内网检查拦下了。换上面的 raw 链接或仓库名重试；还不行就给 `github.io`、`raw.githubusercontent.com` 设直连/真实 IP，或临时关 VPN 刷新一次。jsDelivr 镜像更新可能有缓存延迟。

## 插件列表

| 插件 | 说明 |
| --- | --- |
| 我的小说库 | 直连 GitHub 私有小说库仓库：`catalog.json` 驱动搜索/详情/版本列表，整本 TXT 交 Orbis 原生阅读器。插件内网页登录 GitHub，或填只读令牌。无需自建服务器。 |
| 爱丽丝书屋 | 全站浏览、搜索、分类/标签/状态筛选、章节阅读（阅读票据自动获取）；填入站点 access_token 后可看书架、读登录后章节，站点地址可切镜像域名。 |
| Emby | 连接自建 Emby 服务器：最新入库、按媒体库/类型筛选、剧集按季选集、直连优先附转码 HLS 与外挂字幕、收藏同步。局域网地址需开启插件信任模式。 |
| OneDrive 书库 | 浏览个人 OneDrive 目录（文件夹与 txt/epub 为条目，子文件夹在详情与相关里），整本阅读 txt/epub。cbz/pdf 等其他文件会在文件夹详情里列出，但暂不能在 Orbis 里读。 |

### 我的小说库配置

安装后在插件设置里填**私有书库仓库**（`owner/repo` 格式，分支默认 `main`；仓库根目录需有 `catalog.json` 书目数组，`files` 指向仓库内的 TXT 路径），然后二选一登录：

- **插件内网页登录（简单）**：点插件的「登录」，在 Orbis 内置网页里登录 GitHub，返回即可。会话 Cookie 由 Orbis 按插件隔离保存。注意这是完整的 GitHub 网页会话，权限大于只读令牌；GitHub 若拦截内置网页登录，改用下面令牌方式。
- **只读令牌（权限最小）**：在 https://github.com/settings/personal-access-tokens/new 新建细粒度令牌——Repository access 选 Only select repositories 并只选你的私有书库仓库，Permissions 里 Contents 设为 Read-only，填进插件设置「GitHub 只读令牌」。令牌不要写进任何仓库、不要发到聊天，不要用高权限经典令牌。填了令牌就优先用令牌，不再依赖网页会话。

本仓库是公开的，含插件代码、订阅索引和 `covers/` 封面镜像：没有书的正文、没有令牌、没有私有仓库名，私有书库仓库保持私有。但要说实话：封面图本身是公开的，文件名是书名+作者+首个文件路径的哈希——哈希只是不直白列出书名，知道（或猜到）某本书的书名、作者和路径的人可以算出文件名、取到封面并确认这本书在书库里。在意这一点的话，把插件设置「封面镜像仓库」(`coverRepo`) 改成自己的公开仓库（`owner/repo`，封面放其 `covers/<书ID>.jpg`），或填 `none` 关闭封面；`coverRepo` 留空时仅书库 owner 为仓库作者时才用默认镜像，其他人的书库不显示封面、不会串图。

网页登录模式下正文下载是否带 GitHub 会话 Cookie 尚未在真机验证；若点开书下到的是登录页或 404，改用只读令牌模式读正文。

### 爱丽丝书屋配置

不填任何东西就能浏览、搜索和读免费章节。书架和登录后章节需要账号令牌：站点登录带图片验证码、令牌存在浏览器 localStorage 里，插件接管不了登录表单，所以要手动复制一次——浏览器登录爱丽丝书屋后打开开发者工具，在 localStorage 里复制 `access_token`（建议连 `refresh_token` 一起，过期后插件会自动续期），填进插件设置或登录表单。令牌只填插件，不要提交仓库、不要发聊天。默认走永久地址 alicesw.com；打不开时在设置里把站点地址换成 alicesw.homes 或 alicesw5/8/3 镜像域名。自定义域名只接受插件已声明的模式（alicesw.com / alicesw.homes / alicesw1~20.homes 及其子域），填其他域名会被拒绝，令牌不会发往未声明的域名；站点换了新镜像域名时需要更新插件。

### OneDrive 书库配置

**网页登录（默认，无需注册应用）**：点插件的「登录」，在 Orbis 内置网页里登录微软账号，看到 OneDrive 文件列表后返回即可浏览、读 txt/epub。会话 Cookie 由 Orbis 按插件隔离保存；这是完整的微软网页会话，插件只读浏览、不会修改或删除文件。走的是 OneDrive 网页版内部接口（非官方公开 API），微软改版时可能暂时失效，届时改用下面的设备码方式。起始文件夹在插件设置里填（例如 `Archive/04_阅读`，留空从根目录浏览），它只是浏览起点。

**设备码登录（备选，官方 Graph 接口）**：在插件设置填了 Entra 应用 Client ID 后，登录自动改走设备码：

1. 打开 https://entra.microsoft.com → 应用注册 → 新注册。支持的账户类型选「任何组织目录中的账户和个人 Microsoft 账户」，重定向 URI 可不填。
2. 注册后记下「应用程序（客户端）ID」。在「身份验证」里把「允许公共客户端流」设为**是**。
3. 在「API 权限」里添加 Microsoft Graph 委托权限 `Files.Read` 和 `User.Read`（只读，不需要管理员同意）。
4. 插件设置填 Client ID 和起始文件夹，刷新令牌与 Client Secret 两栏留空。
5. 点插件的「登录」：Orbis 会显示微软设备代码和网址，在浏览器打开、输入代码、登录并同意，插件自动保存刷新令牌，之后不用再管。

设备码方式只读：只请求 `Files.Read`，不会修改或删除 OneDrive 里的任何文件。手动方式仍保留：在电脑上运行 `python3 scripts/onedrive_device_login.py --client-id <你的客户端ID>` 拿到刷新令牌填进设置（只填插件，不要提交仓库、不要发聊天）。

### Emby 配置

连接自建 Emby 服务器（视频）：发现页是最新入库，可按媒体库和电影/剧集筛选，剧集按季选集，直连优先、附转码 HLS 线路和外挂字幕，收藏与 Emby 同步。

1. 插件设置填服务器地址，例如 `http://192.168.1.10:8096`（只填 IP:端口也行）或 `https://emby.example.com`。不填时默认连 `https://c2.zdz.plus`（仓库作者自用的服务器）；不是你的服务器就务必改成自己的，登录表单会明示实际将连接的地址，确认无误再输密码。改了服务器地址后旧会话自动失效，需要重新登录，旧服务器的凭据不会发往新地址。
2. 非默认的公网 https 地址、局域网或 http 地址：在插件详情开启**信任模式（宽松网络）**，否则 Orbis 沙箱会按插件声明的域名拦截。http 是明文传输，密码和令牌在局域网里可被窃听，只在可信网络里用。
3. 点插件「登录」用 Emby 用户名密码登录（推荐）；或者在设置填 Emby 后台创建的 API 密钥（可再填用户 ID 指定浏览身份，留空则用服务器第一个用户）。注意 API 密钥模式下密钥会出现在封面/播放/字幕 URL 里，URL 进缓存、日志或截图即泄露整台服务器管理权限，能用账号登录就别用管理员密钥。

## 新增插件

1. 新建 `plugins/<插件名>/manifest.json` 和 `plugins/<插件名>/index.js`（格式见 [orbis-connector-starter](https://github.com/Hi-Orbis/orbis-connector-starter)）。
2. 运行 `python3 scripts/build_index.py`，生成 `dist/<插件ID>.zip` 并更新 `index.json`（含 SHA-256 和大小）。
3. 把 `plugins/`、`dist/`、`index.json` 一起提交推送。订阅端刷新即可看到新插件或新版本；更新已有插件时记得递增 `manifest.json` 的 `version`。
