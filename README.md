# Zhang 的 Orbis 插件订阅

个人 Orbis 连接器订阅目录。以后新增插件都放进这个仓库，订阅链接不变。

## 订阅链接

在 Orbis 里：我的 → 来源管理 → 订阅源目录 → 右上角「仓库」→ 输入下面任意一个 → 订阅 → 选择连接器、确认域名权限并安装。

```text
https://zzh-ziyu.github.io/orbis-plugins/index.json
```

备用（直连 GitHub 原始文件）：

```text
https://raw.githubusercontent.com/zzh-ziyu/orbis-plugins/main/index.json
```

也可以直接输入仓库名：`zzh-ziyu/orbis-plugins`

## 插件列表

| 插件 | 说明 |
| --- | --- |
| 我的小说库 | 直连 GitHub 私有小说库仓库：`catalog.json` 驱动搜索/详情/版本列表，阅读时换 GitHub 临时签名链接，整本 TXT 交 Orbis 原生阅读器。无需自建服务器。 |

### 我的小说库配置

安装后在插件设置里填两项：

1. **私有书库仓库**：`owner/repo` 格式，填你自己的私有小说库仓库，分支默认 `main`。仓库根目录需有 `catalog.json`（书目数组，含 `title/author/category/status/tags/note/files` 等字段），`files` 指向仓库内的 TXT 路径。
2. **GitHub 只读令牌**：在 https://github.com/settings/personal-access-tokens/new 新建细粒度令牌——Repository access 选 Only select repositories 并只选你的私有书库仓库，Permissions 里 Contents 设为 Read-only。令牌只填进 Orbis 插件设置，不要写进任何仓库、不要发到聊天。不要用高权限经典令牌。

本仓库是公开的，但只含插件代码和订阅索引：没有书、没有令牌、没有私有仓库名。私有书库仓库保持私有，插件凭你填的只读令牌访问它。

## 新增插件

1. 新建 `plugins/<插件名>/manifest.json` 和 `plugins/<插件名>/index.js`（格式见 [orbis-connector-starter](https://github.com/Hi-Orbis/orbis-connector-starter)）。
2. 运行 `python3 scripts/build_index.py`，生成 `dist/<插件ID>.zip` 并更新 `index.json`（含 SHA-256 和大小）。
3. 把 `plugins/`、`dist/`、`index.json` 一起提交推送。订阅端刷新即可看到新插件或新版本；更新已有插件时记得递增 `manifest.json` 的 `version`。
