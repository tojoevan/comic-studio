# 部署说明（生产环境）

线上地址：**https://old.your-domain.example.com**

## 部署架构

```
用户 → Cloudflare DNS(only) → Nginx :443 (宝塔) → Node 22 :8789 → SQLite
                                                    │
                                              systemd: comic-studio
                                              目录: /www/wwwroot/old.your-domain.example.com
                                              数据: ./data/comic.db
```

- **Node 版本**：必须 **22+**（`node:sqlite` 需要）。服务器自带
  `/opt/mcsmanager/node-v22.23.4-linux-x64/bin/node`，系统默认 `/usr/bin/node` 是 v18，**不能直接用**。
- **端口**：8789（监听 `127.0.0.1`，只由 Nginx 反代对外）。
- **数据**：SQLite 文件在 `data/comic.db`，属主 `www:www`，权限 `750`。**不要进 git**。

## 日常运维

```bash
# 状态 / 重启 / 日志
systemctl status comic-studio
systemctl restart comic-studio
journalctl -u comic-studio -f
tail -f /var/log/comic-studio.err.log

# 健康检查
curl -s https://old.your-domain.example.com/api/ping

# 改代码后重新发布（本地 → 服务器）
rsync -avz --delete --exclude='.git/' --exclude='data/' --exclude='node_modules/' \
  ./ root@YOUR_SERVER_IP:/www/wwwroot/old.your-domain.example.com/ -e "ssh -p YOUR_SSH_PORT"
ssh -p YOUR_SSH_PORT root@YOUR_SERVER_IP 'chown -R www:www /www/wwwroot/old.your-domain.example.com && systemctl restart comic-studio'
```

> ⚠️ `--delete` 会删服务器上的 `data/` 吗？**不会**——已 `--exclude='data/'`。但仍建议发布后核对
> `data/comic.db` 还在。

## 证书

- 由 `acme.sh` 签发（Let's Encrypt ECC），webroot 验证。
- 证书路径：`/www/server/panel/vhost/cert/old.your-domain.example.com/{fullchain.pem,privkey.pem}`
- **自动续期**：root crontab 里 `acme.sh --cron`（每天 4 次检查）。
  已用 `--install-cert` 写入 `Le_RealKeyPath` / `Le_RealFullChainPath` / `Le_ReloadCmd`，
  续期后会自动覆盖证书并 `nginx -s reload`。
- 续期失败不会静默——检查 `crontab -l` 里的 acme.sh 日志。

## 宝塔面板

站点已登记在 `sites.json`（id=99，`project_type: node`，端口 8789），
vhost 配置在 `/www/server/panel/vhost/nginx/old.your-domain.example.com.conf`。

**手工改 nginx 配置时注意**：面板重写该文件会覆盖手工内容，SSL 段可能被重排。
证书路径若被面板改写，需保持指向 `/www/server/panel/vhost/cert/old.your-domain.example.com/`。

## 已知的运维边界

- **没有速率限制**：登录/注册接口无防爆破。公网暴露前建议在 Nginx 加
  `limit_req`（`http` 块 `limit_req_zone $binary_remote_addr zone=comic:10m rate=5r/m;`）。
- **没有验证码**：同上。
- **密码无找回**：只能删库重注册（`DELETE FROM users WHERE username='xxx'`）。
- **删素材不清理引用**：删掉已用于画布的素材后，画布仍保留该 `assetId`，渲染会缺图。
- **单机 SQLite**：无异地备份。备份建议 `sqlite3 data/comic.db ".backup"` 后再 rsync。
