# CC-Manager 部署清单（群晖 NAS）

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
