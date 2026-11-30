# CC-Manager 部署指南（1Panel）

> 适用：1Panel 面板（V1 / V2 均可）管理的 Linux 服务器。
> **不适用于群晖 NAS**（那是另一套路径，见 `DEPLOY-SYNOLOGY.md`）。

---

## 0. 先看这里：1Panel 与命令行的三个关键差异

| 差异点 | 命令行 | 1Panel 面板 |
|---|---|---|
| compose 文件位置 | 自己指定 | `{1Panel安装目录}/1panel/docker/compose/<编排名>/`，**目录里只有 YAML，没有源码** |
| 拉代码 | 自己 `git clone` | 编排**没有「远程仓库」来源**，只有「编辑 / 路径选择 / 模板」三种 |
| 直接 `build: .` | 可以 | **不行** —— 编排目录里没有源码，构建必然失败 |

所以 1Panel 部署有两条路，先选一条：

| 路线 | 适合 | 前提 |
|---|---|---|
| **A. 面板拉成品镜像**（推荐） | 服务器网络受限 / 不想在服务器上构建 | 能在别处构建镜像，或能访问镜像仓库 |
| **B. 源码放编排目录再构建** | 想让服务器直接用 GitHub 源码 | 服务器能访问 GitHub + 能拉到 node 基础镜像 |

---

## 1. 路线 A：面板拉成品镜像（推荐）

### 1.1 镜像已构建并推送（无需重复操作）

> **已经做完了** —— 镜像已推到腾讯云 TCR，直接跳到 §1.2 拉取即可。
> 下面是重新构建的完整命令（换代码版本或改 Dockerfile 后才需要重跑）。

### 1.1' 在本地构建镜像

**如果 1Panel 服务器是 x86_64**（绝大多数 Linux VPS 是）——本地 Mac 是 arm64，
必须交叉构建，否则推过去是 arm64 镜像，服务器拉下来直接 `exec format error`：

```bash
cd CC-Manager

# 交叉构建 amd64 并载入本地（Docker Desktop 的 buildx 自带 QEMU，能跑）
docker buildx build --builder desktop-linux --platform linux/amd64 --load \
  -t cc-manager:1.3.5-amd64 .

# 导出成 tar，1Panel 可直接导入
mkdir -p dist
docker save cc-manager:1.3.5-amd64 -o dist/cc-manager-1.3.5-amd64.tar
```

**如果服务器是 arm64**（软路由、ARM 小主机）：去掉 `--platform` 参数即可：

```bash
docker build -t cc-manager:1.3.5-arm64 .
docker save cc-manager:1.3.5-arm64 -o dist/cc-manager-1.3.5-arm64.tar
```

**不确定服务器架构？** 先查：

```bash
uname -m    # x86_64 → amd64；aarch64 → arm64
```

**一次出两个架构**（推镜像仓库时用，OCI 格式不能直接 `docker load`）：

```bash
docker buildx build --builder desktop-linux \
  --platform linux/amd64,linux/arm64 \
  --output type=oci,dest=dist/cc-manager-multi.tar .

# 推到仓库（多架构直接 push，不需要先 build 出 amd64）
docker login hkccr.ccs.tencentyun.com
docker buildx build --builder desktop-linux \
  --platform linux/amd64,linux/arm64 \
  --push -t hkccr.ccs.tencentyun.com/pcicq/ccmanager:1.3.5 .
```

> ⚠️ 多架构镜像**只能 push，不能 load**（`docker load` 不接受 manifest list）。
> 要拿到本地 tar 用 `--output type=oci,dest=xxx.tar` 或 `--load`（仅单架构）。

> `--builder desktop-linux` 是必需的：默认的 `buildkit` builder 会往
> `~/.docker/buildx/activity/` 写状态文件，在受限环境下会报
> `operation not permitted`。若 `desktop-linux` 不存在，`docker buildx create --use desktop-linux`。

### 1.2 镜像已经在腾讯云 TCR 上（推荐）

镜像已推送到腾讯云容器镜像服务，**amd64 + arm64 双架构**：

```
hkccr.ccs.tencentyun.com/pcicq/ccmanager:1.3.5
digest: sha256:c4e7c2c4ddae04769bd5bf7909270b7649e9c6ac0c71066269b09fec538b5d44
```

面板里操作：

1. **容器 → 仓库 → 添加**：地址填 `hkccr.ccs.tencentyun.com`，
   用户名与密码用你的 TCR 凭据
   （⚠️ **http 仓库加授信需要重启 Docker 服务**；若面板提示不生效，
   走 §1.3 的 tar 导入，或用 `docker login` 手工登录：
   `docker login hkccr.ccs.tencentyun.com -u <用户名> -p <密码>`）
2. **容器 → 镜像 → 拉取**：填 `hkccr.ccs.tencentyun.com/pcicq/ccmanager`，
   标签 `1.3.5`

> 拉下来的镜像会自动选对架构（服务器 amd64 就取 amd64 那份，arm64 同理）。

> ⚠️ **升级后浏览器可能还显示旧界面** —— 浏览器缓存了旧的 css/js。
> 强制刷新：**Mac `Cmd+Shift+R` / Windows `Ctrl+Shift+R`**。
> 1.3.1 起静态资源改用 `Cache-Control: no-cache` + ETag 条件请求，
> 内容变了会自动失效，之后不用再手动强刷。

### 1.3 备用：不配仓库，直接导入 tar

不想在面板里配仓库认证的话，用本地构建好的 tar：

1. 把 `dist/cc-manager-1.3.5-amd64.tar` 上传到 1Panel 服务器（面板「主机 → 文件」）
2. **容器 → 镜像 → 导入**：选那个 tar 文件，等进度条走完

> ⚠️ tar 只有 amd64。服务器若是 arm64，这个文件用不了 ——
> 走 §1.2 拉 TCR 上的多架构镜像，或本地用
> `docker buildx build --builder desktop-linux --platform linux/arm64 --load -t cc-manager:1.3.5-arm64 .`
> 单独构建一份。

### 1.3 创建编排

**容器 → 编排 → 创建编排 → 来源选「编辑」**，编排名填 `cc-manager`，
粘贴下面这段（**只写 image，没有 build 段**）：

```yaml
services:
  cc-manager:
    image: hkccr.ccs.tencentyun.com/pcicq/ccmanager:1.3.5
    container_name: cc-manager
    ports:
      - "127.0.0.1:3000:3000"
    volumes:
      - /opt/1panel/docker/compose/cc-manager/data:/app/data
    environment:
      - AUTH_TOKEN=换成你的令牌
      - TZ=Asia/Shanghai
    restart: unless-stopped
```

要改的三处：

| 占位 | 怎么改 |
|---|---|
| `image:` | 已是完整地址 `hkccr.ccs.tencentyun.com/pcicq/ccmanager:1.3.5`，不用改 |
| `AUTH_TOKEN` | `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"` 生成 |
| 数据目录 | 换成你自己的路径（见下） |

**数据目录必须先建好并给权限**（容器内用 uid 1000 的 `node` 用户运行）：

```bash
sudo mkdir -p /opt/1panel/docker/compose/cc-manager/data
sudo chown -R 1000:1000 /opt/1panel/docker/compose/cc-manager/data
sudo chmod 755 /opt/1panel/docker/compose/cc-manager/data
```

> 也可以用 1Panel 的「容器 → 存储」创建本地存储卷，但**直接绑定目录更直观** ——
> 你能在 1Panel 的「主机 → 文件」里直接看/改 JSON 数据文件。

---

## 2. 路线 B：源码放编排目录，面板里构建

### 2.1 先把源码放进编排目录

```bash
cd /opt/1panel/docker/compose
sudo git clone https://github.com/pcicq/CC-Manager.git cc-manager
```

### 2.2 面板里创建编排

**容器 → 编排 → 创建编排 → 来源选「路径选择」**，
选 `/opt/1panel/docker/compose/cc-manager/docker-compose.yml`。

> 「路径选择」的关键：compose 文件在哪，**`build.context: .` 就指向哪**。
> 仓库的 compose 文件与源码同级 → 构建上下文正确。

### 2.3 改端口与令牌

编辑 `/opt/1panel/docker/compose/cc-manager/docker-compose.yml`：

```yaml
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      - AUTH_TOKEN=换成你的令牌
```

数据卷建议改成**绑定目录**（比命名卷好在 1Panel 里能直接看文件）：

```yaml
    volumes:
      - /opt/1panel/docker/compose/cc-manager/data:/app/data
```

建目录 + 给权限（同 §1.3）：

```bash
sudo mkdir -p /opt/1panel/docker/compose/cc-manager/data
sudo chown -R 1000:1000 /opt/1panel/docker/compose/cc-manager/data
```

### 2.4 启动

**容器 → 编排 → 找到 cc-manager → 启动**。构建日志在编排详情页里看。

---

## 3. 反向代理与 HTTPS（推荐）

裸 IP:端口只适合局域网自用。要公网访问就走反代：

1. **网站 → 创建网站 → 反向代理**
2. 主域名填你的域名（如 `cards.example.com`）
3. 代理地址填 `http://127.0.0.1:3000`
4. 创建后到「网站 → 证书」申请 Let's Encrypt 免费证书，绑定到该站点
5. 打开「网站配置 → 配置文件」，确认 `proxy_set_header` 传了真实 IP：

```nginx
proxy_set_header Host $host;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $scheme;
```

**⚠️ 走反代后必须设 `TRUST_PROXY=1`**，否则服务把反代当成客户端、
判定「非本机访问」而拒绝一切请求。在编排的 `environment` 里加一行：

```yaml
      - TRUST_PROXY=1
```

`TRUST_PROXY=1` 且未设 `AUTH_TOKEN` 时**服务会拒绝启动**（安全设计），所以两者必须同时有。

---

## 4. 邮箱数据源：账单邮件同步

把 QQ 邮箱变成数据源 —— 信用卡账单邮件进来后，自动解析出**账单总额、到期还款日、
逐笔消费明细**，写进账单流水与消费记录，不用手抄。

### 4.1 两个前置条件（缺一不可）

**① QQ 邮箱必须先开 IMAP 服务**（默认是关的）：

1. 登录 [mail.qq.com](https://mail.qq.com) → **设置 → 账号与安全**
2. 开启 **IMAP/SMTP 服务**（需短信验证）
3. 生成 **16 位授权码** —— 这是要填进应用的，**不是 QQ 密码**

**② 服务器要能出站到 imap.qq.com:993**（IMAP over SSL）：

```bash
# 在 1Panel 终端里测连通性
timeout 5 bash -c 'cat < /dev/null > /dev/tcp/imap.qq.com/993' && echo "IMAP 端口通" || echo "不通"
```

不通就在 1Panel 的**主机 → 防火墙**里放行出站 993，或检查云厂商安全组。

### 4.2 配置（在页面上配，不改编排文件）

页面首页工具栏 → **「账单同步」** → 填：

| 字段 | 填什么 |
|---|---|
| QQ 邮箱地址 | 如 `12345678@qq.com` |
| 授权码 | 上面生成的 16 位码 |
| 服务器 / 端口 | 默认 `imap.qq.com` / `993`，不用改 |
| 每 30 分钟自动拉取 | 想自动同步就勾上 |
| 搜索范围 | 默认「最近 30 天（含已读）」。**账单邮件常已被你读过变成「已读」，只抓未读会漏**。要更久以前的就调大天数，或勾「只看未读」 |

→ **保存配置**（立即生效，不用重启容器）

### 4.3 先预演，再正式同步

1. 点 **「预演（不写库）」** —— 只报告「解析出了什么、匹配到哪张卡」，**不写任何数据**。
   结果里会逐封列出：主题、匹配到的卡、账单金额/月份、消费条数。
2. 核对无误后点 **「立即同步」** 真正导入。

> 预演结果里如果某封显示「未识别到账单金额」或「未匹配到持卡」，
> 说明该银行的邮件版式还没适配 —— 把它原样发给我，我按实际格式补解析规则。

### 4.4 搜索范围说明

| 选项 | 含义 |
|---|---|
| **最近 N 天（含已读）**（默认 30 天） | 抓最近 N 天收到的**全部**邮件，不管已读未读。账单邮件通常已被你在网页端看过变成「已读」，所以默认必须含已读 |
| **只看未读** | 只抓未读。**不建议** —— 你一旦看过账单邮件，它就再也抓不到了 |

已处理过的邮件不会被重复拉取（UID 记录在 `data/mailState.json`），但统计里会单独报告
「其中 N 封此前已处理过」，不会让你误以为没抓到。

### 4.5 幂等：不会重复导入

- 已处理的邮件 UID 记在 `data/mailState.json`（UID 在邮箱内稳定，序号会漂移不能用）
- 同一张卡 + 同一个出账月份只允许一条账单
- 消费明细按「日期 + 金额 + 摘要」判重

所以**同一个邮箱反复点同步是安全的**，不会把数据翻倍。

### 4.6 数据落在哪

- 邮箱配置：`data/imapConfig.json`（授权码明文，与推送凭证同机制 —— **备份数据目录会带上它**）
- 已处理邮件记录：`data/mailState.json`
- 账单 → `data/bills.json`；消费明细 → `data/consumptions.json`

### 4.7 不想让它落盘授权码？

那就在编排的 `environment` 里注入（此时页面配置区变只读、不能改）：

```yaml
    environment:
      - AUTH_TOKEN=你的令牌
      - IMAP_USER=12345678@qq.com
      - IMAP_PASS=你的16位授权码
      - IMAP_ENABLED=1
```

两者**二选一**，环境变量优先。

---

## 5. Docker Hub 拉不动时（实测本机 registry-1.docker.io 已挂）

`node:24-alpine` 是多架构镜像（amd64 + arm64），同步到自己的仓库**必须用 imagetools**，
`pull + push` 只会推你当前机器的架构：

```bash
docker buildx imagetools create \
  -t hkccr.ccs.tencentyun.com/<你的命名空间>/node:24-alpine \
  node:24-alpine

# 确认两个架构都在
docker buildx imagetools inspect hkccr.ccs.tencentyun.com/<你的命名空间>/node:24-alpine
```

走路线 B 时，在编排的 compose 里加 build 参数：

```yaml
    build:
      context: .
      args:
        BASE_IMAGE: hkccr.ccs.tencentyun.com/<你的命名空间>/node:24-alpine
```

> 走路线 A（拉成品镜像）时这一步不用管 —— 成品镜像已经构建好了。

**实测记录（2026-11-30）**：`registry-1.docker.io` 拉不动；
`hkccr.ccs.tencentyun.com` / `ccr.ccs.tencentyun.com` 正常；
`mirror.ccs.tencentyun.com` **DNS 已解析不了**（网上文章还在推荐它，别信）。

---

## 6. 备份与恢复

### 用 1Panel 自带备份（推荐）

**计划任务 → 添加备份任务**，类型选「容器卷备份」/「指定目录备份」，
目标 `/opt/1panel/docker/compose/cc-manager/data`，保留策略自己定。

### 命令行备份

```bash
cd /opt/1panel/docker/compose/cc-manager
sudo mkdir -p /opt/1panel/backup
sudo docker compose exec -T cc-manager tar cf - -C /app/data . \
  > /opt/1panel/backup/cc-manager-$(date +%Y%m%d).tar
```

恢复：

```bash
sudo docker compose up -d
sudo docker compose exec -T cc-manager sh -c "cd /app/data && tar xf -" \
  < /opt/1panel/backup/cc-manager-20261130.tar
sudo docker compose restart
```

> 网页恢复：**我的持卡**页 → **恢复** → 选备份 JSON（不含提醒配置 `notify.json`）。

### 升级

```bash
cd /opt/1panel/docker/compose/cc-manager
sudo git pull                       # 路线 B
sudo docker compose up -d --build   # 路线 B
```

路线 A 则在面板里重新拉新版镜像并「重建编排」。数据在卷里，**升级不丢数据**。

---

## 7. 自检

```bash
cd /opt/1panel/docker/compose/cc-manager
TOKEN=$(grep AUTH_TOKEN docker-compose.yml | cut -d= -f2 | tr -d '" ')

echo "1. 容器:"; sudo docker compose ps
echo "2. 健康:"; curl -s http://127.0.0.1:3000/api/health; echo
echo "3. 邮箱配置:"; curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3000/api/mails/config; echo
echo "4. 账单:"; curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3000/api/bills | head -c 200; echo
```

> `/api/health` 是唯一免鉴权接口。其他接口命令行访问要带
> `-H "Authorization: Bearer $TOKEN"`；`?token=` 只对 `GET /api/calendar.ics` 生效。

---

## 8. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 编排启动失败，报找不到源码 | 编排目录里没有源码却写了 `build: .` | 走路线 A（用 image），或走路线 B（先 clone） |
| 容器起来但页面打不开 | 端口被占 / 未建数据目录 / 权限不对 | `docker compose logs` 看报错；`chown -R 1000:1000` 数据目录 |
| 反代后一直跳登录页 | 反代下未设 `TRUST_PROXY=1` | 编排 environment 加 `TRUST_PROXY=1`（并确保有 `AUTH_TOKEN`） |
| 改了数据目录后数据“消失” | 换了路径 = 换了卷 | 旧路径的数据需手动 `cp -a` 过去 |
| 账单同步连不上邮箱 | QQ 邮箱默认关闭 IMAP | 网页端开启 IMAP 服务并生成授权码 |
| 拉 node 镜像超时 | Docker Hub 不通 | 走 §5，用自己的仓库 |
| 面板里改不了 compose | 编排是「本地」类型 | 编排详情 → 编辑；或直接改文件后 `docker compose up -d` |

---

## 9. 端口占用提醒

部署前确认 3000 没被占：

```bash
sudo ss -tlnp | grep -E ':3000|:8888|:80|:443'
```

- **8888** —— 1Panel 面板默认端口，别撞
- **80 / 443** —— 1Panel 的 OpenResty 反代会用
- **3000** —— CC-Manager 默认，一般空闲；被占就换一个（如 `3001`）

改端口时，编排的 `ports` 和反代的「代理地址」要同步改。
