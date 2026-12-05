# 宝塔面板配置指南（Node 项目）

> 本文件记录**在宝塔面板里把这个项目跑起来**的配置项。
> **线上已按此配置上线并验证通过**（2026-12-06），域名 `your-domain.example.com`。
> 如需重建，照下面参数填即可。

## 面板机制要点（先看这几条，能少踩坑）

| 事项 | 结论 |
|---|---|
| **项目名** | 必须是 `^\w+$`（**字母/数字/下划线，不能带点**）。实际用 `comic_example_com` |
| **节点版本** | 必须 **22+**（`node:sqlite` 要求）。系统 `/usr/bin/node` 是 v18，**用不了**。实际用 **v26.14.0** |
| **端口** | 反代固定指向 `http://127.0.0.1:{端口}`，应用必须监听同一端口 → 用 `port.conf` |
| **环境变量** | 面板 Node 项目**不支持自定义环境变量** → 端口走 `port.conf` 文件 |
| **package.json** | **必须存在**（面板的启动选项从 `scripts` 里选）；有它就必须有 `node_modules` 目录 |
| **证书路径** | 面板从 `vhost/cert/{项目名}/` 读 → 目录名是**项目名** `comic_example_com` |
| **数据目录** | `data/comic.db` 是 SQLite，**不能删**（删了等于清空所有账号/画布/草稿） |

---

## 第一步：安装 Node 版本（若已装可跳过）

面板 → **网站** → **Node 项目** → 添加项目时选 Node 版本；
若列表里没有 26.x，先去面板的 Node 版本管理器安装 **v26.14.0**（LTS Lithium）。

> 面板只认 `/www/server/nodejs/` 下自己装的版本，所以要用面板装。
> 装完路径形如 `/www/server/nodejs/v26.14.0/bin/node`。

## 第二步：添加 Node 项目

面板 → **网站** → **Node 项目** → **添加 Node 项目**：

| 字段 | 填什么 |
|---|---|
| **项目名称** | `comic_example_com`（不带点！面板正则强制） |
| **项目目录** | `/www/wwwroot/old.your-domain.example.com` |
| **启动选项** | `npm start`（来自 package.json 的 scripts） |
| **项目端口** | `8789`（与 `port.conf` 一致） |
| **Node 版本** | `v26.14.0` |
| **绑定外网** | 开启，域名填 `your-domain.example.com` |
| **是否开机启动** | 是 |
| **运行用户** | `www` |
| **包管理器** | `npm` |

添加后点 **「启动」**。

> 注意：**域名填 cosmic 不是 comic**。项目目录名仍是 `old.your-domain.example.com`（历史遗留，
> 不用改），但对外域名和证书都是 `your-domain.example.com`。

## 第三步：配置 SSL

面板 → **网站** → 找到 `your-domain.example.com` → **SSL**：

- **方式选「已有证书」**，粘贴证书内容（服务器上已有）：
  - 证书：`/www/server/panel/vhost/cert/comic_example_com/fullchain.pem`
  - 私钥：`/www/server/panel/vhost/cert/comic_example_com/privkey.pem`
- 打开 **「强制 HTTPS」**
- 保存

> 证书已由 Let's Encrypt 签发，有效期到 <证书到期日>，**面板自动续期**，
> 续期真源是 `vhost/ssl_saved/<SSL_SAVED_HASH>/`，续期后证书路径不变。

## 第四步：验证

```bash
curl -s https://your-domain.example.com/api/ping
# 期望：{"ok":true,"service":"comic-studio",...}
```

面板上再确认：
- Node 项目列表里 `comic_example_com` 状态 = **运行中**
- 网站列表里 `your-domain.example.com` 存在且能打开

---

## 日常运维（面板操作）

| 需求 | 面板位置 |
|---|---|
| 看日志 | Node 项目 → `comic_example_com` → **日志**（`/www/wwwlogs/nodejs/comic_example_com.log`） |
| 重启 | Node 项目 → `comic_example_com` → **重启** |
| 改端口 | 改 `port.conf` + 面板端口字段，**两处必须同步** |
| 看进程 | 面板 Node 项目用 pid 文件管进程，pid 在 `/www/server/nodejs/vhost/pids/comic_example_com.pid`（该 pid 是 `npm run start` 父进程，node 是其子进程） |

> 面板 Node 项目**不是 systemd**，没有 `systemctl` 可用。
> 也不要手工 `nohup` 拉起进程，会和面板的 pid 管理打架。

### 发布新代码

```bash
rsync -avz --delete --exclude='.git/' --exclude='data/' --exclude='node_modules/' \
  ./ root@YOUR_SERVER_IP:/www/wwwroot/old.your-domain.example.com/ -e "ssh -p YOUR_SSH_PORT"
ssh -p YOUR_SSH_PORT root@YOUR_SERVER_IP 'chown -R www:www /www/wwwroot/old.your-domain.example.com'
# 然后在面板点「重启」
```

> ⚠️ `--delete` 配合 `--exclude='data/'` 不会删数据库；但发布后请顺手核对
> `data/comic.db` 还在。

## 注意事项

- **面板不支持环境变量** → 端口只能靠 `port.conf`；这是本项目专门加的适配。
- **改项目名要连带迁移证书**：证书目录名 = 项目名，改名后需把
  `cert/旧名/` 复制到 `cert/新名/`。
- **删站点会连带删 `data/`**：面板删站点可能清理站点根目录，务必先备份数据库。
- **登录注册无限流、无验证码**：公网暴露，建议在面板 WAF 或 nginx 加限流。
- **单机 SQLite 无异地备份**：备份用 `sqlite3 data/comic.db ".backup"` 再取回。
