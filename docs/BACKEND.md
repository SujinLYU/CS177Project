# Pip 后端

Pip 桌面版把转写与任务分析交给后端。新版使用者只需要登录 Google；OpenAI API key 留在后端，不进入安装包或桌面界面。同一 Google 登录也用于邮件和日历；其 API 操作直接由桌面端执行，不经过 AI 后端。配置和验证状态见 [GOOGLE.md](GOOGLE.md)。

**当前状态：用户已完成数据库、函数、Vault 与连接码配置，并确认上传 transcript 后真实 AI 任务生成成功。** 公开健康检查返回 200，未提供连接码的配置请求返回 401 `invalid_access_code`。应用预填 `https://tcfmjrlfhjbvczycoyxu.supabase.co/functions/v1/pip-api`。云端音频转写仍需单独验证。也可以使用下方的本地后端验证连接流程，或离线使用 Local rules demo。

## Google 自动登录更新（新版）

**本地实现与安装包已更新；云端仍需要负责人完成下面两步。** 已有 Vault AI 密钥和模型配置保持不变，不需要新增密钥或环境文件。

1. 在 Supabase SQL Editor 新建查询，执行完整的 [`20261130000001_google_backend_auth.sql`](../supabase/migrations/20261130000001_google_backend_auth.sql)。已有项目不必重跑第一份迁移。
2. 在 Edge Functions → pip-api → Code，用 `npm run build:supabase` 生成的 `artifacts/supabase/pip-api/index.ts` 替换函数并部署；保持平台 Verify JWT 关闭，函数内部会验证 Google 签名、受众、签发者和有效期。

然后完全退出并打开新版 Pip，登录 Google；已有授权可自动刷新。设置显示 AI ready 后，用示例 transcript 验证分析。当前仅完成自动测试，尚未验证此更新的云端端到端流程。

普通下载者不需要后端地址或连接码。旧连接码仍兼容，但新版仅在 Advanced developer 设置中显式启用；退出 Google 不会退回旧码。ID token 只从主进程发往固定 Pip 后端，access/refresh token 不发往 Supabase，AI key 不进入安装包。

默认 Google AI 限额为每账号每天 200 次、全项目每天 500 次、累计 1000 次，每账号每分钟 60 次，同时最多 2 次、全局最多 4 次。配置检查不计费；分析和转写分别计次。这是请求上限，不是美元费用上限。负责人可在私有 `pip_private.google_ai_policy` 表调整限制；可用 `pip_backend_block_google_user(subject, true)` 停用账号。所有新增表启用 RLS，鉴权 RPC 仅 service_role 可调用。

Google 请求使用 `Authorization: Bearer <ID token>` 和 `X-Pip-Auth: google`；旧码请求不加此标头。Google Testing 的测试用户要求仍适用，不能通过此更新绕过 Google 审核。

以下首次部署/连接码说明供负责人和旧版开发客户端使用。

## 云端部署：项目负责人操作一次

### 1. 准备数据库

在目标 Supabase 项目的 SQL Editor 中运行完整迁移文件：

[`supabase/migrations/20261130000000_pip_backend.sql`](../supabase/migrations/20261130000000_pip_backend.sql)

迁移创建私有配置、连接码哈希与请求计数表，启用 RLS，并将后端 RPC 的执行权限限制为服务角色。桌面应用不会获得 Supabase 的服务角色密钥，也不会直接查询这些表。

### 2. 在 Vault 页面保存 AI 密钥

在 Supabase 项目的 Vault 管理页面创建一个 secret，把 OpenAI API key 填入 secret 值，并记下该 secret 的 UUID。密钥由 Vault 加密保存。不要把密钥贴入 SQL 查询、仓库、聊天或应用设置。

然后在 SQL Editor 中运行以下语句，把占位符替换成刚才的 **secret UUID**：

```sql
select public.pip_backend_use_vault_secret(
  'YOUR_VAULT_SECRET_UUID'::uuid,
  'gpt-4o-mini',
  'gpt-transcribe'
);
```

这里传入的是 UUID，不是 API key。两个模型名称分别用于任务分析与音频转写，需要对该 API 项目可用；更换模型时也通过这个函数保存。返回 `configured: true` 表示后端已关联 Vault 条目，不代表已经成功调用过 AI。模型访问与账户额度还需通过实际请求验证。

### 3. 部署 Edge Function

在项目目录生成适合 Dashboard 编辑器的单文件：

```bash
npm install
npm run build:supabase
```

将生成的 `artifacts/supabase/pip-api/index.ts` 完整内容部署为名叫 **pip-api** 的 Edge Function。该文件包含全部运行逻辑，不需要手动复制其他模块。重新修改源码后，需要重新构建与部署。

关闭此函数的平台 JWT 验证：它接收的是 Pip 连接码，由处理函数自行验证，并非 Supabase 用户 JWT。源码中的 `supabase/config.toml` 已指定 `verify_jwt = false`；使用 Dashboard 部署时也要确保该设置一致。不要为此给数据库表开放匿名访问。

函数只使用 Supabase 平台自动提供的项目地址与服务角色凭证，不需要自己创建环境配置文件，也不需要在函数环境变量中保存 OpenAI key。OpenAI key 在通过连接码检查后从 Vault 读取。

### 4. 发放连接码

在 SQL Editor 执行：

```sql
select public.pip_backend_issue_token('Class demo', 7, 200);
```

这个例子发放一枚有效 7 天、最多 200 次 AI 请求的连接码。结果包含 `token`、`id` 和 `expiresAt`。保存 `id` 用于撤销，把 `token` 私下发给演示使用者；数据库只保留 token 的哈希，无法再查回原连接码。

每枚连接码的限制：

| 项目 | 当前规则 |
| --- | --- |
| 有效期 | 1–90 天，省略时 30 天 |
| AI 请求总量 | 1–10,000 次，省略时 1,000 次 |
| 每分钟请求 | 最多 60 次 |
| 同时处理 | 最多 2 个请求 |
| 请求计数 | 转写与任务分析分别计数；通过校验并开始处理后，即使 AI 失败也计一次 |
| 配置检查 | 不消耗 AI 请求次数 |

所有使用同一连接码的人共享该码的限制。可以给不同评审分别发码，便于单独撤销。请求次数不是费用上限；每次调用的音频或文本长度不同，实际费用也不同。转写约每 20 秒产生一次请求，新的转写还会触发任务分析。

查看使用情况时只查询非敏感字段：

```sql
select id, label, expires_at, revoked, total_requests, max_requests
from pip_private.demo_tokens
order by created_at desc;
```

撤销某枚连接码：

```sql
select public.pip_backend_revoke_token('CONNECTION_CODE_ID'::uuid);
```

### 5. 在 Pip 验证

1. 请求函数地址下的 `/health`，应得到 `{"ok":true,"service":"pip-backend"}`。这只验证函数可访问，不能证明 Vault、连接码或 AI 正常。
2. 打开 Pip → **Setup & permissions**，填写函数基础地址与连接码，点击 **Connect**。地址不包含 `/v1/config` 等接口路径。
3. 用 **Demo the workflow** 导入 `examples/demo-meeting-transcript.txt`，确认 **AI analysis** 成功生成任务。这一步会调用真实 AI。
4. 再测试一段短录音，确认转写成功。Google 邮件和日历执行需另按 [GOOGLE.md](GOOGLE.md) 配置与验证。

只有完成以上验证后，才向评审提供云端演示说明。

## 本地开发后端

需要 Node.js 22.12 或更新版本，建议 Node 24：

```bash
npm run backend
```

`npm start` 也启动本地后端；默认地址为 `http://127.0.0.1:4174`。保持终端运行，打开 `http://127.0.0.1:4174/setup`，在本机设置页保存 AI key、模型名称并复制连接码。页面不会回显已保存的 AI key；留空可保留原值。可以轮换连接码，旧码随即失效。

在 Pip 设置里填入本地后端地址和该连接码。每位使用者的 `127.0.0.1` 都指向自己的电脑，所以此模式不能直接作为其他电脑使用的云端服务。

可选启动参数：

```bash
npm run backend -- --port 4174 --data-dir /absolute/path/to/pip-private-data
```

本地设置默认写入 `.pip-backend/settings.json`，目录权限为 `0700`，文件权限为 `0600`，并已加入 Git 忽略与安装包排除范围。这个本地文件没有静态加密，请只保存在自己的开发机器。管理员设置页仅在服务绑定本机地址时可用，不对外暴露配置入口。本地模式默认全服务每分钟 60 次请求、最多 2 个并发，不具备云端的逐码期限与总量配额。

修改本地服务源码可使用 `npm run dev` 自动重启。无需 AI 的网页演示使用 **`npm run preview`**，地址为 `http://localhost:4173`；它与 4174 后端相互独立，网页和 Chrome 扩展尚未接入新的桌面连接码流程。

## 接口和数据边界

| 接口 | 内容 |
| --- | --- |
| `GET /health` | 最小健康状态，无需连接码 |
| `GET /v1/config` | 是否配置 AI、分析模型、转写模型；不返回 AI key |
| `POST /v1/analyze` | JSON `{ "transcript": "..." }`，20–20,000 字符 |
| `POST /v1/transcribe` | `application/octet-stream` 的 16 kHz、单声道、16-bit PCM WAV，最多 24 MiB |

后三个接口使用 `Authorization: Bearer <连接码>`。转写可以用 `X-Pip-Language` 指定 2–3 个小写字母的语言代码。远程桌面连接要求 HTTPS；本机回环地址允许 HTTP。云端处理函数拒绝带浏览器 `Origin` 的业务请求，这些接口目前面向 Electron 主进程。

录音和会议历史仍保存在使用者电脑。真实 AI 模式会把提交的文本或音频经后端发送给 OpenAI；当前数据库迁移不存储会议原文、原始音频或生成的任务，只保存配置引用、连接码哈希和用量信息。断开连接不会删除本机历史。

桌面端用操作系统安全存储加密连接码。AI 密钥与 Supabase 服务角色凭证仅在后端使用，不能传入桌面应用。错误响应使用固定提示，不把提供方的原始错误正文返回给客户端。

## 验证范围与后续

后端自动测试使用替代 AI 服务，覆盖鉴权、请求校验、配额错误、提供方错误和敏感信息边界；不会产生付费 AI 请求。运行 `npm test` 检查当前源码，运行 `npm run build:supabase` 检查云端单文件能否生成。云端上线后的 Vault 权限、实际模型可用性和端到端转写仍需单独验证。

这个后端只提供转写与任务分析。桌面版的 **Send email** 和 **Add to Google Calendar** 使用本机保存的 Google 授权；不在 Supabase 中保存 Google token。两部分的可用性应分别测试。
