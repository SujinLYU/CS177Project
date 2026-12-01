# Pip 桌面版

Pip 是一个独立的 Electron 应用：小宠物可以在桌面上拖动，悬浮在浏览器和其他普通应用之上。鼠标移到宠物上方即可使用开始／停止录音按钮；点击宠物打开会议历史。面板左侧保留过去的会议，每场会议都有独立的 **Transcript** 和 **Actions**。收起面板后可以继续录音，宠物仍显示录音状态。它不依赖 Chrome 扩展或 localhost 网页。

## 启动

需要 Node.js 22.12 或更新版本，建议 Node 24。首次在项目目录运行：

```bash
npm install
```

然后运行开发版：

```bash
npm run desktop
```

打开 **Setup & permissions**，点击 **Connect Google** 登录；部署新版云端鉴权后自动连接 AI 后端，无需填写地址或连接码。开发版与打包版都通过同一套后端接口调用 AI，使用者不需要 OpenAI API key。连接成功后会启用 AI 分析与边录边转写；没有后端时可以选择 **Local rules demo** 导入会议文本演示。

后端配置见 [BACKEND.md](BACKEND.md)。云端后端部署成功后无需在使用者电脑运行服务；若使用本地开发后端，则另开终端执行 `npm run backend` 并保持运行，在浏览器的 `http://127.0.0.1:4174/setup` 完成负责人配置，再让 Pip 连接 `http://127.0.0.1:4174`。预填的云端地址需要先部署与验证，不能凭地址判断服务可用。

桌面端用操作系统的安全存储加密连接码，再保存到 Pip 用户数据目录。系统安全存储不可用时会提示错误，不会退回明文保存。连接码可以消耗项目负责人的 AI 额度；不要放入公开仓库。录音、音频测试、转写、任务生成或文件导入期间，请等待当前操作结束后再更换后端。

## macOS 打包运行

在 Apple Silicon Mac 上运行：

```bash
npm run desktop:package
```

从 Finder 打开 `dist/Pip-darwin-arm64/Pip.app`，在应用设置中连接后端。安装包不包含 AI 密钥或负责人本地后端配置，不需要在应用旁放置密钥文件。已有连接配置保存在用户数据目录；重新打包只替换生成的应用文件。

打包应用采用本地 ad-hoc 签名，尚未做 Apple Developer ID 发行签名或公证。

建议通过应用包启动并测试系统声音。macOS 会把系统音频权限归属于负责启动录音的进程；从终端或 IDE 启动开发版时，权限可能归属于终端或 IDE，而不是单独的 Pip。详情见 [Electron 桌面音频文档](https://www.electronjs.org/docs/latest/api/desktop-capturer)。

## 第一次录音

1. 点击桌面宠物，打开会议历史与当前会议。
2. 在设置 **Setup & permissions** 中连接后端，选择音频来源、是否边录音边转写，以及 **AI analysis** 或 **Local rules demo**。需要同时记录双方声音时选择麦克风与电脑声音；推荐使用耳机，避免扬声器声音又被麦克风录入。
3. 确认参会者知悉录音，再点击面板中的 **Start recording**，或悬停宠物后点击开始按钮。从已有内容的会议开始录音会新建一场会议，已有记录不会被覆盖。
4. 按 macOS 提示允许麦克风和系统声音访问。若曾拒绝，进入 **系统设置 → 隐私与安全性 → 麦克风**，以及 **屏幕与系统音频录制 → 仅系统音频录制**，为 Pip 或实际启动它的应用开启权限；按系统提示重新启动应用。当前 macOS 采集入口使用 Pip 自己的页面作为视频来源，不再枚举或采集整个桌面；该视频轨道不保存、不上传。
5. 可以先进入 **Setup & permissions → Test audio (5 seconds)**，说一句话并播放电脑声音。这个独立测试不保存或上传音频，也不修改已有会议。两个来源都显示 **Detected** 后再开始正式会议；只显示安静不能证明输入有效。打开设置和测试结束时都会刷新权限状态。
6. 录音期间会按约 20 秒的音频段提交转写，还需等待网络与模型处理。新文字出现在 **Transcript**，每次有新文字的成功转写都会自动排队提取任务，结果逐步出现在该会议的 **Actions**。结束时点击面板或宠物上的 **Stop recording**，等待最后一段和队列完成。
7. 在 **Actions** 查看并编辑生成内容。连接 Google 后，邮件填写真实收件地址、主题和正文，日历选择明确的起止时间并检查本机时区。确认显示的 Google 账号后，点击 **Send email** 或 **Add to Google Calendar** 执行真实操作。更新和文档任务仍显示 demo；Google 配置和验证状态见 [GOOGLE.md](GOOGLE.md)。
8. 录音与转写完成后，可以修改 **Transcript** 中的文字，再点击 **Refresh actions** 手动重新分析。已编辑的草稿、Google 操作记录、旧模拟结果和已忽略状态会在后续分析中保留。

系统声音采集可能包含其他应用的声音，不只 Zoom 或 Meet。当前实现把两个来源混合为一条音轨，不会自动标注说话人。

任务生成与任务执行是两个独立步骤：AI 模式分析提交的会议文本；邮件和日历由用户通过 Google 授权并审核后执行。**Local rules demo** 是分析模式，不会把桌面版 Google 操作改为模拟。团队更新与文档更新仍为模拟；旧版模拟完成记录不会自动发送。

自动分析按顺序执行，不会同时发出多个分析请求。同一会议在等待分析时继续产生新文字，待处理内容会更新为最新版本。切换到另一场会议查看历史不会改变录音、转写或分析结果所属的会议；可以用 **Back to recording** 返回正在录音的会议。

## 不录音的课堂演示

主窗口及悬停 Pip 时的 **Start recording** 旁都有 **Demo the workflow**。点击后选择一份 UTF-8 `.txt`、`.md`、`.vtt` 或 `.srt` 会议记录（20–20,000 个字符，文件最多 256 KiB）。可以直接选择项目里的 `examples/demo-meeting-transcript.txt`。

选好文件后会新建一场会议，自动切到 **Actions** 并开始分析，显示生成进度。完成后可以查看、编辑邮件和会议草稿；真实 Google 操作需要另外登录与审核。**Transcript** 保留导入的原文，会议与任务也会保存在左侧历史；取消选择或文件不合要求时，已有会议不变。此流程不启动录音，也不请求音频权限。

任务提取使用设置中的分析模式：**AI analysis** 会经 Pip 后端把导入文本发送给 OpenAI，**Local rules demo** 使用本机规则。后端未连接或未配置 AI 时默认使用本机规则并明确提示；AI 请求失败不会自动改用示例结果。失败后导入的原文仍保留，可在 **Transcript → Refresh actions** 重试。

## 保存与失败恢复

- 每场会议的转写、摘要、任务内容和完成状态自动保存在本机；关闭并重新打开 Pip 后，仍可从左侧会议历史查看。旧版的单场会议记录会迁移到历史列表。
- **New meeting** 保留旧会议的文字与任务，也保留本次应用会话中已有的内存音频。录音时查看其他会议不会把文字或任务写入当前选中的历史会议。
- 各场会议的音频段保留在内存中，包括转写失败的段；可以回到对应会议重试失败段，或使用 **Save audio** 导出录音。
- 转写文本可以编辑，并通过 **Export text** 导出。结束录音不等于所有转写和分析请求已经完成，请看队列与任务更新状态。
- 原始音频只在主动导出时写入所选位置；退出应用会失去尚未导出的内存音频。重新打开应用仍保留转写和任务，但不能恢复上次未导出的音频。
- 单次录音上限为一小时，以限制内存占用。长会议请分段录制并导出。
- 当前任务分析每次接受 20,000 个字符。超过时，自动分析暂停并显示错误；录音和转写仍可继续，不会静默截断。先导出完整转写，再缩短文本并用 **Refresh actions** 重新分析。
- 如果本机存储已满或不可用，界面会显示 **Not saved** 和导出提示。桌面、网页预览与扩展不自动共享历史，也不跨设备同步。

音频转写会经 Pip 后端将当前音频段发送给 OpenAI，摘要分析会发送你提交的文本。录音期间如遇网络、连接码、额度或后端配置错误，界面应保留可重试的失败状态，不会用示例文本冒充真实转写。

## 常见问题

| 现象 | 检查方式 |
| --- | --- |
| 麦克风没有音量 | 检查输入设备、系统输入音量和麦克风权限；确认没有选到断开的耳机 |
| 旁边有人讲话，但电脑声音安静 | 这是两个不同来源：身边的声音走麦克风，电脑声音只测量应用播放的音频；线下会议可在 Settings 选择 Microphone only |
| 连接码无效或过期 | 在 Setup & permissions 使用负责人新发的连接码重新连接；连接码不是 OpenAI API key |
| 后端拒绝 AI 凭证或模型访问 | 请项目负责人检查后端的 AI 配置和可用模型；使用者无需修改本机密钥。重启前先 Save audio |
| 后端额度或调用次数用完 | 请负责人检查连接码的有效期、请求上限与服务额度；限速错误可稍后重试，原文仍保留 |
| 系统声音音量一直为零 | 播放测试声音；检查系统音频权限；退出后从打包应用重新打开并再试 |
| 能录音但没有转写 | 检查后端连接状态、是否启用转写和网络；约 20 秒后才会提交第一段，短录音在停止后提交 |
| 文字更新但任务没有更新 | 查看 Actions 中的错误；在设置中检查分析模式与后端状态。超过 20,000 字符时任务分析会暂停，录音与转写继续 |
| 新建会议后找不到旧内容 | 在左侧 Meetings 选择旧会议，分别查看 Transcript 和 Actions；完成状态随会议保存 |
| 出现重复或回声 | 使用耳机，避免麦克风再次拾取扬声器里的会议声音 |
| 点关闭后还在录音 | 关闭会议面板是收起界面；点击停止结束录音，或从应用菜单退出 Pip |
| 旧版显示 `Invalid capture constraints` | 新版 macOS 入口不再依赖桌面来源枚举；更新并完全重启应用，再运行设置内的本地测试。失败时会显示具体错误 |
| macOS 屏幕权限关闭 | 当前 macOS 系统声音入口使用 Pip 自己的页面，不依赖整个桌面的录屏权限；仍需要麦克风和系统音频授权，并以本地测试实际信号为准 |

当前使用独立 WAV 段调用文件转写接口，而不是逐字推送的 Realtime 会话。句子可能跨越段边界；使用生成内容前应核对人名、数字和关键决定。音频格式和请求边界见 [OpenAI 转写文档](https://developers.openai.com/api/docs/guides/speech-to-text)。

## 验证范围

自动测试覆盖 WAV 连续分段、最后一段、权限拒绝、设备中断、转写错误、内容生成和模拟操作，还覆盖 macOS 使用自身页面、一次性采集授权、错误回传和权限请求取消后的设备释放。历史存储测试覆盖旧记录迁移、独立会议状态、用户编辑与完成结果保留、重复任务匹配和存储额度错误；实时分析队列测试覆盖串行请求、同一会议的最新内容合并、结果归属和失败后的继续处理。后端测试使用替代 AI 服务，不能代替部署后的真实转写验证。

此次新界面在隔离环境中完成了会议历史、实时转写与任务更新、会议切换、模拟任务完成、重新加载后的恢复和 720px 窗口宽度检查。测试使用模拟的原生桥接与分析结果，没有调用真实录音设备或付费 AI，也没有发送邮件或添加日历。

此前已在隔离的 Electron 窗口中验证桌面版、宽屏网页与 360px 侧边栏的四种模拟按钮、编辑、空内容校验、旧草稿兼容和重新加载后的状态恢复，并检查截图；这些操作没有产生外部请求。

本地音频测试另经隔离界面验证：五秒后停止、错误显示、关闭设置或休眠时取消、权限状态刷新，以及已有文本、任务和录音时长保持不变。真实 Electron 的自页面采集接口已验证，但该接口测试替换了音频来源，不能证明真实系统音频已正常工作。

此前另用合成麦克风与系统声音跑通真实 AudioWorklet、20 秒分段、重试与导出；没有调用真实录音设备或付费 AI。

开发版和打包后的 Pip.app 都已实际启动检查：透明置顶窗口、原生位置拖动、打开/收起会议窗口、草稿审批和状态恢复通过；应用包签名检查通过，未包含 API key。

2026-11-30，在当前 Mac 的打包版中，经用户授权运行本地五秒测试：实际麦克风检测到信号；用独立进程播放生成的测试音时，系统声音也显示 Detected，未再出现 Invalid capture constraints。测试没有保存、上传或转写音频，原会议记录保留。此结果验证当前机器上的双路音频输入，不代表其他电脑的权限或付费 AI 转写已验证；真实语音识别仍需单独测试。

电脑声音的安静状态现在显示为中性提示，不据此断定权限缺失；收到系统声音或停止采集后清除提示。API 错误按 HTTP 状态与允许的错误码区分身份验证、访问权限、额度和速率限制，不显示提供方原始错误内容。

## Cross-platform release packages

Run npm run desktop:package:all on macOS to produce Mac Universal, Windows x64/ARM64, and Linux x64/ARM64 packages in dist/releases. Individual builds accept --platform=darwin|win32|linux and --arch=x64|arm64|universal (universal is Mac only).

Mac Universal includes Intel and Apple Silicon. Fully extract Windows ZIPs before running Pip.exe; keep the supporting files beside it. Linux needs a working desktop keyring; Pip refuses plaintext credential storage. Linux system audio has not been validated; use transcript import for demos.

Only Apple Silicon Mac has runtime validation here. Intel Mac, Windows and Linux require testing on their respective machines for Google login, audio and task execution. Mac uses ad-hoc signing; Windows is unsigned. These desktop packages do not cover phones, ChromeOS or all old OS versions. Built-in Google registration and backend configuration are shared; personal credentials are excluded.
