# X → Obsidian PoC

支持 **自动轮询书签 → 仅增量入队 → 正文提取 → Markdown → 本地图片 → Obsidian 属性 → 可选中文翻译与原文对照**。
使用 Node.js + curl。读取私人书签需要你本机的 X 登录态；已验证的两个公开内容样例不需要 Cookie。无需付费 X API 或运行中的 Obsidian。
目前已验证指定样例及一次真实新增书签，不能据此承诺所有 X 页面都可匿名读取。

## 自动监听：首次只建基线，之后只处理新增

前台运行：

```sh
npm run watch
```

打开 <http://127.0.0.1:8765>，按页面说明从 X 开发者工具 Network 复制 **Bookmarks GET 请求 → Copy as cURL (bash)**，粘贴到本机配置页，点击“验证并启动增量监听”。不要把该请求贴到聊天、终端命令行或代码文件中。

程序仅解析这段文本，不执行命令。只提取 Bookmarks 请求地址与必要请求头，去除分页游标和无关 Cookie。登录凭据不会在页面、日志或进程命令行回显，仅发往 `https://x.com`，不跟随带认证请求的重定向。

正文优先匿名读取。X 返回空页面或截断的正文时，后台会用同一份已保存的 X Cookie 重试原帖。

行为：

- 首次分页读取已有书签的 ID，建立基线，**不抓取历史正文、不下载历史图片**。基线完成后才开始处理新发现的书签。大型收藏库可能需要多轮扫描。
- 默认每 300 秒检查一次。每轮最多 5 页；未扫完会保存游标，30 秒后续扫。增量扫描遇到一整页已知 ID 或列表结束后，把本轮新增 ID 原子写入持久队列。
- 按帖子 ID 判断增量，**不按发帖时间**。今天收藏很早的文章也会处理；已经记录过的同 ID 取消收藏后再次收藏不会重复写入。
- 一轮最多处理 10 个任务。抓取、图片失败按 1 分钟起、最多 1 小时的退避时间等待后续轮询重试。取消收藏不会删除本地笔记。
- 自动同步要求图片全部下载成功才发布笔记，避免将缺图任务误判为完成。笔记以临时文件加原子链接发布，不覆盖同名笔记。
- 队列在抓正文前落盘；重启恢复扫描和任务。如果进程在笔记写入后、任务完成标记前退出，下一轮发现笔记已存在就跳过，不覆盖。
- 登录过期、接口响应格式变化或明显接口错误会暂停书签请求。重新复制当前 Bookmarks 请求到本机页面可以更新参数并重试。不会把登录页或错误 JSON 当作空收藏列表。

macOS 登录后自动运行：

```sh
npm run service -- install
npm run service -- status
npm run service -- stop
```

`install` 注册本项目独有的 LaunchAgent，立即启动，并在 macOS 登录后自动启动；电脑需保持运行和联网。
`stop` 停止本次登录会话的服务，下次登录仍会启动。如需永久停用，停止后删除终端安装输出对应的 `~/Library/LaunchAgents/com.xmarks-to-obsidian.*.plist`。
不要同时运行前台监听和 LaunchAgent；同一状态目录有进程锁。

### 系统开机自启（无需登录用户桌面）

通过 launchd 运行时，控制台的「重启后台」会等待当前同步与翻译结束，再由 launchd 启动新进程。页面会在服务恢复后自动刷新。

`npm run service -- prepare-boot` 会生成并校验 `.local/install-boot-service.sh` 和私有的系统 plist，然后输出一条 `sudo /bin/bash ...` 安装命令。准备命令本身不切换正在运行的服务；需要在本机终端执行输出的安装命令，完成管理员授权。

安装器将任务放入 `/Library/LaunchDaemons/`，设置 `RunAtLoad`，通过 `UserName` 以准备配置时的普通用户身份运行。会捕获当前代理环境和本机直连规则，因此系统启动不依赖登录 shell 设置。安装成功后将旧登录启动项备份到 `.local/` 并移出 LaunchAgents，避免两个实例并存；失败会尝试恢复原服务。[Apple 的 LaunchDaemon 说明](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)

安装后用 `npm run service -- status` 查看模式和进程。系统服务的重启、停止需要管理员权限，命令中的服务标签以项目实际输出为准：

```sh
sudo launchctl kickstart -k system/com.xmarks-to-obsidian.49d93e15
sudo launchctl bootout system/com.xmarks-to-obsidian.49d93e15
```

`bootout` 仅停止当前运行，下次开机仍启动。需要更新系统启动配置（如代理地址）时重新执行 `prepare-boot` 和生成的安装命令。不要移动项目或 Node 可执行文件；服务使用其绝对路径。是否能在未登录时联网还取决于网络和所用代理服务是否已启动。

后台服务以 `--use-env-proxy` 启动 Node，使翻译和连接测试读取继承的 `HTTP_PROXY/HTTPS_PROXY`（或小写版本）。安装器会保留已有 `NO_PROXY/no_proxy` 规则并追加 `localhost/127.0.0.1/::1/[::1]`，使本机服务直连。规则只写入本项目 LaunchAgent，不修改系统全局环境；curl 抓取也继承同一套代理与直连规则。代理地址仍来自 launchd 环境，修改启动环境后需重启服务；仅在终端 shell 配置文件里设置变量不会自动影响 LaunchAgent。

本地配置位于 `.local/`（Git 已忽略）：

| 文件 | 用途 |
| --- | --- |
| `config.json` | Vault、目录、轮询间隔和批次限制；目录在页面保存后立即生效，其他手工修改需重启 |
| `credentials.json` | 必要登录字段；明文存储，文件权限 0600，目录权限 0700 |
| `state.json` | 已见 ID、分页检查点、待处理/已完成任务与错误码 |
| `llm.json` | 多套翻译服务配置及密钥，0600 权限；通过本机页面修改 |
| `translation-state.json` | 独立翻译任务、原文快照、分批检查点与错误码，0600 权限 |
| `service.log` / `service.error.log` | 运行状态与错误码，不记录请求、Cookie 或响应正文 |

默认仍为项目 `output/vault/Inbox/X`，图片为 `output/vault/attachments/x/`。

### 配置输出目录

本机页面的“输出目录”可配置：笔记库绝对路径（支持 `~/`）、笔记子目录和图片子目录（均为库内相对路径）。保存时创建并验证可写目录，立即生效，不用再次重启。中文译文与原文保存在相同笔记目录；不再生成 `Originals` 额外备份；抓取报告保存在项目 `.local/reports/<目录标识>/<id>.report.json`。

切换目录只改变之后归档任务的目标位置，保留已有书签基线、去重和队列。已有笔记、图片不移动或复制；旧的待翻译任务仍在原文所在目录完成，避免图片相对路径失效。“翻译当前目录已有笔记”仅扫描新选择的笔记目录。若希望迁移已有笔记，可另行处理，不要直接改配置文件绕过页面的状态更新。

目录变更使用 `.local/output-change.json` 恢复日志；若保存途中进程退出，下次启动会完成配置与状态更新。校验失败不切换配置（已创建的空目录可能保留）。目录若通过符号链接指向库外，会拒绝保存。
会话以 `auth_token` 的 SHA-256 指纹绑定状态，防止换账号时把旧收藏误当增量。相同 token 的请求参数/ct0 更新可直接保存；**重新登录使 auth_token 改变时，当前版本需要新的状态目录重新建立基线**，旧笔记和旧队列不会自动迁移。可停止旧服务后使用 `npm run watch -- --state-dir .local/new-session`；新目录默认也保存到测试 Vault。

手动执行一轮（先停后台服务）可用 `npm run sync`。未配置 X 且未启用 Web Clipper 时会报告 `SETUP_REQUIRED`。

本地实测记录不随源码发布；可运行 `npm test` 验证归档、同步与翻译流程。

### Obsidian Web Clipper 增量归档

在[本机控制台](http://127.0.0.1:8765/)的「Web Clipper 目录监听」中启用监听，填写笔记库内的相对目录并保存。默认监听 `Clippings`，外语原文放在 `50_Resources`。监听目录应专用于剪藏，不能与任何输出目录相同。无需配置 X 登录态。

在各设备上把 Web Clipper 的保存位置设为同一目录。手机或其他电脑上的剪藏需要先同步到运行后台的电脑。请保存为新建的 Markdown 文件，在开头的 YAML 属性中提供 `url` 或 `source` 网页地址（HTTP 或 HTTPS）。后台处理文件中的正文，无需再次访问原网页。

```markdown
---
title: Example article
url: https://example.org/article
tags: [reading]
---

Article text goes here.
```

- 仅检查目录第一层的非隐藏 `.md` 文件。首次启用、切换目录或恢复监听时，跳过目录里已有的未登记文件。后台重启后会继续处理停机期间新增的文件。编辑已登记的历史文件不会触发归档。
- 空闲时约每 10 秒检查一次，连续两次内容一致后处理。根据网页地址去重，忽略锚点和常见跟踪参数。状态保存在 `.local/clipper.json`。控制台显示最近检查时间、处理计数和错误，缺少属性或正文时可以补全文件，后台会重试。
- 剪藏文件保留在原处。中文文章在笔记输出目录生成带摘要的笔记，外语文章另存原文，并在笔记输出目录生成带摘要和原文链接的中文译文。使用现有翻译开关、模型顺序及配图翻译设置，备用模型也可能收到文章内容。
- 标准 Markdown 图片支持库内相对路径和公开网络地址，按输出配置保存到图片目录。下载不携带登录信息，失败时保留链接。原图和译图分开存放。

## 运行

需要 Node.js 22+ 和 curl。在本项目目录执行：

```sh
npm ci --ignore-scripts
npm run clip -- 'https://x.com/addyosmani/status/2117512471930167377'
npm run clip -- 'https://x.com/xiaojingcanxue/status/2118065161290616833'
npm test
node src/verify-samples.mjs
```

默认输出是项目内的 `output/vault/`，不会自行查找或修改正式 Obsidian Vault。
可在 Obsidian 中将此目录作为测试库打开，或把完整目录结构复制到测试库。

指定路径与标签：

```sh
npm run clip -- 'https://x.com/USER/status/ID' \
  --vault '/absolute/path/to/test-vault' \
  --notes 'Inbox/X' \
  --attachments 'attachments/x' \
  --tag 'X收藏' --tag 'AI'
```

`--notes` 和 `--attachments` 必须在 Vault 内。不要把不可信符号链接目录用作输出路径。
标签由参数提供，本轮不做 AI 标签生成。

离线重放已保存的 HTML（仍会联网下载尚未归档笔记的图片）：

```sh
npm run clip -- 'https://x.com/addyosmani/status/2117512471930167377' \
  --html output/raw/2117512471930167377.html
```

普通外链文章 URL 走 Mozilla Readability 提取；本轮尚待用户的真实外链样例验证。

## 输出

```text
output/
  raw/<id>.html                     原始公开 HTTP 响应
  verification.json                两条真实样例的正文与图片校验结果
  vault/
    Inbox/X/<文章标题>.md          阅读笔记，使用本地图片相对路径
    attachments/x/<id>/<hash>.*     图片，按实际文件签名识别扩展名
```

笔记包含 `tags`、`source`、`created`、`aliases`、`author`、`tweet_id` 等属性。
阅读笔记按文章标题命名；同名文件存在时附加 `(ID)`，不覆盖其他笔记。非法文件名字符转换为对应全角字符，过长标题按文件系统字节限制截短，完整标题仍保留在正文和别名中。去重读取属性中的 `tweet_id/archive_id`，不依赖文件名；兼容旧数字文件名和用户手动改名。图片、原始响应及备份仍按 ID 管理。
`created` 是保存时间，ISO 8601 UTC 格式，并非发帖时间。
`original_language: zh` 为中文字符占比启发式判断；其他内容暂记 `und`（未判定）。
英文样例 `translation_status: pending`；中文样例 `not-needed`。

## 多服务中文翻译

打开本机 [配置页](http://127.0.0.1:8765/)，在“中文翻译”中操作：

后台重启后，新版页面会自动更新过期的表单验证令牌，并仅在操作尚未执行的 CSRF 拒绝时重试一次，保留输入。升级前已打开的旧页面需刷新一次。

1. 展开“添加翻译服务”，填写名称、接口类型、Base URL、模型 ID 和 API Key。可保存多套配置，留空密钥可保留原密钥；更换接口地址或类型须重新输入密钥。
2. 保存后点击该服务的“测试连接”，会发送一次短请求。保存配置本身不调用 LLM。
3. 选择“首选服务”、勾选“启用自动翻译”，保存设置。非中文新增笔记会进入独立翻译队列，原文先保存成功，翻译失败不会导致收藏正文丢失。
4. 如需处理已保存的英文样例，点击“翻译当前目录已有笔记”。按属性识别已归档笔记，支持标题和旧数字文件名；不抓取历史书签，不覆盖已有译文。

支持的接口：

| 类型 | Base URL 示例 | 请求方式 |
| --- | --- | --- |
| OpenAI 兼容 | `https://api.openai.com/v1` 或服务商提供的地址 | Chat Completions；多数兼容服务使用 `max_tokens`，OpenAI 新模型可选择 `max_completion_tokens` |
| Claude / Anthropic | `https://api.anthropic.com/v1` | Messages API |
| Gemini | `https://generativelanguage.googleapis.com/v1beta` | GenerateContent |
| 本机 OpenAI 兼容服务 | `http://127.0.0.1:端口/v1` | 支持免密；远程服务要求 HTTPS 和密钥 |

模型 ID 由你填写，不强制绑定具体型号。参考协议：[OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)、[Claude Messages](https://platform.claude.com/docs/en/api/messages/create)、[Gemini GenerateContent](https://ai.google.dev/api/generate-content)。Azure 特有认证、Responses-only 模型与其他私有协议暂不支持。

翻译产物：

```text
Inbox/X/<文章标题>.md            原文阅读笔记，使用本地图片
Inbox/X/<翻译后的标题>.zh-CN.md  中文译文，链接原文，末尾可展开原文嵌入对照
```

译文继承 `tags/source/created/aliases` 等属性，补充中文标题别名及 `language/translated_at/translation_provider/translation_model/original_note`。原笔记中的状态属性保留归档时的值；当前翻译结果以中文文件及配置页队列为准。中文文件与原文在同目录，默认共用本地图片，不重复下载。

长文按行保持段落位置，分批翻译。代码、图片和链接目标用占位符保护；输出必须包含完整的分段 ID 和占位符，截断或缺失会失败并重试。成功批次按模型配置独立保存检查点，重启后可继续同一模型的进度；切换到其他模型使用独立缓存，不混合不同模型的译文。只在全部完成后原子发布中文文件，不覆盖人工修改。此校验保证结构，不能保证模型每句话都准确；译文提供原文对照。

配置与队列：`.local/llm.json` 存多套服务（含明文密钥，0600 权限）；`.local/translation-state.json` 存任务、原文快照、已完成批次和错误码（0600）。页面和状态只返回是否有密钥，不回显密钥。启用前不发送文章；启用后先尝试首选服务，失败立即按保存的顺序尝试其余配置，成功即停止。所有配置均失败时，任务保留并按原有退避机制稍后重试；每轮每个配置最多尝试一次（长文每个模型仍分批请求）。页面显示实际顺序，修改配置不会改变顺序。连接测试只调用对应配置。译文属性记录实际成功的服务与模型，原文始终保留。中文判断仍为启发式，混合语言可能需要人工核对。

### 英文配图翻译（macOS 实验功能）

在“中文翻译”里打开“英文配图翻译”下拉框，选择一个已配置的模型，填写可选的英文保留词（例如 `OpenAI, Claude Code, Apple`），保存翻译设置。默认关闭。自动翻译开启后，仅在生成新的中文译文时处理配图，已有笔记与原图保持不变。

- 首次使用需要 Xcode Command Line Tools，后台用 `swiftc` 在运行目录编译本机工具。macOS Vision 识别文字位置，只将候选文字和保留词发送给指定模型。图片本身留在本机。配图单独调用模型，可能增加时间和费用，不自动转发给备用模型。
- 优先处理本项目归档的独立成行的静态图片。适合纯色背景上的横排图注。会要求模型保留专名，并检查词表、缩写与数字。OCR 和模型都可能出错，建议把容易误译的名称加入保留词。
- 放不下、底色复杂、文字过密、竖排或校验失败的标注可能保持英文。生成成功的图片保存为原图旁的 `<原图哈希>.zh-CN.<译图哈希>.png`，只替换中文笔记里的对应链接。处理失败不影响正文发布，错误码可在“运行日志”查看。

自动测试覆盖三个协议适配器、结构保护、分批续传、原文不变、重复译文保护、失败恢复、配图保留词和链接替换、模型依次回退及缓存隔离、输出目录切换、CSRF 重启恢复、标题文件名及冲突处理、X Article 多正文块与穿插代码块提取，以及使用临时模拟 LLM 的完整本机 HTTP 流程。自动测试不验证真实模型的翻译质量，也不写入用户 Vault。

## 本轮边界

- **已实测**：X Article 正文、单条中文帖子、图片本地化与位置保留、可解析 YAML、重复导入保护。
- **已实测**：真实书签接口、首次建立基线后自动保存新增书签、后台轮询和 LaunchAgent。
- **已实现待真实服务实测**：多 Provider 中文翻译、原文对照、独立翻译队列与本机配置入口。
- **未实现**：交互式 X 登录、Thread 拼接、AI 标签、视频下载。
- X 提取器针对本轮观察到的 SSR DOM 属性。登录墙、缺正文、明显截断会报错，不把摘要冒充全文。
- HTTP 正文与 Markdown 一致不等于服务端一定返回了原作者全部内容，因此默认仍记录 `extraction_status: body-extracted-unverified`。
- 单次 `clip` 图片下载失败会保留远程 URL，记录 `media_status: partial`；自动监听则暂不发布缺图笔记，并留在队列重试。已有缺图笔记不会自动改写。
- 同 ID 重复导入跳过整份笔记，保护手写内容。监听器包含进程锁和持久检查点，但尚未经过长期运行验证。
- 外链正文使用通用 Readability/Turndown；复杂表格、数学公式、懒加载及付费内容尚未验证。
- 原始响应、笔记与图片在 `output/` 下，默认被 Git 忽略。

## 验证依据

本地实测记录不随源码发布。真实样例验证脚本独立比较原始 HTML 正文与 Markdown 渲染文本，检查本地图片存在且文件签名有效。

## 自动摘要与主题标签

X 和 Web Clipper 都会保留来源标签及已有标签。启用自动摘要与翻译后，后台同时请求 3～5 个主题标签，写入 YAML 的 `tags`。短文随翻译生成，长文在最后一次汇总摘要时生成，中文文章在生成摘要时提取。提取标签本身不额外调用模型。若模型返回的标签缺失或经过滤、去重后不足 3 个，保留已有标签，正常保存有效的译文和摘要。

优先复用笔记与原文输出目录中的常用标签和文章中提及的标签，忽略大小写、连字符和下划线差异。只有本机回环地址的模型会收到候选标签列表，其他服务仅在返回结果后于本地匹配。外语原文与译文共用主题标签。若翻译期间原文被修改，后台会保留该版本并记录原文标签写入失败。Web Clipper 监听目录中的输入文件始终保留原样。

启用配置页的“自动摘要与翻译”后，新归档笔记会生成中文摘要，显示在标题之后、正文之前的 Obsidian `summary` 提示框中。中文文章只添加摘要，不翻译正文；其他语言每批翻译时同时生成批次摘要，长文再汇总为全文摘要。原文笔记保留，外语摘要放在中文译文中。

摘要使用同一组 Provider 和失败回退顺序。未启用或所有模型失败时，原文仍正常保存，待处理任务保留重试；摘要完成后标记 `summary_status: completed`。中文笔记在处理期间若已被编辑，会报 `ORIGINAL_NOTE_CHANGED` 并保留用户内容。历史已完成译文不会自动重写；“翻译当前目录已有笔记”可为尚未入队的中文笔记补充摘要。长文汇总可能产生额外模型调用。

模型顺序可在配置页通过“上移 / 下移”立即保存。第一位自动成为首选模型，摘要和翻译都按显示顺序回退；编辑配置不会改变顺序。同步或翻译期间也可调整模型顺序；已开始的翻译批次继续使用原顺序，后续翻译批次使用新顺序。

点击与「上移」「下移」并排的「编辑配置」可展开当前模型的表单，点击「保存修改」生效。OpenAI 兼容接口可填写模型服务支持的 `reasoning_effort`，留空时由接口使用默认值。

模型列表中的“删除模型”会在确认后移除该配置和本地密钥。删除首选模型时，下一位接替；删除最后一个模型时，暂停自动摘要与翻译，待处理任务保留。运行中的一轮使用原配置，后续轮次使用新配置。

## Telegram 错误通知

在本机配置页的“Telegram 通知”填写 Chat ID 和 Bot Token，勾选启用并保存。私聊时先在 Telegram 打开机器人并点击 Start，群组需允许机器人发消息。保存后可点“发送测试通知”验证配置，测试也可在自动通知关闭时使用。

默认状态文件是 `.local/telegram.json`，权限为 0600。保存设置时 Bot Token 留空会保留已保存的值。

书签列表读取异常、文章或图片转存失败时，服务会通过 Telegram 发送错误码，单篇失败还会附上 X 链接。同一进程内，相同错误一小时内只推送一次。发送失败时可在配置页查看错误码，后台会在之后的检查中重试。翻译失败继续由翻译队列单独处理。
