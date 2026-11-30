# CC-Manager 部署清单（群晖 NAS）

> ⚠️ **仅适用于群晖 NAS。** 用 **1Panel** 部署的看 `DEPLOY-1PANEL.md`。
> 生成时间：2026-11-30　代码版本：`284f221`（远程 `main`）
> 完整说明见 `DEPLOY-SYNOLOGY.md`，本文只给**可直接照抄的命令**。

---

## 一、先判断你是哪种情况

| 情况 | 判断方法 | 走哪节 |
|---|---|---|
| **A. 首次部署** | `sudo docker volume ls \| grep -E "guanka\|cc-manager"` 无输出 | 第二节 |
| **B. 从旧版升级**（服务名还是 `guanka`） | 上面的命令能看到 `guanka-data` 开头的卷 | 第二节 + **第五节卷迁移（必做）** |

⚠️ **B 情况最容易踩坑**：项目改名后卷名变成 `cc-manager-data`，新卷是空的，
不迁移就直接启动会**看不到任何旧数据**。

---

## 二、首次部署（SSH 方式，5 步）

```bash
# 1. 建目录
sudo mkdir -p /volume1/docker/cc-manager
cd /volume1/docker/cc-manager

# 2. 拉代码
sudo git clone https://github.com/pcicq/CC-Manager.git .

# 3. 生成访问令牌（局域网访问必做）
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
# ↑ 复制输出，写进 .env

# 4. 写 .env
sudo tee .env > /dev/null <<'EOF'
AUTH_TOKEN=把上面生成的值粘这里
EOF

# 5. 构建启动
sudo docker compose up -d --build
sudo docker compose logs -f    # Ctrl+C 退出，不影响服务
```

验证：

```bash
sudo docker compose ps          # STATUS 应显示 healthy
curl -s http://127.0.0.1:3000/api/health
# 期望：{"ok":true,"version":"1.2.4",...}
```

浏览器打开 `http://<NAS内网IP>:3000`，输入 `.env` 里的令牌登录。

> `/api/health` 是唯一免鉴权的接口 —— 用它验证服务是否活着。
> 其他接口（账单、邮箱配置等）在命令行访问需要带令牌：
> `curl -H "Authorization: Bearer $(grep AUTH_TOKEN .env | cut -d= -f2)" http://127.0.0.1:3000/api/bills`

---

## 三、账单邮件同步（可选，新功能）

**不用改 `.env`**，直接在页面上配：

1. 登录 [mail.qq.com](https://mail.qq.com) → 设置 → 账号与安全 → 开启 **IMAP/SMTP 服务**
   → 生成 **16 位授权码**
2. 页面首页工具栏 → **「账单同步」** → 填邮箱 + 授权码 → 勾选「每 30 分钟自动拉取」→ **保存配置**
3. 先点「**预演（不写库）**」看解析结果对不对 → 再点「立即同步」

配置存在 `data/imapConfig.json`，授权码明文（与推送凭证同机制）——**备份 `data/` 会带上它**。

---

## 三·B、拉不动 Docker Hub 时：用镜像仓库（腾讯云 TCR 等）

实测记录（2026-11-30，本机）：`registry-1.docker.io` **拉不动**，
`hkccr.ccs.tencentyun.com` / `ccr.ccs.tencentyun.com` 正常（401 = 服务在，只是要认证），
`mirror.ccs.tencentyun.com` **DNS 已解析不了**（网上文章还在推荐它，别信）。

### 先同步基础镜像到你的仓库（关键：必须多架构）

`node:24-alpine` 是多架构 manifest（`linux/amd64` + `linux/arm64/v8`）。
群晖 DS920+ 是 amd64、DS220+ 是 arm64，**两个都要有**。

```bash
# ❌ 错误做法：pull+tag+push 只推当前机器的架构，另一台 NAS 会报 no matching manifest
# ✅ 正确：imagetools create 复制整个 manifest list
docker buildx imagetools create \
  -t hkccr.ccs.tencentyun.com/<你的命名空间>/node:24-alpine \
  node:24-alpine

# 验证架构齐全（应同时看到 amd64 与 arm64）
docker buildx imagetools inspect hkccr.ccs.tencentyun.com/<你的命名空间>/node:24-alpine
```

也可以在 TCR 控制台配「镜像同步」规则（服务端自动同步，省事且保持多架构）。

### NAS 上构建时指定仓库

```bash
cd /volume1/docker/cc-manager
echo "BASE_IMAGE=hkccr.ccs.tencentyun.com/<你的命名空间>/node:24-alpine" >> .env
sudo docker compose up -d --build
```

或临时指定：`BASE_IMAGE=... sudo docker compose up -d --build`。

> 私有仓库需要登录：NAS 上执行 `sudo docker login hkccr.ccs.tencentyun.com`，
> 凭据写进 NAS 的凭据存储，不会进项目文件。

### 更省事：本地构建完整镜像推过去，NAS 只负责拉

NAS 现场构建要下载 node 镜像，慢且依赖网络。直接推成品更稳：

```bash
# 本地（能连 Docker Hub 的机器）
docker build -t hkccr.ccs.tencentyun.com/<你的命名空间>/cc-manager:1.2.4 .
docker login hkccr.ccs.tencentyun.com
docker push hkccr.ccs.tencentyun.com/<你的命名空间>/cc-manager:1.2.4

# NAS 上改成只拉不构建
# docker-compose.yml 里把 build 段注释掉，image 改成 TCR 地址
sudo docker compose up -d
```

> ⚠️ **供应链**：指向自己的仓库 = 把基础镜像的信任从 Docker Hub 转移到你自己的 TCR。
> 你自己控制是可控的；但团队部署时别人也在依赖你的仓库，得保证同步及时、
> 定期核对 digest（`docker buildx imagetools inspect` 能看到 digest）。

## 四、备份与恢复（命令已实测）

```bash
cd /volume1/docker/cc-manager
sudo mkdir -p /volume1/docker/backup

# 备份：走容器内路径，不依赖宿主机卷名
sudo docker compose exec -T cc-manager tar cf - -C /app/data . \
  > /volume1/docker/backup/cc-manager-$(date +%Y%m%d).tar

# 恢复
sudo docker compose up -d
sudo docker compose exec -T cc-manager sh -c "cd /app/data && tar xf -" \
  < /volume1/docker/backup/cc-manager-20261130.tar
sudo docker compose restart
```

> 卷的实际名字是 `cc-manager_cc-manager-data`（compose 加项目名前缀），
> 写 `cc-manager-data` 会找不到。上面命令走容器内路径，规避了这个坑。

---

## 五、从旧版升级（卷迁移，必做）

```bash
cd /volume1/docker/cc-manager
sudo git pull
sudo docker compose down

# ① 查旧卷真名（老卷也带前缀）
sudo docker volume ls | grep guanka-data
# 输出形如：local  guanka-data_guanka-data

# ② 查新卷真名
NEW_VOL=$(sudo docker volume ls -q | grep cc-manager-data)

# ③ 迁移（OLD_VOL 换成 ① 查到的完整名字）
OLD_VOL=guanka-data_guanka-data
sudo docker run --rm \
  -v "$OLD_VOL":/from -v "$NEW_VOL":/to \
  node:24-alpine sh -c "cp -a /from/. /to/"

# ④ 启动
sudo docker compose up -d
sudo docker compose logs -f
```

确认新实例数据无误后，删除旧卷释放空间（**不可恢复，先验证**）：

```bash
sudo docker volume ls -q | grep guanka-data | xargs -r sudo docker volume rm
```

---

## 六、常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 启动后看不到旧数据 | 卷名改了，没迁移 | 走第五节 |
| 浏览器跳登录页 / 403 | 未设 `AUTH_TOKEN` | 设 `.env` 里的 `AUTH_TOKEN`；macOS Docker Desktop 必现（端口转发走 proxy，源地址不是回环），Linux/群晖正常 |
| `docker volume rm cc-manager-data` 报 no such volume | 真实名字带前缀 | `docker volume ls \| grep cc-manager-data` 查 |
| `Bind mount failed` | 宿主目录不存在 | 群晖不会自动建目录，先 `mkdir` |
| `EACCES: permission denied` | 绑定目录属主不是 uid 1000 | `sudo chown -R 1000:1000 <目录>` |
| 首次构建慢 | 拉 `node:24-alpine` | 首次 1～3 分钟正常 |

---

## 七、一键自检

```bash
cd /volume1/docker/cc-manager
TOKEN=$(grep AUTH_TOKEN .env | cut -d= -f2)

echo "1. 容器:"; sudo docker compose ps
echo "2. 健康:"; curl -s http://127.0.0.1:3000/api/health; echo
echo "3. 邮箱配置:"; curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3000/api/mails/config; echo
echo "4. 账单数:"; curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3000/api/bills | head -c 200; echo
echo "5. 卷:"; sudo docker volume ls | grep cc-manager-data
```

> ⚠️ 设了 `AUTH_TOKEN` 后，**除 `/api/health` 外的接口都需要鉴权**，裸 curl 会返回 401。
> 命令行用 `-H "Authorization: Bearer $TOKEN"`；
> `?token=` 只对 `GET /api/calendar.ics` 生效（白名单），其他接口用不了。
