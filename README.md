# CC-Manager — 信用卡管理工具（Docker 版）

仿「CC-Manager v2.4.5」制作的同款软件，运行在 Docker 容器中。维护「卡种数据库」（常见卡的重要信息），
记录「我的持卡」（年费、消费、权益使用），自动判断年费是否达标、即将到期提醒。
数据保存在 Docker 卷中，重启、升级不丢失；不依赖公网，可完全离线运行。

## 快速开始

```bash
# 在本目录执行（需要 Docker 20+，自带 compose 插件）
docker compose up -d

# 浏览器打开
http://localhost:3000
```

常用命令：

```bash
docker compose logs -f          # 看日志
docker compose restart          # 重启
docker compose down             # 停止（数据保留在卷里）
docker compose down -v          # 停止并删除数据卷（慎用！）
docker compose up -d --build    # 改代码后重新构建
```

不用 compose 也可以：

```bash
docker build -t cc-manager:1.4.14 .
docker run -d --name cc-manager -p 3000:3000 -v cc-manager-data:/app/data --restart unless-stopped cc-manager:1.4.14
```

首次启动自动写入内置卡种库（83 张常见卡 / 15 家银行，示例数据），无需任何配置。

## 部署形态

| 你的环境 | 方式 |
|---|---|
| 命令行 / Docker Compose | `docker compose up -d --build` 即可 |
| 1Panel 面板（Linux 服务器） | 面板中新建 Compose 项目，填入 `docker-compose.yml` |
| 群晖 NAS（Synology DSM） | Container Manager 中新建项目，源码与 `docker-compose.yml` 同层 |

> 拉不动 Docker Hub 时（国内网络常见）：基础镜像可通过 `BASE_IMAGE` 指向自己的镜像仓库，
> 无需改 Dockerfile。同步时务必用 `docker buildx imagetools create` 保留多架构（amd64 + arm64），
> `pull + push` 只会推当前架构，另一台 NAS 会报 `no matching manifest`。

本项目以 Docker 容器形态部署（**Node.js 24 容器**），数据落在 Docker 命名卷中：

| 项 | 说明 |
|---|---|
| 运行环境 | Node.js 24 容器 |
| 存储 | SQLite（Node 内置）+ Docker 命名卷 |
| 定时提醒 | 容器常驻进程轮询 |
| 访问控制 | 未设 AUTH_TOKEN 时仅回环 |
| 数据位置 | 自己机器/NAS 的卷 |

## 功能一览（与原版对照）

| 模块 | 功能 |
|------|------|
| 我的持卡 | 4 个统计卡：持卡总数、各银行最高授信合计、本月/年度总消费、年费即将到期（30 天内需缴费，可点开查看） |
| 添加持卡 | 从卡种库按银行分组选卡（支持搜索），填别名、授信额度、账单/还款日、年费收取月日、月消费目标、权益（可设重置周期） |
| 持卡列表 | 按银行分组、可折叠；↑/↓ 调整银行顺序；卡片按名称排序；折叠与顺序自动记忆 |
| 年费倒计时 | 「年费还有 N 天」徽章：不足 60 天黄色、不足 30 天红色（仅需缴费的卡变色） |
| 免年费进度 | 消费刷免/笔数刷免显示进度条与剩余额度/笔数；积分抵扣、资产存免为左右滑块开关；刚性/免年费显示徽章 |
| 消费记录 | 记一笔（日期、金额、12 种支付渠道、分类、备注）；补录消费笔数（只计笔数不记金额） |
| 消费明细 | 本月/本年/累计三个时段查看，本年按月折叠、累计按年+月两级折叠 |
| 消费记录（全局） | 顶部导航独立页（在「我的持卡」与「卡/票」之间）：跨全部持卡汇总金额型消费，支持时段 / 来源（邮箱同步 / 文件导入 / 手工）/ 持卡筛选、日期倒序、删除；邮箱同步与本地上传的账单清洗后在此统一呈现。页内两个入口：**邮箱账单同步**（从「我的持卡」迁入）与**导入账单文件**（选银行 + 上传 PDF/EML/HTML/TXT，支持预演） |
| 权益使用 | 每权益显示重置周期徽章（蓝=自然月/紫=自然年/橙=年费日）与已用/总数进度；可逐笔记录、按次数补录、查各周期历史；次数用完自动拦截 |
| 卡种数据库 | 列表/新增/编辑/删除；批量导入 CSV；按银行分组收起展开（默认收起） |
| 导出持卡 | 导出当前持卡对应的卡种信息 CSV（仅 12 项基础信息，不含个人隐私数据） |
| 备份 / 恢复 | 一键导出**全量个人数据 JSON**（持卡 + 权益 + 消费 + 账单 + 账单组，含卡种自动建库）；恢复支持**合并**（幂等，同 id 自动跳过，适合定期备份回灌）与**覆盖**（清空后以备份为准，适合迁移）两种模式，越界/非法字段自动钳制归一 |
| 主题 | 白色/深色一键切换，选择自动记忆 |
| 合并账单 | 把还款日相同的多张卡加入同一「账单组」，还款/账单提醒合并为 **1 条**（列出组内各卡与合计应还），不再逐卡刷屏；年费与月刷卡任务仍按卡独立 |
| 卡/票管理 | 优惠券（按次）、储值卡（按余额）、满减券（满减门槛校验）三类统一管理；按商家分组、类型筛选；核销/回退/充值全流水；独立商家目录（可先建商家后加券） |
| 会员储值 | 视频会员、健身年卡、储值卡等订阅资产；金额型（余额充值/消费）与次数型（使用/回退）两种模式；10 种分类分组展示；到期倒计时徽章 |
| 知识库 | 课程/专栏/社群/订阅等知识资产；付费周期（月付/年付/终身）、价格、进度、账号、标签管理；使用记录 +1/-1、下载/调用配额联动；续费/充值/退款/赠送付费流水 |
| 资产统计 | 会员余额、券剩余、知识库投入、权益核销率（加权）四大指标卡；资产结构条形图；统一动态流（会员流水+券核销+知识使用+权益使用合并倒序） |
| 到期提醒扩展 | 会员卡/卡票/知识库订阅三类资产临期自动进入提醒引擎（`assetExpiryDays` 规则，默认提前 7 天，0=关闭） |
| 日历订阅 | 生成 **ICS 订阅链接**，把还款日、年费日、账单到期、刷卡任务截止导入系统日历（Apple 日历 / Google 日历 / Outlook 等），订阅后自动更新；无需在应用内逐条查看提醒 |
| 其他 | 卡种库升级自动合并新卡（按 银行+名称+卡组织+等级 去重）；数据原子写入防损坏 |

## 日历订阅（ICS）

把各类时间提醒导入系统日历，订阅一次后自动跟随数据更新，无需反复打开应用查看。

- **入口**：设置 → 通知提醒设置 → 「日历订阅（ICS）」；输入访问令牌即可生成完整订阅链接并一键复制。
- **端点**：`GET /api/calendar.ics?token=<AUTH_TOKEN>`，返回 `text/calendar`。
  日历客户端无法携带登录 Cookie / Bearer，因此订阅链接必须带 URL token；浏览器已登录用户带 Cookie 也可直接打开。
- **包含事件**（均为全天事件，前 1 天 09:00 本地时间提醒，约 6 个月滚动窗口）：
  ① 还款日（含宽限期，合并账单组只出一条）；② 年费日；③ 账单到期（未还，含逾期未还）；④ 刷卡任务截止（当月月末）。
- **订阅方式**：Apple 日历「文件 → 新建日历订阅」、Google 日历「其他日历 → 通过网址添加」、Outlook「添加日历 → 从 Internet 订阅」，粘贴链接即可。
- 事件 UID 由卡片与日期派生、跨刷新稳定，日历不会因重复订阅产生重复事件。

## 数据与备份

- 业务数据在 Docker 命名卷 `cc-manager-data`（容器内 `/app/data`）的 SQLite 数据库 `cc-manager.db` 中，
  使用 Node 内置 `node:sqlite`（零 npm 依赖）：卡种库、持卡、消费记录、权益记录、账单流水、
  合并账单组、提醒配置、界面设置等各占 `kv` 表一行；损坏数据移入 `kv_bad` 隔离表，不静默丢弃。
- 邮箱配置 `imapConfig.json` 与同步状态 `mailState.json` 仍为独立 JSON 文件（同步模块直接读写，
  不进 SQLite，避免迁移时丢失授权码配置与已处理 UID）。
- 旧版 `*.json` 业务数据首次启动会自动导入 SQLite，原文件改名为 `*.migrated-<时间戳>` 备份保留。
- 备份：`docker run --rm -v cc-manager-data:/data -v %cd%:/backup alpine tar czf /backup/cc-manager-backup.tar.gz -C /data .`
  （PowerShell 中 `%cd%` 换成 `$(pwd)` 或绝对路径）
- **应用内备份（推荐）**：持卡页「备份」按钮下载 `cc-manager-backup-日期.json`，含持卡/权益/消费/账单/账单组与被引用卡种；
  「恢复」按钮选择该 JSON 即可合并或覆盖导入，卡种按 银行+名称+卡组织+等级 自动匹配、缺失自动创建。
  另有 API：`GET /api/mycards/export`（下载）、`POST /api/mycards/import`（body: `{ data, mode: "merge"|"replace" }`）。
- 恢复：把备份解压到卷对应目录即可；或直接把宿主机目录挂载为卷：
  `docker run -v /your/data/dir:/app/data ...`（容器内以 node 用户运行，注意宿主机目录的读写权限）

## 提醒功能（4 个通道）

顶栏点击 🔔 打开「提醒设置」，可配置 **WxPusher / Server酱³ / Bark / 企业微信** 四个通道（可同时启用），
容器常驻进程定时检查并推送，**不需要 cron**。

**提醒类型**

| 类型 | 触发条件 | 默认 |
|------|---------|------|
| 年费到期 | 需缴费（未达标/未抵扣/刚性）且剩余天数跨过 30/7/1 天阈值 | 每个阈值只推一次 |
| 还款日 | 距下次还款日 ≤ N 天（自动跨月） | N=3 |
| 月刷卡任务 | 月末最后 N 天仍未达标 | N=3 |
| 账单到期 | 账单日 + 宽限期后仍未还（含已过到期日） | 提前 N 天 + 逾期当天 |
| 资产到期 | 会员卡/储值卡、卡/票、知识库订阅临近到期 | 提前 7 天 |

> 多张卡合并账单后（见「合并账单」章节），整组只推 1 条还款提醒，不会逐卡轰炸。

**通道参数**

| 通道 | 参数 | 获取方式 |
|------|------|---------|
| WxPusher | appToken、UID（多个逗号分隔）、主题ID（可选）、消息前缀 | wxpusher.zjiecode.com 后台 |
| Server酱³ | SendKey（SCT/SCU 开头） | sct.ftqq.com |
| Bark | deviceKey、服务器地址（自建填自己的）、级别、分组 | iOS Bark App 复制 key |
| 企业微信 | Webhook Key、消息前缀、**微信兼容模式** | 企业微信群聊右上角 →消息推送→ 添加/查看 → 复制 Webhook 地址的 key 参数 |

> **企业微信「微信兼容模式」**：群机器人默认发 Markdown 消息，但在微信里（微信插件接收企业微信消息）
> 会显示「暂不支持此消息类型」。勾选后改发纯文本消息，微信端可正常显示，代价是格式降级为纯文本。

**安全建议**：所有推送凭证（appToken / SendKey / deviceKey / webhookKey）在 API 响应中一律以掩码
（`••••` + 末 4 位）返回，不会明文回传；但在磁盘 `data/notify.json` 上仍是明文。
更安全的做法是不填 UI、改用环境变量注入（配置为空时自动回退），这样凭证完全不落盘：

```yaml
services:
  cc-manager:
    # ...
    environment:
      - WXPUSHER_APP_TOKEN=AT_xxx
      - WXPUSHER_UIDS=UID_xxx
      - SERVERCHAN_SENDKEY=SCTxxx
      - BARK_DEVICE_KEY=xxxxx
      - WECOM_WEBHOOK_KEY=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

> 自建 Bark 服务请用 `NOTIFY_BARK_URL` 环境变量配置，不要填 UI 里的「服务器地址」——
> 该字段会校验为 https 且禁止指向内网地址（防 SSRF）。

- 去重：同一提醒（卡 + 周期 + 阈值）只推一次，避免刷屏
- 单通道失败不影响其余通道，失败原因记在「最近推送记录」里
- 上游返回非预期格式（HTTP 200 但不是 JSON）会被判为**失败**并写明原因，不会静默记成成功
- 手动验证：设置页可「发送测试」与「立即检查」；也可 `curl -X POST http://localhost:3000/api/notify/check`
  （启用 AUTH_TOKEN 时需带 `-H "Authorization: Bearer $AUTH_TOKEN"`）

## 访问控制与安全

**默认行为**：未设置 `AUTH_TOKEN` 时，服务**只允许本机（回环地址）访问**，局域网与公网来源
一律返回 403。这样即使误把端口暴露出去，也不会被直接读取数据。

**开放局域网/公网访问**：必须显式设置 `AUTH_TOKEN`：

```bash
# 1) 生成一个高强度令牌
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"

# 2) 写入 .env（与 docker-compose.yml 同目录）
echo "AUTH_TOKEN=刚生成的令牌" > .env

# 3) 把 docker-compose.yml 的端口绑定从 127.0.0.1:3000:3000 改成 3000:3000
docker compose up -d
```

浏览器首次访问会弹出令牌输入框，登录后凭 HttpOnly 会话 Cookie 免登录（30 天）。
命令行调用可改用请求头：`curl -H "Authorization: Bearer $AUTH_TOKEN" http://host:3000/api/mycards`。

**反向代理部署**：若应用部署在 nginx/Caddy 等反代之后，**必须**额外设置：

```bash
# .env 追加两行（TRUST_PROXY 缺 AUTH_TOKEN 时服务拒绝启动，防止静默裸奔）
AUTH_TOKEN=刚生成的令牌
TRUST_PROXY=1
```

- `TRUST_PROXY=1` 后客户端来源按 `X-Forwarded-For` 最左值判定（回环限制、登录限流均生效）；
  未设置时该头**不参与判定**，客户端可伪造，反代场景下所有请求源地址都是本机，
  「仅回环」模式会失效——这就是必须成对配置的原因
- 反代侧请覆写头避免伪造链污染：`proxy_set_header X-Forwarded-For $remote_addr;`

**其它已内置的防护**

| 项 | 说明 |
|---|---|
| 端口默认只绑回环 | `docker-compose.yml` 用 `127.0.0.1:3000:3000`，避免 Docker 端口映射对所有网卡放行 |
| 会话 Cookie | `HttpOnly`（XSS 偷不到）+ `SameSite=Lax`（阻断跨站表单 CSRF）；反代启用 HTTPS 时设 `TRUST_HTTPS=1` 追加 `Secure` |
| 安全响应头 | 全部响应带 CSP（`script-src 'self'` 等）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: same-origin`，作为 XSS 转义疏漏时的第二道防线 |
| query token 白名单 | `?token=` 仅对 `GET /api/calendar.ics` 生效（日历客户端带不了 Cookie）；其余 API 只认 Cookie/Bearer，令牌不会进浏览器历史或反代访问日志 |
| CSV 公式注入消毒 | 导出 CSV 中以 `= + - @` 制表符/回车开头的单元格前置 `'`，防 Excel/WPS 打开时执行公式 |
| 凭证掩码 | 推送 token 在 API 响应中只回末 4 位；掩码提交视为「不修改」，不会误覆盖 |
| SSRF 防护 | Bark「服务器地址」必须 https 且不得解析到私有/环回/链路本地/保留网段；IP 按**数值**判定（IPv6 各等价写法如 `::ffff:7f00:1` 无法绕过） |
| 关闭接口 | `POST /api/shutdown` 需鉴权，且拒绝跨站来源 |
| 登录限速 | 同一 IP 连续 5 次令牌错误则锁定 60 秒 |
| 请求体上限 | 超过 20MB 返回 **413**（原实现直接断连，客户端只看到连接重置） |
| 路径穿越 | 静态文件目录逃逸拦截（带路径分隔符比较），畸形 URL 返回 400 且不影响进程存活 |

## 性能说明

- **静态资源**：启动时一次性读入内存并预压缩，`app.js` 传输从 86.8KB 降到 23.2KB（gzip 省 73%），
  并启用 `ETag` 条件请求（内容未变返回 304，省掉整个响应体）与 `Cache-Control: max-age=3600`
- **数据文件**：默认写紧凑 JSON（去缩进，体积省约 23%）。需要人类可读的缩进格式时设 `PRETTY_JSON=1`
- **写入路径**：所有写操作是「读缓存数组 → 改 → 原样回写」，校验与写入之间没有 await 让出点，
  因此并发写不会丢更新；代价是写入期间事件循环被同步 IO 阻塞（个人规模下无感，
  数据量到数万条时「记一笔」的耗时会随文件大小线性增长）

## 合并账单（多卡共用一次提醒）

同一家银行的多张卡常常共用还款日，逐卡提醒会很吵。把这几张卡加进同一个**账单组**后：

- **还款提醒合并为 1 条**：标题如「还款提醒」招行合并还款 3 天后到期（3 张卡合并）」，正文列出每张卡与银行到期日
- **账单流水提醒同样合并**：同一组同一出账月的未还账单聚成一条，给出**合计应还**与最晚到期日
- **年费提醒、月刷卡任务不合并**：这两类本就按卡独立（年费金额与刷卡任务互不相干）

**组内必须同还款日**（v1 策略）：建组/改组/编辑持卡时会校验，还款节奏不一致直接拒绝并提示是哪两张卡冲突。
判定不只是比当天日期，而是按未来 14 个月逐月推算「最后还款日」——`每月固定日 5 号` 与 `账单日后 4 天`
可能在某个月恰好同一天，换月就错开，这种组合会被正确识别为不一致。还款方式、账单日、宽限期任一项不同也算不一致。

**用法**

1. 持卡列表工具栏点「合并账单」→ 填组名 → 勾选成员（至少 2 张，已在其他组的卡会自动置灰）→ 新建
2. 或在「编辑持卡」里用「合并账单组」下拉把单张卡加入/移出已有组（只列出还款日匹配的组）
3. 持卡行会显示「合并账单 · 组名」徽章；抽屉里可看到组内成员与按月合计，也可一键「退出合并账单」
4. 解散组、删光组内成员时组会自动清理，不会留下僵尸组

> 数据存于 `billGroups.json`（仅组名），成员关系记在每张持卡的 `billGroupId` 上——单一事实来源，
> 不会出现两处不一致。组内成员不足 2 张或组不存在时，持卡的引用会在启动时自动清空。

## 还款与账单（宽限期 / 账单流水）

还款日期体系对齐金山文档「信用卡掌柜」的口径：

- **还款方式二选一**：`每月固定日`（固定日不晚于账单日时自动落到次月）或 `账单日后 N 天`
- **宽限期**：`最后可还款日 = 银行到期日 + 宽限期`；且宽限期**参与选期判断**——过了到期日但仍在宽限期内仍算本期，不会误跳下期
- **主表还款日永远指向未来**（过即跳下期），判断是否漏还看「账单流水」的**是否已还**
- **预警分级**：还款（已逾期/今日到期/3天内/本周内/正常）、年费（无年费/本年豁免/已过日/7天内/本月内/正常）
- **账单流水**：按月记录（出账月份/金额/到期日/是否已还/还款日期），支持一键生成本期账单；标记已还自动填日期，改回未还自动清空
- **年费达标三路**：无年费 / 手工声明年份 / 自动判定（金额或笔数，含「已刷核定期」跨年闸门）
- **权益增强**：类型标准化（17 种）、`总额度 -1 = 不限次`、有效期至、周期支持「一次性/无固定」
- **免息期**：自动推导最长免息期与「建议消费日」（账单日次日免息最长）
- 列表支持按「本月需还款 / 年费临近 / 已达标 / 有未还账单 / 有剩余权益」筛选，按名称/年费临近/还款临近/银行排序

> 老数据零改动：原有的 `repaymentDay` 会自动迁移为 `repayMode=fixed + repayValue=原值`，宽限期默认 3 天。

## 账单邮件同步（QQ 邮箱）

从 QQ 邮箱自动抓取信用卡账单邮件，解析出**账单总额、到期还款日**与**逐笔消费明细**，
直接写入账单流水与消费记录 —— 不用手抄账单。

### 配置（在前端页面填，不用改容器）

首页工具栏 → **「账单同步」** → 填 QQ 邮箱与授权码 → **保存配置**（立即生效，无需重启容器）。

1. 登录 [mail.qq.com](https://mail.qq.com) → **设置 → 账号与安全** → 开启 **IMAP/SMTP 服务**
   （需短信验证）→ 生成 **16 位授权码**
2. 在「账单同步」弹窗里填：
   - **QQ 邮箱地址**：如 `12345678@qq.com`
   - **授权码**：上一步的 16 位码（**不是 QQ 密码**）
   - **邮箱文件夹**：从下拉选择，选项由 IMAP `LIST` 动态返回（中文文件夹名自动解码，选中后按服务端原始名同步）；默认 `INBOX`，若已把账单归到 QQ 邮箱的「信用卡」文件夹，直接选它即可
   - **最近天数**：默认 30；填 **0 = 不限天数（扫全部邮件）**。要用 0 抓历史账单，需先在 QQ 邮箱
     「设置 → 账号与安全 → POP3/IMAP/SMTP/Exchange/CardDAV 服务」的**收取选项**里把「收取」从「最近 30 天」改成「**全部**」，
     否则 IMAP 只会暴露近 30 天的邮件（网页端搜到的历史账单在协议层看不到）
   - **主题包含关键词**：默认 `电子账单`，只抓主题含此词的邮件（工行主题「中国工商银行信用卡电子账单」也含此词）；显式留空 = 不过滤（一般不用改）
   - 勾选「每 30 分钟自动拉取账单邮件」（不勾选则只能手动触发）
3. 点「保存配置」，然后先点「**预演（不写库）**」验证解析结果，确认无误再「立即同步」

**主题过滤的工作方式**：默认按 `电子账单` 过滤——IMAP 服务端先按 `SUBJECT` 筛一遍（省流量），
客户端再按**解码后的主题**复核一次，防止中文编码导致漏筛。若服务器不支持该搜索，
会自动退回全量搜索并由客户端兜底过滤。只有主题含「电子账单」四字的邮件才被识别为账单，
营销邮件、扣款通知等一律跳过。
⚠️ 关键词必须与实际主题**连续匹配**：主题是「电子合并账单」时不含连续「电子账单」四字，会被过滤；
若你的账单确为这类变体，可在页面把关键词改成实际主题词。

> **安全说明**：授权码存于 `data/imapConfig.json`（与推送凭证 `notify.json` 同一套明文机制），
> GET 接口只返回掩码（`••••` + 末 4 位）、不回传真值。
> ⚠️ **备份 `data/` 目录时会带上授权码**，请自行留意。
> 不想让它落盘的用户可用环境变量注入（见下方「环境变量方式」）。

<details>
<summary>环境变量方式（不想让授权码落盘时用）</summary>

在部署目录建 `.env`（参考 `.env.example`）：

```bash
IMAP_USER=你的QQ号@qq.com
IMAP_PASS=上一步的16位授权码
IMAP_ENABLED=1
```

`docker compose up -d --build` 重建容器生效。
**环境变量优先于页面配置**：一旦检测到环境变量已配置，页面上的配置区会变为只读
（防止用户改坏部署级预置配置），此时页面保存接口返回 409。

</details>

### 使用

首页工具栏 **「账单同步」** 按钮：

| 按钮 | 行为 |
|---|---|
| **预演（不写库）** | 只报告「解析出了什么、匹配到哪张卡」，**不写任何数据** —— 首次配置时先用它确认解析正确 |
| **立即同步** | 真正导入账单与消费明细 |
| **从存档重建** | 用当前业务规则从已存档的解析结果重新派生账单/流水，补齐历史漏掉的数据（如退款），幂等不重复 |
| **重拉历史补档** | 忽略已处理标记、天数与未读限制，全量重拉历史邮件补齐存档；完成后再点「从存档重建」 |

### 邮件存档与业务重放

同步时每封成功解析的邮件都把**完整解析结果**（含全部原始明细与退款标记）存入 `data/cc-manager.db` 的
`mailArchive` 表（按 UID 幂等）。业务数据（账单/流水）从存档派生，不再依赖邮箱是否还有增量。

退款/还款识别、消费清洗这些规则迭代后，点「**从存档重建**」即可补齐历史漏掉的数据，不用重连邮箱。
如果历史邮件是加存档功能之前同步的（存档为空），先点「**重拉历史补档**」全量拉取填档，再重建。

### 匹配与幂等

- **持卡匹配**：严格「银行 + 卡号后四位」双命中；匹配不到时账单/流水照常入库、持卡栏留空，
  新增对应持卡后自动回填。**不做「只有一张持卡就归过去」兜底** —— 那会把所有银行的账单挂到同一张卡
- **不重复导入**：已处理的邮件 UID 记录在 `data/mailState.json`（UID 在邮箱内稳定，序号会漂移不能用），
  重复拉取同一封邮件不会重复写库
- **账单唯一性**：同一张卡 + 同一个出账月份只允许一条账单（与手工建账口径一致）
- **消费去重**：按「类型 + 日期 + 金额 + 摘要」判重（类型进键，避免同额消费与退款互相吞掉）

### 各家银行邮件格式差异

不同银行的邮件版式差异很大（HTML 表格 / 纯文本 / PDF 附件），解析规则集中在
`server/mailbill.js` 的 `AMOUNT_RULES` / `DATE_RULES` 规则表里，收到新样本只需加规则、不必改骨架。

**PDF 附件账单**：中行等银行的邮件正文只有一句「请查收」，账单全在 PDF 附件里。
正文解析不出账单要素时会自动回退到 PDF：`server/pdftext.js` 用内置 `zlib` 解压 PDF 流、
解析 ToUnicode CMap 还原文字（零 npm 依赖），再由 `server/mailbill.js` 提取金额、还款日、
账单日、卡尾号与消费明细。扫描版（图片）PDF 没有文字层，暂不支持。

**目前支持的识别标签**：

| 类别 | 识别的标签 |
|---|---|
| 金额 | 本期应还金额 / 本期应还 / 账单金额 / 应还金额 / 合计金额、最低还款额、账户总余额 |
| 日期 | 到期还款日 / 最后还款日 / 还款截止日、账单日 / 出账日 |
| 卡号 | 尾号 1234、卡号 ****5678（自动还款/活期账户等储蓄卡尾号会排除） |
| 银行 | 按发件人域名与主题识别（招行/交行/农行/工行/建行/中行/中信/浦发/兴业/光大/平安/广发/民生） |

**专用版式解析器**（同一行标签解析不了时按发件人+版式特征分派）：

| 银行 | 发件人 | 版式 | 明细规则 | 专属清洗 |
|---|---|---|---|---|
| 广发 | `creditcard@cgbchina.com.cn` | 一行一笔，`(消费)/(还款)/(退款)` 写在括号里 | 正数=消费；还款/退款负数标记跳过 | 去类型前缀与货币单位 |
| 招商 | `ccsvc@message.cmbchina.com` | 纵向表格，交易日/摘要/金额/卡尾各占一行，日期仅 MMDD | 年份取账单月份；正数=消费、负数=还款 | 去 CN 国家码与商家序号 |
| 中国银行 | PDF 附件 | FlateDecode 流解压 + ToUnicode CMap | 交易日聚合 | 去页码 |
| 中信 | PDF 附件（年度账单） | 按字体资源分别解码 ToUnicode CMap | 一份 PDF 拆 11~12 期，每期一条账单；负数标退款、还款入账排除 | 去主卡前缀 |

**中信年度账单**：一份 PDF 含全年 11~12 期。`server/pdftext.js` 的 `extractLinesByFont()`
按页面字体资源把 F1~Fn 绑到各自的 ToUnicode CMap 再解码 —— 通用做法把所有 CMap 合成一张表，
相同 CID 在不同字体子集里互相覆盖（2023-01-31 被解成 `4245/23/53`）。
导入时按期拆成多条账单，交易明细归入各自月份；「银联入账/…」等还款入账不进流水，
负数商户交易作为退款冲减消费。2021 版金额带千分位逗号（如 `4,579.60`），金额正则已兼容；
同一账户的旧卡 8953 与新卡 9120 会同时出现在账单里，解析时统一归一到新卡 9120，
避免一个账户被拆成两张卡。

> 各家银行的发件人、版式特征、解析入口、清洗规则集中在 `server/mailbill.js` 的 `BILL_TEMPLATES` 注册表。
> 解析分派与消费明细清洗都按模板走，避免通用规则在不同银行间串台；**新增银行只需在注册表加一条模板**，
> 不改解析骨架。模板需「发件人 + 版式特征」双命中才生效，否则回退通用解析。

> 识别不出来的邮件会在同步结果里标为「未识别到账单金额」，**不会写错数据**。
> 把真实邮件样本给我即可补规则。

### 消费明细清洗与展示

同步解析出的逐笔消费会先清洗再入库（`server/mailbill.js` 的 `cleanMailTxn()`）：

- 摘要去掉完整卡号与 `**** 3305` 这类掩码尾号、页码 / 页脚噪声，压缩多余空白
- 金额统一转正；还款行不进入消费记录，退款作为冲减项进流水（`type='refund'`，显示为负数）
- 按摘要关键词推断支付渠道与消费分类；入库明细标记 `source: 'mail'`
- **每笔明细独立成一条消费记录**，不汇总；判重按「日期 + 金额 + 完整摘要 + 卡尾号」，
  空摘要不会被误判为重复（旧版用摘要前缀匹配，会把不同明细吞掉）

每条明细附带闭环字段，便于对账与回溯：

| 字段 | 含义 |
|---|---|
| `bank` | 银行标签，优先取账单邮件识别出的银行（比持卡表更贴近真实交易银行） |
| `cardTail` | 脱敏卡号，只保留后 4 位，不存完整卡号 |
| `mailUid` | 来源邮件 UID，可回溯到原始账单邮件（`source=file` 时为空） |
| `source` | `mail` = 邮箱同步，`file` = 消费记录页上传账单文件；手工记录无此字段 |
| `sourceFile` | `source=file` 时的来源文件名，悬停来源徽章可见 |

清洗后的金额型消费统一在顶部导航 **「消费记录」** 页呈现（位于「我的持卡」与「卡/票」之间），
表格直接显示银行徽章、`**** 3305` 形式的脱敏卡号与来源标记（悬停可见邮件 UID 或来源文件名），
可按本月 / 本年 / 累计、来源（邮箱同步 / 文件导入 / 手工）、持卡筛选，按日期倒序，支持删除。

页内两个账单入口：

- **邮箱账单同步**：原「我的持卡」页按钮迁入，配置与预演逻辑不变（见上一节）。
- **导入账单文件**：先选银行，再上传 `.pdf / .eml / .html / .htm / .txt`（≤12MB，base64 传输需为 20MB 请求体上限留余量）。
  可按住 Ctrl / ⌘ 一次选多份（如中信年度账单 2023 + 2024），前端逐份调用单文件接口、单份失败不影响其余，最后统一汇总成败；
  批量时所有文件按同一个所选银行解析，不同银行请分批导入。
  文件按所选银行走对应模板解析（用户选的银行优先于自动推断），每笔明细独立成一条消费记录；
  上传前可点「预演（不写库）」确认匹配持卡、账单金额与明细条数。重复导入按
  「日期 + 金额 + 完整摘要 + 卡尾号」判重，不会重复入库。若「我的持卡」里没有同银行的卡，
  会明确报错并提示先添加，不会把账单挂到别家银行的卡上。

对应接口 `GET /api/consumptions` 与 `POST /api/bills/import`；按卡的原有消费明细入口保持不变。

## 批量导入 CSV

表头（与原版模板一致）：

```
银行,卡片名称,卡等级,卡组织,年费,免年费类型,刷免条件,免年费政策,起批额度,主要权益,申请条件,备注
```

- 免年费类型：`消费刷免`（条件填金额如 `10万`）、`笔数刷免`（如 `10笔`）、`积分抵扣`（如 `10000`）、
  `资产存免`（如 `500000`）、`刚性`（填 0）、`免年费`（填 0）
- 金额支持纯数字或数字+单位（`50000`、`5万`）
- 多个权益用 `|` 分隔
- 已存在的卡种自动跳过，不会重复导入

## 与原版的差异

- 原版为 Windows/Mac 桌面程序（后台服务 + 托盘图标）；Docker 版为 Web 服务，任意设备浏览器访问
- 原版数据为加密存储；Docker 版业务数据为明文 SQLite，邮箱配置/同步状态为明文 JSON（方便备份和迁移，容器请放在可信环境使用）
- 内置卡种库为示例数据（83 张/15 家银行），与原版 82 张的清单不完全相同，可自行导入补充
- 未实现：托盘/菜单栏图标（容器内无桌面环境意义）、自动打开浏览器

## 技术栈

- 后端：Node.js 原生 `http` 模块，**零 npm 依赖**（路由、SQLite 存储、CSV 解析、IMAP 协议、MIME 解码均为内置实现）
- 前端：原生 JS SPA + CSS 变量主题，无构建步骤
- 存储：Node 内置 `node:sqlite`（KV 表，事务原子写入）；邮箱配置/同步状态仍为独立 JSON 文件
- 镜像：`node:24-alpine`，非 root 用户运行，带健康检查
- 账单邮件同步：Node 原生 `tls` 手写 IMAP4 客户端（`server/imap.js`），MIME 解码（QP/base64/GBK）同文件内实现
- PDF 附件解析：`server/pdftext.js` 手写 FlateDecode 解压 + ToUnicode CMap 解码，零 npm 依赖

## 本地开发（不起容器）

```bash
node server/index.js        # 默认 http://localhost:3000
PORT=8080 node server/index.js
DATA_DIR=./data node server/index.js
```

## 开发自检（可选）

十二套自动化验证脚本，均无需额外依赖（`ui-test` 需 jsdom）：

| 脚本 | 覆盖范围 | 断言数 |
|------|---------|--------|
| `tools/dates-test.js` | 日期引擎：账单/还款日推导、宽限期选期、预警分级、跨年闰日钳制 | 39 |
| `tools/notify-test.js` | 提醒引擎：五通道推送、去重、年费达标判定、权益生命周期与接口边界、合并账单组、**数据文件类型安全与损坏隔离、sentLog 淘汰**、wecom 微信兼容模式转换、**SSRF IPv6 等价写法拦截 / CSV 公式注入消毒 / TRUST_PROXY 与 query token 白名单** | 226 |
| `tools/backup-test.js` | 备份导出/导入：merge 幂等、replace 全量替换、卡种四元组映射、外键回填、导入上限 | 54 |
| `tools/qa-wecom-e2e.js` | 企业微信通道端到端：mask 回显、test 推送结构、前端 collect 一致性、卡片 DOM 归属 | 35 |
| `tools/imap-test.js` | IMAP 客户端：TLS 连接、登录、选箱、UID 搜索/拉取、**literal 字节精确性（中文正文不截断）**、MIME 解码（QP/base64/GBK/multipart）、**主题过滤与不支持/静默 0 封的回退**、**sinceDays=0 不带 SINCE 条件** | 38 |
| `tools/mailbill-test.js` | 账单邮件解析：金额/日期归一、HTML 表格与纯文本、**汇总行不误判为明细**、负数转正与退款标记、储蓄卡尾号排除、**广发/招行专用版式、模板注册表与按行清洗** | 97 |
| `tools/mailimport-test.js` | 账单同步链路：解析→匹配持卡→写库、**幂等（重复拉取不重复写）**、账单同月唯一、dryRun 预演不落盘 | 41 |
| `tools/mailconfig-test.js` | 前端邮箱配置：保存生效、**授权码只回掩码**、掩码串视为不修改、环境变量预置时锁定、**主题关键词配置与清空**、**sinceDays=0 配置与越界钳制** | 48 |
| `tools/consumptions-test.js` | 全局消费记录：`cleanMailTxn()` 去噪与渠道/分类推断、`/api/consumptions` 跨卡汇总与筛选、日期倒序、排除笔数型、**明细逐条落库与银行/卡尾/邮件 UID 闭环字段** | 21 |
| `tools/billimport-test.js` | 账单文件导入：参数校验与大小上限、TXT/EML/PDF 三种格式、**模板命中与银行覆盖**、dryRun 不写库、重复导入幂等、`source=file` 筛选、无匹配卡拦截 | 41 |
| `tools/pdfbill-test.js` | PDF 附件账单：文本提取、金额/还款日/卡尾解析、MIME 附件还原、端到端入库、中信年度多期（含 2021 千分位金额与旧卡归一） | 41 |
| `tools/ui-test.js` | 前端逻辑：页面渲染、抽屉、记一笔、补录、权益超限拦截、编辑持卡、卡种库、主题切换、**合并账单组交互（含成员移出）**、账单文件多选 | 82 |

```bash
node tools/dates-test.js             # 纯逻辑，直接跑
node tools/notify-test.js            # 内置 mock 服务，直接跑
node tools/backup-test.js            # 内置 mock 服务，直接跑
node tools/qa-wecom-e2e.js           # 内置 mock 服务，直接跑
node tools/imap-test.js              # 本地模拟 IMAP 服务器（自签证书），直接跑
node tools/mailbill-test.js          # 纯逻辑，直接跑
node tools/mailimport-test.js        # 本地模拟 IMAP + 临时数据目录，直接跑
node tools/mailconfig-test.js        # 纯逻辑，直接跑
node tools/consumptions-test.js      # 本地 mock 服务 + 临时数据目录，直接跑
node tools/billimport-test.js        # 本地 mock 服务 + 临时数据目录，直接跑（PDF 用例样本缺失时跳过）
node tools/pdfbill-test.js           # 真实 PDF 样本（中行/工行/中信，缺失时跳过对应用例）

npm i                                # jsdom 是 devDependencies，仅供 ui-test 使用
node server/index.js &               # 先起服务
node tools/ui-test.js                # 直接跑，无需 NODE_PATH
```

> `ui-test` 默认连 `localhost:3000`，端口不同时用 `TEST_PORT=3311` 指定。
> jsdom 只在 `devDependencies`，Dockerfile 不 COPY `node_modules`，**容器运行时仍是零依赖**。
> 各套脚本结尾都会打印「通过 N/M 项」，便于直接核对断言总数。

## API 摘要

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /api/health | 健康检查 |
| GET | /api/meta | 渠道/分类/免年费类型等枚举 |
| GET/PUT | /api/settings | 主题、银行顺序、折叠状态 |
| GET | /api/stats | 首页统计 |
| GET/POST | /api/cards | 卡种库查询/新增 |
| PUT/DELETE | /api/cards/:id | 卡种编辑/删除 |
| POST | /api/cards/import | CSV 批量导入 |
| GET | /api/cards/export | 导出持卡对应卡种 CSV |
| GET/POST | /api/mycards | 持卡查询（响应含 data + stats + banks 合并统计）/新增 |
| GET | /api/mycards/export | 持卡备份下载（全量 JSON，含权益/消费/账单/账单组与被引用卡种） |
| POST | /api/mycards/import | 持卡备份恢复（body: `{ data, mode: "merge"|"replace" }`，merge 幂等） |
| PUT/DELETE | /api/mycards/:id | 持卡编辑/删除 |
| POST | /api/mycards/:id/consumptions | 记一笔消费 |
| POST | /api/mycards/:id/consumptions/count | 补录消费笔数 |
| GET | /api/consumptions?scope=month\|year\|all&source=all\|mail\|file\|manual&myCardId=\<id\> | 全局消费记录（跨卡汇总；每条带 `bank` / `cardTail` / `mailUid` / `sourceFile` 闭环字段，响应含 records/total/count，日期倒序） |
| GET | /api/mycards/:id/consumptions?scope=month\|year\|all | 消费明细（按卡） |
| POST | /api/mycards/:id/benefits/:idx/usage | 权益记一笔 |
| POST | /api/mycards/:id/benefits/:idx/count | 权益补录次数 |
| GET | /api/mycards/:id/benefits/:idx/history | 权益周期历史 |
| GET/POST | /api/bills | 账单流水查询/新增 |
| PUT/DELETE | /api/bills/:id | 账单标记已还/删除 |
| POST | /api/mycards/:id/bills/generate | 生成本期账单 |
| POST | /api/mails/sync | 账单邮件同步（body: `{dryRun}` 预演、`{force}` 全量重拉补档） |
| POST | /api/mails/replay | 从存档重放，用当前规则重新派生账单/流水（幂等） |
| GET | /api/mails/archive | 存档概览（数量与最近几封） |
| POST | /api/bills/import | 账单文件导入（body: `{bank, fileName, base64, dryRun}`；`dryRun=true` 只预演不写库；支持 PDF/EML/HTML/TXT） |
| GET | /api/mails/status | 邮箱配置状态与已处理邮件数 |
| GET/PUT | /api/mails/config | 邮箱配置读写（授权码只回掩码，环境变量预置时只读） |
| GET/POST | /api/billgroups | 合并账单组查询/新建（校验组内同还款日） |
| PUT/DELETE | /api/billgroups/:id | 改组名与成员/解散组 |
| POST | /api/mycards/:id/points | 积分抵扣开关 |
| POST | /api/mycards/:id/asset | 资产达标开关 |
| GET | /api/calendar.ics?token=\<AUTH_TOKEN\> | ICS 日历订阅（还款日/年费日/账单到期/刷卡任务截止；约 6 个月滚动窗口，提前 1 天提醒） |
| GET | /api/assets/meta | 扩展资产枚举（会员分类/券类型/知识库类型与分类/周期） |
| GET | /api/assets/stats | 资产聚合统计（会员余额/券剩余/知识投入/权益核销率/资产结构） |
| GET | /api/assets/feed?limit=N | 统一动态流（会员流水+券核销+知识使用+权益使用合并倒序） |
| GET | /api/assets/expiring?days=N | 三类资产到期扫描（含 daysLeft/value） |
| GET/POST | /api/memberships | 会员卡/储值卡查询（含 remaining）/新增 |
| PUT/DELETE | /api/memberships/:id | 会员卡编辑/删除（编辑保留流水） |
| POST | /api/memberships/:id/txn | 会员卡流水：金额型 topup/consume、次数型 use/undo |
| GET/POST | /api/vouchers | 卡/票查询/新增（coupon/storedcard/fullred，旧类型自动映射） |
| PUT/DELETE | /api/vouchers/:id | 券编辑/删除 |
| POST | /api/vouchers/:id/use | 券核销/撤销（满减券校验门槛，body 传 amount/undo） |
| POST | /api/vouchers/:id/topup | 储值型券充值/金额核销（body: `{ kind: "topup"|"consume", amount }`） |
| GET/POST | /api/voucherbrands | 独立商家目录（同名查重） |
| PUT/DELETE | /api/voucherbrands/:id | 商家编辑/删除 |
| GET/POST | /api/knowledge | 知识库资源查询（含 active）/新增 |
| PUT/DELETE | /api/knowledge/:id | 资源编辑（保留 useLog/history）/删除 |
| POST | /api/knowledge/:id/use | 使用 +1/回退（quota 联动：countMax 拦截、download/call 扣减） |
| POST | /api/knowledge/:id/history | 付费流水（renew/recharge/use/refund/gift） |
| POST | /api/shutdown | 优雅退出（数据安全落盘） |
