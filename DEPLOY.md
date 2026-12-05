# 部署说明（生产环境）

线上地址：**https://your-domain.example.com**

> ⚠️ 域名是 **cosmic**，不是 comic。2026-12-06 起 comic 域名已废弃（DNS 已删、证书与
> acme.sh 账户已清理）。历史文档里凡出现 `old.your-domain.example.com` 的部署信息均已失效。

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
| 站点 id | 13 |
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

## 已知的运维边界

- **没有速率限制**：登录/注册接口无防爆破。公网暴露前建议在 Nginx 加
  `limit_req`（`http` 块 `limit_req_zone $binary_remote_addr zone=comic:10m rate=5r/m;`）。
- **没有验证码**：同上。
- **密码无找回**：只能删库重注册（`DELETE FROM users WHERE username='xxx'`）。
- **前端鉴权只认 localStorage 的 token**：HttpOnly cookie 只供 `<img src>` 图片请求用，
  不承担前端登录态。刷新页面靠 localStorage 持久化。
- **删素材不清理引用**：删掉已用于画布的素材后，画布仍保留该 `assetId`，渲染会缺图。
- **单机 SQLite**：无异地备份。备份建议 `sqlite3 data/comic.db ".backup"` 后再 rsync。
