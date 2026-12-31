# 部署和运维

启动步骤见 [README](../README.md)。配置写在项目根目录的 `.env`，可用项和说明见 [`.env.example`](../.env.example)，改完后运行 `docker compose up -d` 生效。

## 域名和 HTTPS

正式使用建议放在反向代理后面，管理端和上报接口各用一个域名。小游戏必须用 HTTPS 域名上报。以 Nginx 为例：

```nginx
server {
  listen 443 ssl;
  server_name data.example.com;          # 管理端
  ssl_certificate …; ssl_certificate_key …;
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
  }
}
server {
  listen 443 ssl;
  server_name collect.example.com;       # 上报接口
  ssl_certificate …; ssl_certificate_key …;
  client_max_body_size 10m;
  large_client_header_buffers 4 64k;     # 网页 SDK 默认把数据放在 URL 里
  location / {
    proxy_pass http://127.0.0.1:8991;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
  }
}
```

`.env` 里同时设置：

```bash
TRUST_PROXY=1                                       # 从 X-Forwarded-For 取客户端 IP
SECURE_COOKIE=1                                     # 登录 Cookie 只走 HTTPS
PUBLIC_COLLECTOR_URL=https://collect.example.com    # 显示在「项目设置」里
```

开了 `TRUST_PROXY` 之后，要用防火墙挡住外部对 8080 和 8991 的直接访问，否则客户端 IP 可以伪造。

`CLICKHOUSE_PASSWORD` 建议在第一次启动**之前**设置。启动后再改，需要同时在 ClickHouse 里修改用户密码。

## 账号

- 忘记密码：`docker compose exec web node dist/cli/main.js reset-password 用户名`
- 再次查看初始化码（创建管理员之前）：`docker compose exec web node dist/cli/main.js setup-code`

| | 管理员 | 分析师 | 只读 |
| --- | --- | --- | --- |
| 查看看板、分析、用户、入库情况 | ✓ | ✓ | ✓ |
| 编辑报表、看板、字典 | ✓ | ✓ | |
| 管理项目和成员 | ✓ | | |

角色对所有项目生效，目前不能按项目分别授权。

## 数据可靠性

上报接口收到数据后，先写入本地队列并刷到磁盘，再应答成功。因此：

- **ClickHouse 停机或重启**：上报照常接收，恢复后自动补入库。最多缓存 `WAL_MAX_GB`（默认 20 GB），超过后返回 503，由 SDK 保留数据重试
- **上报服务崩溃或被强杀**：重启后从上次位置继续，不丢也不重复
- **服务器磁盘损坏**：本系统是单机部署，没有副本，需要靠备份恢复

「实时入库」页的「等待入库」可以看到积压量和 ClickHouse 是否正常。

正常数据的入库明细抽样保留 3 天，异常数据保留 30 天；事件本身永久保留。

## 限制

| 项目 | 默认 | 配置 |
| --- | --- | --- |
| 单个请求体 | 10 MB，解压后 50 MB | `MAX_BODY_MB` |
| 每个 IP | 200 请求/秒 | `RATE_LIMIT_IP_RPS` |
| 每个 APPID | 5 万条/秒 | `RATE_LIMIT_APP_EPS` |

超出时返回 429，SDK 会稍后重试。游戏服务器集中上报时，如果一台机器的请求数较高，请增大批量或调高 IP 限制。

## 备份和恢复

需要备份两个数据卷：`gda_app-data`（账号、项目、报表、未入库的数据、去重和用户归并记录）和 `gda_clickhouse-data`（事件明细）。两者要在同一时间点备份，所以先停服务：

```bash
docker compose stop
docker run --rm -v gda_app-data:/a -v gda_clickhouse-data:/c -v "$PWD":/out debian:bookworm-slim \
  tar czf /out/gda-backup.tar.gz -C / a c
docker compose start
```

恢复到一台新机器：

```bash
docker compose create
docker run --rm -v gda_app-data:/a -v gda_clickhouse-data:/c -v "$PWD":/out debian:bookworm-slim \
  sh -c 'find /a /c -mindepth 1 -delete && tar xzpf /out/gda-backup.tar.gz -C /'
docker compose up -d
```

停服务期间的上报会失败，由 SDK 保留在玩家设备上稍后重发。

## 升级

```bash
git pull
docker compose up -d --build
```

升级前先备份。表结构变更会在启动时自动执行。

## 常见问题

**容器都启动了，但日志一直提示连接 ClickHouse 超时**：检查宿主机防火墙是否拦截了容器之间的流量。`iptables-legacy -S FORWARD` 如果显示 `-P FORWARD DROP`，而 Docker 用的是 nftables，说明有残留的旧规则，运行：

```bash
iptables-legacy -I FORWARD -i br-+ -o br-+ -j ACCEPT
```

**SDK 显示上报成功，但看不到数据**：先看「异常数据」里的原因；再检查 `#time`，设备时间不准时，事件会落在别的日期。
