# Google 登录、发送邮件与添加日历

桌面版使用 Google Desktop app OAuth：用户点 **Connect Google**，在自己的浏览器选择账号并授权，回到 Pip 审核内容后执行。登录不会自动发送任何邮件或创建日历事件。Google access/refresh token 保存在该用户电脑的系统安全存储加密文件中；ID token 发送给固定 Pip 后端以验证 AI 访问身份，也不需要填写环境文件。

当前项目已导入 Google Desktop app 的完整注册配置。此前只有 Client ID 的安装包在授权返回后被 token 接口拒绝（缺少 `client_secret`）；已补齐初次连接和刷新凭证的请求，并修复失败提示被界面清除的问题。真实 Google 登录、发信与日历测试仍需完成。自动测试使用模拟 Google 服务，不会发送真实消息。

## 项目负责人配置一次

1. 在 [Google Cloud Console](https://console.cloud.google.com/) 创建或选择 **Pip** 项目。
2. **APIs & Services → Library** 中启用 **Gmail API** 与 **Google Calendar API**。
3. 在 **Google Auth Platform → Branding / Get started** 填写应用名称 Pip、支持邮箱与开发者联系邮箱。**Audience** 选择 **External**，方便不同 Google 账号使用。
4. 在 **Data Access → Add or remove scopes** 中配置以下权限：

   | Scope | 用途 |
   | --- | --- |
   | `openid` | 标识当前授权用户 |
   | `https://www.googleapis.com/auth/userinfo.email` | 显示执行操作的 Google 邮箱 |
   | `https://www.googleapis.com/auth/gmail.send` | 发送用户审核过的邮件 |
   | `https://www.googleapis.com/auth/calendar.events.owned` | 在用户自己的日历创建事件 |

   Pip 不请求读取 Gmail 收件箱的权限。Calendar 的 owned scope 本身也允许读取、更新和删除用户拥有的日历事件；此版本只创建事件，并在请求结果不确定时查询该次操作对应的事件。
5. 在 **Audience → Test users** 添加自己和课堂评审的 Google 邮箱，先完成小范围测试。
6. 在 **Clients → Create client** 选择 **Desktop app**，名称可填 **Pip desktop**。不要选择 Web application。桌面类型使用本机回调，不需要填写 Supabase redirect URI。
7. 打开刚创建的 **Desktop app** 客户端，点击 **Download JSON / 下载 JSON**，保存到自己的电脑。该文件的 `installed` 对象包含 Client ID 和 Desktop app 的客户端注册值；不要把文件内容粘贴到聊天或提交 Git。
8. 从本机文件导入配置并重新打包：

   ```bash
   npm run google:configure -- --client-file /path/to/downloaded-desktop-client.json
   npm run desktop:package
   ```

   脚本只提取 Desktop app 所需的两个注册字段：公开 ID 保存在 `desktop/google-config.json`，完整配置保存在 Git 忽略、权限为 0600 的 `desktop/.google-client.json`。开发版读取本机隐藏配置；打包时把这两个注册字段写入安装包内的配置。仅填写 Client ID 不足以完成这个项目的 Google 连接。网页应用类型的 OAuth JSON 会被拒绝。

上述设置只由项目方完成；共享安装包已经带有 Desktop app 的注册信息，下载者不用创建 Cloud 项目、导入文件或填写密钥。安装式应用不能把随包分发的客户端注册值当作机密凭证；PKCE、state 和每个用户的 Google 授权才构成此流程的用户访问边界。OpenAI API key 和用户的 Google access/refresh token 不进入安装包。

## 让其他人登录

Google 的 **Testing** 模式只允许测试用户列表中的账号。涉及这些权限时，测试模式的 refresh token 通常在 7 天后过期，用户需要重新连接。少量用户的未审核应用可能显示 Google 警告或受到用户数量限制；这不能当作面向任意下载者的完成状态。

正式面向公众前，需要在 Google Auth Platform 发布应用，并按要求完成品牌和敏感权限审核。准备实际支持联系方式、应用主页、隐私政策、权限用途说明和演示视频；如填写自有域名，需要完成相应域名验证。Google Workspace 管理员也可能限制组织账号授权。完成审核取决于 Google，仓库代码不能绕过这个环节。

相关官方说明：[桌面 OAuth](https://developers.google.com/identity/protocols/oauth2/native-app)、[创建凭证](https://developers.google.com/workspace/guides/create-credentials)、[敏感权限审核](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification)、[token 有效期](https://developers.google.com/identity/protocols/oauth2#expiration)。

## 用户操作

1. 安装并打开 Pip，在设置中点击 **Connect Google**。一次连接适用于所有会议和任务；未连接时任务窗口中的同名按钮也指向这一个全局连接。
2. 在系统浏览器中选择自己的账号并授权。允许邮件和日历中的一项时，只启用对应功能；拒绝授权不会执行任务。
3. 邮件审核中填写真实 **To** 邮箱、**Subject** 和 **Body**。会议里的姓名或占位符不能直接作为邮件地址。确认显示的发件账号后点击 **Send email**。
4. 日历审核中确认标题和描述，手动选择明确的开始、结束时间，检查显示的本机时区，再点击 **Add to Google Calendar**。此版本添加到自己的主日历，不发送参会邀请；原始参会者和相对时间可以保留在描述中。
5. 只有 Google API 返回成功后，任务才会显示真实完成。旧版 demo 完成记录保留原有标记，不会因连接 Google 而被自动执行。

新版使用同一个 Google 登录自动连接 AI 后端（负责人须先部署 BACKEND.md 中的更新）。只授予身份权限时仍可使用 AI；邮件、日历仅在授予各自权限后启用。**Local rules demo** 只描述任务分析方式；桌面版的邮件与日历执行仍然是真实操作，需要明确点击。网页、Chrome 扩展、团队更新和文档更新仍是模拟功能。

## 错误与恢复

- 没有授权所需权限：重新连接 Google 并授权对应功能，或只使用已授权的一项。
- 账号变更：审核窗口中的内容绑定其显示的账号，必须明确确认使用新账号。
- 邮件结果不确定：网络断开可能发生在 Google 已接收邮件之后。Pip 不自动重发，也不允许同一个请求重复发送；请检查 Gmail 的 Sent 文件夹。
- 日历结果不确定：使用 **Check Calendar** 查询同一个稳定事件 ID；如果事件不存在，提交原先审核的事件。查询失败时继续保留未确认状态，避免重复添加。
- 关闭或崩溃后：已保存的操作记录用于防止重复提交；Google token 与操作日志使用系统安全存储加密保存。
- 断开 Google：删除本机授权并尝试撤销 Google token，保留操作记录以防重发。也可在 Google 账号的第三方应用设置中撤销 Pip 的访问。

## 验证方式

当前源码通过 179 项自动测试；更新后的 macOS arm64 安装包通过签名和隔离运行检查。导入的注册配置已通过 Google token 端点的无效测试码检查：此前缺少客户端注册值的错误已经消失，返回的是预期的无效授权码错误。这一步不使用真实用户授权，也不能证明真实账号已经连接。

隔离的 Electron 界面检查使用模拟 Google 接口，验证了先保存后提交、重复点击拦截、账号切换、失败重试、日历查询恢复、历史记录保留，以及一次设置登录在所有任务中生效；并检查了 720px 与 1040px 窗口中的表单和按钮。浏览器回调页现在要等凭证交换、账号核对和加密保存全部完成后才显示连接成功。自动测试与打包检查不能替代真实 Google 登录与执行验证。

运行 `npm test`。只有在真实 Google 账号上完成登录、发送到本人邮箱、创建一个明确的测试事件并核对结果后，才能声称真实接口已验证。不要用会议中自动提取的真实第三方收件人做未经确认的测试。项目发布和审核状态也应单独记录。
