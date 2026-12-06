# 部署说明（生产环境）

示例线上地址：**https://your-domain.example.com**

> ⚠️ 对外域名与项目目录名可以不同。换域名后要同步清理旧域名的 DNS、证书与 acme.sh
> 账户，否则旧证书会持续续期并写回废弃目录。

## 部署架构

```
用户 → Cloudflare DNS(only) → Nginx :443 (宝塔) → Node v26.14.0 :8789 → SQLite
                                                    │
                                          宝塔 Node 项目: comic_example_com
                                          目录: /www/wwwroot/old.your-domain.example.com
                                          数据: ./data/comic.db
```

- **Node 版本**：**v26.14.0**（LTS Lithium）。`node:sqlite` 要求 22+，v26 实测正常。
  路径 `/www/server/nodejs/v26.14.0/bin/node`。
  ⚠️ 系统默认 `/usr/bin/node` 是 **v18.19.1，跑不了 `node:sqlite`**（报
  `ERR_UNKNOWN_BUILTIN_MODULE`）——任何手工运维命令都必须用绝对路径或面板。
- **端口**：8789（监听 `127.0.0.1`，只由 Nginx 反代对外）。端口来自项目根目录的
  `port.conf` 文件；优先级 `PORT` 环境变量 > `port.conf` > 8788。
- **数据**：SQLite 文件在 `data/comic.db`，属主 `www:www`，权限 `750`。**不要进 git**。

## 宝塔面板（当前唯一管理入口）

站点已登记在宝塔「网站」列表：

| 项 | 值 |
|---|---|
| 站点 id | <面板分配> |
| 项目名 | `comic_example_com`（面板强制 `^\w+$`，不能带点） |
| 项目类型 | Node |
| 项目目录 | `/www/wwwroot/old.your-domain.example.com` |
| 启动选项 | `npm start`（来自 package.json 的 scripts） |
| 项目端口 | `8789` |
| Node 版本 | `v26.14.0` |
| 绑定外网 | `your-domain.example.com:80` |
| 运行用户 | `www` |
| 日志目录 | `/www/wwwlogs/nodejs` |

**真实数据源（重要）**：宝塔新版把业务库拆到了 `panel/data/db/` 子目录：

- 站点表 → `/www/server/panel/data/db/site.db`（表 `sites` / `domain`）
- SSL 表 → `/www/server/panel/data/db/ssl_data.db`（表 `ssl_info`）

**不是** `panel/data/default.db`（该库 2026-04 后不再更新，sites 表是空的），
**也不是** `panel/data/system.db`（那是监控数据）。

Nginx vhost：`/www/server/panel/vhost/nginx/node_comic_example_com.conf`
**手工改会被面板重写覆盖**，改配置请走面板。

## 日常运维

```bash
# 健康检查
curl -s https://your-domain.example.com/api/ping
# 期望：{"ok":true,"service":"comic-studio",...}

# 看日志
tail -f /www/wwwlogs/nodejs/comic_example_com.log

# 看进程（面板用 pid 文件管进程，不是 systemd）
cat /www/server/nodejs/vhost/pids/comic_example_com.pid
# pid 是 `npm run start` 父进程，node 是它的子进程：
ps -ef | grep -E "npm run start|node server.js" | grep -v grep
# 确认实际 node 版本（pid 换成 node 进程的 PID）：
ls -l /proc/<node_pid>/exe
# 期望：-> /www/server/nodejs/v26.14.0/bin/node

# 改代码后重新发布（本地 → 服务器）
rsync -avz --delete --exclude='.git/' --exclude='data/' --exclude='node_modules/' \
  ./ root@YOUR_SERVER_IP:/www/wwwroot/old.your-domain.example.com/ -e "ssh -p YOUR_SSH_PORT"
ssh -p YOUR_SSH_PORT root@YOUR_SERVER_IP 'chown -R www:www /www/wwwroot/old.your-domain.example.com'
# 然后在面板点「重启」
```

> ⚠️ `--delete` 会删服务器上的 `data/` 吗？**不会**——已 `--exclude='data/'`。
> 但仍建议发布后核对 `data/comic.db` 还在。
> ⚠️ 面板的「重启」按钮是唯一的重启方式；不要用 `nohup` 手工拉起进程。

### 面板「重启」等价操作（应急用）

面板的启停脚本在 `/www/server/nodejs/vhost/scripts/comic_example_com.sh`，
本质是 `npm run start` + 写 pid 文件。等价的手工重启（仅在面板不可用时）：

```bash
ssh -p YOUR_SSH_PORT root@YOUR_SERVER_IP 'bash -s' <<'REMOTE'
OLDPID=$(cat /www/server/nodejs/vhost/pids/comic_example_com.pid 2>/dev/null)
[ -n "$OLDPID" ] && { pkill -P "$OLDPID"; kill "$OLDPID"; }
pkill -f "npm run start"; pkill -f "node server.js"; sleep 2
su -s /bin/bash www -c "bash /www/server/nodejs/vhost/scripts/comic_example_com.sh"
sleep 3; ps -ef | grep -E "npm run start|node server.js" | grep -v grep
REMOTE
```

必须以 `www` 用户启动（脚本里已固化），否则 SQLite 文件的属主会变。

## 证书

- **由宝塔面板签发并自动续期**（Let's Encrypt，CN = `your-domain.example.com`，
  有效期至 <证书到期日>）。
- **续期真源**：`/www/server/panel/vhost/ssl_saved/<SSL_SAVED_HASH>/`
  （另有副本 `vhost/ssl/your-domain.example.com/`）。宝塔面板续期时写这里并同步到
  vhost 引用的目录。
- **vhost 引用**：`/www/server/panel/vhost/cert/comic_example_com/{fullchain.pem,privkey.pem}`
  （目录名 = **项目名** `comic_example_com`，不是域名）。
- 宝塔走自己的 `panel/config/letsencrypt_v2.json` 订单机制，**与 `/root/.acme.sh` 无关**。
- 查面板 SSL 记录：
  ```bash
  sqlite3 /www/server/panel/data/db/ssl_data.db \
    "select id,subject,dns,not_after from ssl_info where subject like '%cosmic%'"
  ```

## 已清理的历史遗留（2026-12-06）

- `cert/old.your-domain.example.com/`、`cert/comicstudio/`、`cert/comic_studio/` —— 旧 comic 域证书目录
- `/root/.acme.sh/old.your-domain.example.com_ecc/` —— 手工签发 comic 证书留下的 acme.sh 账户
  （**已 `acme.sh --remove -d old.your-domain.example.com --ecc` 注销**；不注销的话它的
  `Le_Webroot` 指向仍存在的项目目录，会持续续期并把证书写回废弃目录）

备份：`/root/backup-comic-cert-cleanup-<时间戳>/`（路径亦记于 `/root/.last-comic-cleanup-backup`）。

## 会话鉴权（标准方案）

**凭据只有一份**：服务端登录/注册时下发的 `HttpOnly Cookie`（`comic_token`）。
前端 JS 不持有、不保存任何 token。

| 层 | 机制 | 说明 |
|---|---|---|
| 凭据传输 | `Set-Cookie: comic_token=…; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=2592000` | `HttpOnly` = JS 读不到；`Secure` = 只走 HTTPS（本地 http 调试自动省略）；`SameSite=Lax` = 跨站不携带 |
| 前端请求 | `fetch(path, { credentials: 'same-origin' })` | 浏览器自动带 cookie，**不需要拼 `Authorization` 头** |
| 图片请求 | `<img src="/api/assets/xxx/image">` | 浏览器直接发起、无法加自定义头，靠同一枚 cookie 鉴权 |
| 服务端校验 | `authUser()` 先查 cookie，再兼容 `Authorization: Bearer`（仅供 curl 调试） | Bearer 兼容分支保留但**不是主通道** |
| 滑动续期 | 每次成功鉴权重新下发 cookie，30 天空闲有效期 | 图片接口不重复下发，避免几十个并发请求各带一个 `Set-Cookie` |
| 绝对上限 | `sessions.exp` 列（90 天），到点强制失效并删行 | 老库用 `ALTER TABLE` 迁移并回填 |
| CSRF 防护 | `SameSite=Lax`（浏览器层）+ 写操作校验 `Origin` 是否与 `Host` 同源（服务端层） | 无 `Origin` 头的非浏览器客户端（curl）放行 |

### 为什么是单一凭据

早期版本是**双通道**：Bearer token 存 `localStorage` + HttpOnly cookie 供图片请求。
两份凭据各自过期，会出现「cookie 过期但本地 token 还在」的窗口——此时前端显示已登录，
但用户上传的素材 `<img src>` 全部 401 裂开，且没有任何提示。

改成单一凭据后，这个窗口**在结构上不存在**：只有一枚 cookie，它有效就全有效，
它失效就整体回到登录门。

### 运维含义

- **不要在 `localStorage` 里找 token**——没有了。前端鉴权状态一律以 `GET /api/me`
  的返回为准（200 = 已登录，401 = 未登录）。
- **登出**：`POST /api/logout` 会删掉 `sessions` 行并用 `Max-Age=0` 清掉浏览器 cookie，
  前端无需清理任何本地存储。
- **强制下线某个用户**：
  ```bash
  sqlite3 /www/wwwroot/old.your-domain.example.com/data/comic.db \
    "DELETE FROM sessions WHERE owner=(SELECT id FROM users WHERE username='xxx');"
  ```
  下次该用户的请求会收到 401 并被清掉 cookie。
- **处理重置登记**（`about.html` 提交的用户名 + 邮箱）：
  ```bash
  # 查看待处理登记
  sqlite3 /www/wwwroot/old.your-domain.example.com/data/comic.db \
    "SELECT id,username,email,datetime(ts/1000,'unixepoch') FROM reset_requests WHERE done=0 ORDER BY ts;"
  # 手工核对邮箱后，用 tools/reset-password.js 改密并记下 done
  ```
  服务端只登记不自动改密、不发邮件；核对无误后用 tools 脚本设新密码，手工发邮件告知用户，
  最后 `UPDATE reset_requests SET done=1 WHERE id=<登记id>;`。
- **本地 http 调试**时 cookie 不带 `Secure`（服务端按 `X-Forwarded-Proto`/`X-Scheme`
  判断），线上反代后自动带上。

## 已知的运维边界

- **限速是应用层的，不是网关层的**：`auth_guard` 表按维度记失败次数
  （见下节）。它是**兜底**而非主力，公网暴露建议在 Nginx 再加一层
  `limit_req`（`http` 块 `limit_req_zone $binary_remote_addr zone=comic:10m rate=5r/m;`）。
  两层不冲突：Nginx 拦得更早，应用层负责「按用户名/按 IP」这种 Nginx 表达不了的维度。
- **密码无找回**：只能删库重注册（`DELETE FROM users WHERE username='xxx'`）。
- **删素材不清理引用**：删掉已用于画布的素材后，画布仍保留该 `assetId`，渲染会缺图。
- **单机 SQLite**：无异地备份。备份建议 `sqlite3 data/comic.db ".backup"` 后再 rsync。

## 人机验证与注册防滥用

注册与登录都必须先答对一道**服务端出题**的算术题（如 `3 + 5`）。
答案只存在服务端，客户端拿到的只有题面和一个一次性 token。

| 层 | 机制 | 实现 |
|---|---|---|
| 出题 | `GET /api/challenge?purpose=login\|register` | 服务端生成 `a + b`，答案与题目一起写进 `human_challenges` 表；只回题面与 token，不回答案 |
| 题目一次性 | 校验时 `DELETE FROM human_challenges WHERE token=?` | 同一张题不能用第二次，挡住「先解一次再重放」 |
| cookie 绑定 | token 必须与 `comic_chal` cookie 一致 | 防止把别处解出的答案搬过来；cookie 是 `HttpOnly; SameSite=Lax` |
| 用途绑定 | 表里存 `purpose`，登录的题不能用于注册 | 前端切模式时会重新取题 |
| 最短作答时间 | 题目记录 `nb`（最早可提交时刻），默认签发后 +1 秒 | 挡住「拿到题立刻提交」的纯脚本 |
| 蜜罐 | 表单里有个移出屏幕的 `authHoney` 字段 | 真人看不见，脚本会照填 |
| 失败补题 | 认证失败时响应里带一张新题 + 新 cookie | 题目是一次性的，不补发用户就没法重试；补发题沿用原 `nb`，所以改完密码再提交不会被自己拦下 |

### 限速维度（`auth_guard` 表）

失败计数分三类，**刻意不混在一起**——混在一起会出现
「手滑输错几次密码 + 算错两道题」就把正常用户锁死：

| 维度 | 键 | 窗口 / 阈值 | 统计什么 |
|---|---|---|---|
| `bot` | IP | 10 分钟 / 15 次 | 蜜罐被填、答太快、算错、缺题、题目用途不符 |
| `cred` | **用户名** | 15 分钟 / 20 次 | 密码错误（撞库针对的是具体账号，按用户名计才拦得住） |
| `chal` | IP | 10 分钟 / 120 次 | 出题频率，防止被当成写库接口刷 |

### 运维含义

- **改阈值**：改 `server.js` 顶部 `BOT_MAX_FAILS` / `CRED_MAX_FAILS` / `CHAL_MAX_FAILS`。
- **手动解封某个账号**（比如用户被误锁）：
  ```bash
  sqlite3 /www/wwwroot/old.your-domain.example.com/data/comic.db "DELETE FROM auth_guard;"
  ```
  该表存的只有哈希键与计数，没有明文 IP，清空即可。
- **不用清空挑战题**：过期的题会被 `pruneChallenges` 自动清（TTL 10 分钟）。
- **人机验证是「防机器人注册」不是「防密码爆破」**：密码爆破靠 `cred` 维度的限速，
  两者是互补的。

