# 拾拾 / Pip

**A little companion for the work between the work.**

一个面向产品经理的课程项目原型：把会议记录变成清晰摘要，单独捡出发送邮件、安排跟进、分享更新等零碎事务，生成可编辑内容。桌面版接入 Google 后，可以审核并发送邮件、添加自己的日历事件；消息发布和文档更新仍为本地演示。Google 项目配置和真实接口验证见 [Google 连接说明](docs/GOOGLE.md)。

产品定位、英文 value proposition、MVP 路线与验证指标见 [产品计划](docs/PRODUCT_PLAN.md)。

## 桌面版：宠物 + 会议录音转写

桌面版让 Pip 悬浮在其他应用上方，可以拖动位置，点击打开会议面板。选择麦克风和电脑会议声音，主动开始录音；文本约每 20 秒一段更新，再用于生成摘要和任务建议。转写通过 Pip 后端调用 OpenAI，不是逐字实时字幕。

```bash
npm install
npm run desktop
```

在 **Setup & permissions** 中点击 **Connect Google**，登录后自动连接内置 AI 后端。使用者不需要 OpenAI API key。未连接时仍可导入会议文本，使用 **Local rules demo** 演示任务流程；语音转写与真实 AI 分析需要可用的后端。

仓库包含 Supabase 后端与本地开发后端，不需要配置文件中的环境变量。当前项目已由用户跑通云端文本分析；云端部署、Vault 密钥保存与连接码发放见 [后端部署说明](docs/BACKEND.md)。Google 登录使用单独的桌面授权，项目方导入一次 Desktop app OAuth 配置后，下载者只需登录自己的账号。

macOS 录制系统声音建议使用打包后的应用，让系统权限归属 Pip：

```bash
npm run desktop:package
```

详细启动、应用路径、权限设置和第一次录音测试见 [桌面版使用说明](docs/DESKTOP.md)。Chrome 扩展和网页预览仍可按下面的方式独立使用。

## 网页与扩展功能

- 粘贴会议记录，或载入示例会议，查看摘要、主要行动项和零碎任务。
- 查看任务对应的原文证据，编辑已生成的邮件、会议信息、更新或文档内容，也可忽略任务。
- 邮件右下角显示 **Send email**，会议显示 **Add to Google Calendar**；其他任务提供对应的演示按钮。点击只保存模拟完成状态，界面明确标记 demo，不会发送邮件、创建日历事件或发布消息。
- 完成后仍可复制或下载文本；旧版本保存的本地草稿不会被当作已经发送的任务。
- 在本地保存工作状态；提供可拖动的小宠物和 Chrome 侧边栏入口。
- 使用本地规则演示分析；当前桌面后端连接流程不提供给网页和扩展。

网页与扩展不录音，也不自动读取网页或会议字幕；桌面版仅在用户点击开始后录音。“演示分析”是规则匹配，不代表真实 AI 的理解能力；估算耗时也不是已测得的节省时间。

## 可选：安装 Chrome extension

1. 打开 `chrome://extensions`，开启右上角的 **Developer mode / 开发者模式**。
2. 点击 **Load unpacked / 加载已解压的扩展程序**，选择本项目的 `extension` 文件夹，**不要选项目根目录**。完整路径为 `/Users/sujinlu/CS177Project/extension`。
3. 将 Pip 固定在工具栏，打开普通的 HTTP/HTTPS 网页，点击 Pip 图标。
4. 在侧边栏粘贴会议记录；网页中的宠物可以拖动，点击宠物可再次打开侧边栏。

需要 Chrome 116 或更新版本。Chrome 内部页面等受限页面不能注入宠物，请在普通网页上试用。宠物仅在用户主动点击扩展后出现在当前网页中，不会出现在所有应用之上。侧边栏是 Chrome 提供的扩展能力，参见 [Chrome Side Panel 文档](https://developer.chrome.com/docs/extensions/reference/api/sidePanel)。

扩展入口是 `extension/sidepanel.html`，通过 `manifest.json` 的 `side_panel.default_path` 注册；后台脚本处理工具栏点击，`content.js` 把宠物放到当前网页。

默认演示模式无需启动本地服务，也不需要打开 localhost 网页。网页与扩展中保留了旧的 AI 模式入口，但这里的默认预览服务不配置 AI；课堂演示请选择 **Demo**，真实 AI 请使用连接后端的桌面版。

## 可选：离线规则网页预览

需要 Node.js 22.12 或更新版本，建议 Node 24。预览页面使用本机规则，不调用 AI。

```bash
npm run preview
```

打开 <http://localhost:4173>。这是开发用网页预览；真正的扩展通过上面的 Chrome 加载步骤使用。

```bash
npm test
```

测试覆盖任务分析、音频分段、会议历史、后端鉴权与失败恢复。模拟操作版本还在隔离的 Electron 窗口中验证了桌面版、宽屏网页与 360px 侧边栏：四类按钮、编辑、空内容校验、旧草稿兼容、状态恢复与截图检查均通过，未产生外部请求。桌面界面测试使用模拟的原生桥接；真实录音与 AI 的验证范围见 [桌面版使用说明](docs/DESKTOP.md)。

此前网页与扩展版本还通过了 Playwright 浏览器冒烟检查，并在独立 Chrome 156 测试环境中加载未打包扩展，验证工具栏点击、网页宠物注入、原生侧边栏和任务徽标；未修改个人 Chrome 配置。

## 真实 AI：Pip 后端

Supabase 版本把 AI 密钥保存在项目的 Vault 中。新版桌面默认使用 Google 身份自动鉴权；连接码仅供高级开发模式使用。项目负责人部署 Google 鉴权更新后，评审只需登录 Google；不需要注册 OpenAI 账号或配置 Supabase。云端配置步骤见 [docs/BACKEND.md](docs/BACKEND.md)。

也可以先在开发机器运行本地后端：

```bash
npm run backend
```

打开 <http://127.0.0.1:4174/setup>，在本机设置页保存 OpenAI API key，复制页面生成的连接码。在 Pip 设置中把后端地址改为 `http://127.0.0.1:4174`，粘贴连接码并连接。`npm start` 也是启动这个后端；`npm run preview` 才是端口 4173 的网页演示。需要在后台保持服务运行；其他电脑的 `127.0.0.1` 不会指向你的机器。

本地服务把配置保存在 Git 忽略的 `.pip-backend/settings.json`，限制文件访问权限，但不对该文件做静态加密。分享安装包时不包含这个目录。AI 分析会经后端把提交的会议文本发送给 OpenAI；本机规则模式不发出 AI 请求。连接或请求失败会显示错误，不会把规则结果伪装成 AI 结果。

AI 在桌面版中还负责语音转写。任务生成与执行是独立的：桌面版的邮件和日历通过用户授权的 Google API 执行，团队更新和文档更新仍为模拟。Google 配置、公开发布条件和验证进度见 [docs/GOOGLE.md](docs/GOOGLE.md)。

## 两分钟课堂演示

桌面版无需现场录音：点击 **Start recording** 旁的 **Demo the workflow**，上传 [`examples/demo-meeting-transcript.txt`](examples/demo-meeting-transcript.txt) 或自己的 UTF-8 文本文件（`.txt`、`.md`、`.vtt`、`.srt`，20–20,000 字符），即可自动生成任务列表。原文、任务和完成状态会保存为一场独立会议，之后可以从历史重新打开。AI 与本机规则分析沿用设置中的模式；此导入入口不会把真实 Google 执行变成模拟操作。

1. 载入示例会议，说明 PM 的主要决策与会后行政事务是两类不同的工作。
2. 分析记录，展示摘要与任务列表。
3. 打开邮件任务，展示原文证据与邮件正文。连接 Google 后填写自己控制的测试邮箱，审核后点击 **Send email**，核对真实发送结果；不发信时只展示草稿。
4. 打开会议任务，选择明确的测试日期与时间，审核标题、描述和账号后点击 **Add to Google Calendar**，核对自己的主日历；此版本不发送参会邀请。
5. 拖动小宠物，展示它作为轻量入口的体验。

网页预览与扩展当前只保留一场会议；添加新会议会替换旧会议的任务和操作记录。桌面版保留多场会议历史。网页与扩展的任务、草稿保存在当前浏览器的本地存储中，两者状态不会自动互通，也不支持多个窗口同时编辑。请用示例或脱敏内容演示；如需清空网页数据，可使用界面重置功能或清除该来源的浏览器存储。

## 代码入口

| 文件 | 用途 |
| --- | --- |
| `desktop/main.cjs`、`preload.cjs` | 原生窗口、权限、受限 IPC 与后端连接管理 |
| `desktop/backend-client.mjs` | 经过连接码鉴权的后端请求 |
| `desktop/pet.html`、`meeting.html` | 桌面宠物与录音面板 |
| `desktop/audio-capture.mjs`、`audio-worklet.js` | 麦克风与系统音频采集、音量反馈和分段 |
| `desktop/transcription.mjs` | 后端使用的音频转写请求与错误处理 |
| `extension/sidepanel.html`、`sidepanel.css` | 扩展专用的紧凑侧边栏入口 |
| `extension/app.js`、`styles.css` | 共享任务逻辑与基础样式 |
| `extension/index.html`、`install.html` | 开发用网页预览与扩展安装指引 |
| `extension/lib/analyzer.mjs` | 无需 key 的演示分析器 |
| `extension/lib/ai-analysis.mjs` | 后端共用的 AI 分析与输出校验 |
| `extension/lib/sample.mjs` | 可重复演示的示例会议 |
| `extension/manifest.json`、`background.js` | Chrome 扩展配置与事件处理 |
| `extension/content.js` | 用户主动唤起的网页小宠物 |
| `server.mjs` | 离线规则网页预览；测试可显式注入 AI 配置 |
| `backend/` | 本地开发后端与仅限本机的设置页 |
| `supabase/` | 云端 Edge Function、Vault 接入与连接码数据库迁移 |
| `scripts/build-supabase.mjs` | 生成可在 Supabase Dashboard 部署的单文件 |
| `tests/` | 核心逻辑测试 |
| `docs/PRODUCT_PLAN.md` | 产品计划与课堂项目路线 |
| `docs/BACKEND.md` | 后端部署、密钥保存、连接码与接口说明 |

下一步完成 Google 项目配置与真实授权、邮件和日历验证，再找目标用户评估任务是否准确、审核是否清楚。电脑控制不属于本次 prototype 范围。
