<p align="center">
  <img src="src/api/public/icon.svg" width="60" height="60" alt="Flytrap">
</p>

<h1 align="center">Flytrap</h1>

<p align="center">
  <em>Lightweight full-stack email service for small VPS — small but complete.</em>
</p>

<p align="center">
  一个 Node.js 进程 + 一个 SQLite 文件，收信、发信、短信聚合、AI 分拣、推送与 Web 面板在一起。<br>
  单机小 VPS 即可运行，零构建静态面板，原生深浅色适配。
</p>

<p align="center">
  <img src="assets/flow.svg" alt="Flytrap 架构流程" width="880">
</p>

## 特性

- **收信**：本域 Catch-all 全收，原文先压缩落盘校验再回 `250`，不漏信；外域严拒，不做开放中继。内置 SPF / DKIM / DMARC / ARC 校验与附件去重。
- **发信**：直连 MX 投递，自动 DKIM 签名（支持 RSA 2048 / Ed25519）。支持附件上传、草稿自动暂存与按账号设置每日发信上限。
- **多通道 AI 分拣与验证码**：支持混排 Gemini 原生与 OpenAI 兼容端点，按通道维护密钥池轮换、分级冷却、自动降级与服务端探针测活；自动提取登录验证码并支持一键复制，分拣耗尽时走兜底提醒。
- **短信接入**：内置 `POST /v1/ingest/sms`（独立 Bearer 鉴权）与 `GET /v1/ingest/sms/config`，将手机端转发的短信以确定性 EML 落盘并幂等去重，归入独立虚拟域名（默认 `sms.local`）统一检索、分拣与提取验证码。
- **多通道推送**：支持全局 Telegram、Bark 与通用 Webhook，以及按成员独立的个人 Bark / Webhook 推送（带内网地址 SSRF 护栏）；按分类与置信度过滤，通知附带直达邮件的深链接。
- **多用户四级路由**：可开设独立成员与协同管理员账号。地址归属按「`精确地址` > `+tag 基座` > `前缀通配 (alerts-*@)` > `整域接管 (*@)` > `主管理员兜底`」读时裁决，前缀与整域接管自动归拢历史邮件。
- **原文与索引分离**：原始邮件压缩落盘（zstd / gzip），SQLite 仅作索引，随时可从磁盘原文全量重建。
- **安全边界**：正文在禁脚本沙箱 iframe 中渲染，默认拦截外链图片；多收件人个人视角自动脱敏 BCC；支持队列失败重试与操作审计。

## 快速开始

```bash
git clone https://github.com/wvvu/Flytrap.git
cd Flytrap
cp .env.example .env
```

编辑 `.env`，至少配置这三项：

```ini
ACCEPT_DOMAINS=example.com
API_PASSWORD=换一个强口令
SESSION_SECRET=至少 32 个字符的随机串
```

生成随机 `SESSION_SECRET`：

```bash
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64'))"
```

启动：

```bash
docker compose up -d
```

- **面板**：`127.0.0.1:8080`，前端挂 Caddy / Nginx 做 HTTPS 反代（生产模式下会话 Cookie 带 `Secure`，须走 HTTPS）。
- **收信**：容器监听 `2525`，将公网 `25` 端口映射过去。

### DNS 记录

| 记录 | 主机 | 值 | 用途 |
|---|---|---|---|
| `MX` | `@` | `10 mx.example.com.` | 本域收件指向服务器 |
| `A` / `AAAA` | `mx` | 服务器公网 IP | 建议同步配置反向解析 PTR |
| `TXT` (SPF) | `@` | `v=spf1 mx -all` | 声明仅允许本机发信 |
| `TXT` (DKIM) | `mail._domainkey` | 面板「设置 → 域名与发信」生成 | 出站邮件自动签名 |
| `TXT` (DMARC) | `_dmarc` | `v=DMARC1; p=quarantine; rua=mailto:postmaster@example.com` | 防伪与退信策略 |

## 推送与短信接入

### 实时推送

- **全局通道**：在 `.env` 中配置 `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`、`BARK_URL` 或 `NOTIFY_WEBHOOK_URL`（可选 `NOTIFY_WEBHOOK_BEARER`），配合 `PANEL_BASE_URL` 在通知里附带直达邮件链接；触发分类与最低置信度可在面板「设置 → AI 分拣与推送」中调整。
- **个人通道**：各账号可在面板「设置 → 个人提醒」独立配置个人 Bark 或通用 Webhook 地址、分类与阈值。

### 短信接入

在 `.env` 设置 `SMS_INGEST_TOKEN` 即可启用短信接入端点（留空默认关闭），短信会自动归入 `SMS_DOMAIN`（默认 `sms.local`）并在面板按域名筛选：

```bash
curl -X POST https://mail.example.com/v1/ingest/sms \
  -H "Authorization: Bearer <SMS_INGEST_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "device": "phone",
    "smsId": 1024,
    "from": "10690000",
    "slot": "0000",
    "text": "验证码 123456，5 分钟内有效。",
    "receivedAt": 1765950000000
  }'
```

客户端亦可调用 `GET /v1/ingest/sms/config`（同用 Bearer 鉴权）拉取服务端动态下发的 Bark 兜底配置。

## 常用配置

完整说明见 [.env.example](.env.example)：

| 变量 | 默认 | 说明 |
|---|---|---|
| `ACCEPT_DOMAINS` | 必填 | 收信域名，逗号分隔 |
| `API_USERNAME` / `API_PASSWORD` | `admin` / 必填 | 主管理员登录凭证 |
| `SESSION_SECRET` | 必填 | 会话密钥，至少 32 字节 |
| `MAIL_DATA_DIR` | `/srv/mail/data` | 原文、附件、SQLite 存放目录 |
| `ROLES` | `smtp,worker,api` | 单进程启用的角色集合 |
| `CLASSIFIER` | `fake` | 默认分拣驱动：`gemini`、`openai-compat`、`fake`（通道与密钥也可在面板后配） |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | 空 | 全局 Telegram 推送 |
| `BARK_URL` / `NOTIFY_WEBHOOK_URL` | 空 | 全局 Bark / Webhook 推送 |
| `PANEL_BASE_URL` | 空 | 通知内直达邮件的外部地址前缀 |
| `SMS_INGEST_TOKEN` / `SMS_DOMAIN` | 空 / `sms.local` | 短信接入鉴权令牌与虚拟域名 |
| `SMTP_PORT` / `API_PORT` | `2525` / `8080` | 入站 SMTP 与 Web 面板监听端口 |
| `TRUST_PROXY` | `loopback,uniquelocal` | 信任的反代来源（支持 `false`、`true` 或逗号分隔 IP/CIDR/`loopback`/`linklocal`/`uniquelocal`） |

## 本地开发

```bash
npm install                   # Node.js >= 22
npm run dev                   # 本地开发
npm run typecheck             # 类型检查
npm test                      # 运行测试
npm run build                 # 构建生产产物
node dist/main.js --check     # 校验配置与数据库迁移后退出
node dist/main.js --rebuild   # 从磁盘原文全量重建 SQLite 索引
```

## 安全与备份

- **备份即密钥**：SQLite 数据库（`data/db/mail.db`）中保存 AI 通道 API Key、DKIM 私钥 PEM 与会话记录。请按密钥级别保护数据目录权限，异地备份建议加密后再上传。
- **反代信任边界**：面板默认仅信任回环与内网（含 Docker 网桥）反代传入的 `X-Forwarded-*` 请求头，不建议将 8080 直接暴露公网；若前置外部 CDN / 负载均衡，请显式通过 `TRUST_PROXY` 指定代理网段。

## 说明

不做 IMAP / JMAP，只围绕 Web 面板与推送使用。
