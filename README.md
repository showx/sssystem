# 游戏数据分析

可以部署在自己服务器上的游戏打点分析系统：从 SDK 上报、入库，到事件、漏斗、留存分析和看板。

本项目与数数科技没有关联，只是兼容其公开 SDK 的上报格式。

- 上报接口兼容 ThinkingData 公开的 SDK 格式。已经接好这套 SDK 的游戏，改上报地址和 APPID 就能接入
- 自带轻量 JS/TS SDK，支持网页、微信和抖音小游戏、Cocos Creator
- 事件分析、漏斗、留存，都支持时间范围、筛选和分组，可以存成报表放进看板
- 从任意数字点进用户列表，再看单个用户的行为序列
- 事件和属性自动登记，可以改中文显示名；校验失败的数据能看到原因
- 管理员、分析师、只读三种角色

## 启动

需要 Docker 和 Docker Compose v2。建议 4 核 8 GB 以上，磁盘按每百万条事件约 100 MB 预留。

```bash
git clone <仓库地址> game-analytics
cd game-analytics
docker compose up -d --build
```

第一次启动要下载 ClickHouse 镜像并构建程序。国内网络可以先换 npm 源：

```bash
echo 'NPM_REGISTRY=https://registry.npmmirror.com' >> .env
```

启动后：

1. 查看初始化码：`docker compose logs web`
2. 打开 `http://服务器地址:8080`，用初始化码创建管理员。系统没有默认账号和默认密码
3. 新建项目，在「项目设置」里拿到 APPID 和上报地址，按页面上的说明接入

端口：管理端 `8080`，上报接口 `8991`。ClickHouse 不对外开放。所有配置项见 [`.env.example`](.env.example)。

### 用演示数据看效果

创建管理员后运行：

```bash
docker compose exec web node dist/cli/main.js demo
```

它会新建「方块数独（演示数据）」项目，模拟约 1 万名玩家 21 天的行为。数据经 SDK 和上报接口进入系统，约 1 分钟完成，并建好「新用户关卡流失」「新用户留存」等报表和看板。

演示项目里的日期是固定的，不会随时间增加。过几天想看新的数据，加上 `--new` 再建一个。

## 文档

- [接入上报](docs/integration.md)：官方 SDK、轻量 SDK、服务端
- [统计口径](docs/metrics.md)：漏斗、留存、新用户、用户归并
- [部署和运维](docs/deploy.md)：HTTPS、备份、升级、限制、故障处理
- [验证记录](docs/verification.md)：验证了哪些端、故障恢复、性能数据，以及没有验证的部分

## 组成

| 服务 | 作用 |
| --- | --- |
| `collector` | 上报接口。数据先写入本地队列并落盘，再应答客户端；后台线程校验、去重、归并用户后写入 ClickHouse |
| `web` | 管理端页面和接口 |
| `clickhouse` | 事件明细和用户属性 |

账号、项目、报表、看板存在 SQLite 文件里，不需要另外部署数据库。

```
apps/server      上报接口、入库、查询引擎、管理端接口、命令行工具
apps/web         管理端页面（React、ECharts）
packages/sdk     轻量 JS/TS SDK
packages/shared  前后端共用的类型
scripts          压测、故障恢复、官方 SDK 验证
tests            自动化测试
```

## 开发

需要 Node.js 24。

```bash
npm ci
npm run dev:clickhouse        # ClickHouse 开放在 127.0.0.1:18123
export CLICKHOUSE_URL=http://127.0.0.1:18123 CLICKHOUSE_USER=gda CLICKHOUSE_PASSWORD=gda-internal
npm run dev:collector         # 以下三个各开一个终端
npm run dev:api
npm run dev:web               # http://127.0.0.1:5173
```

测试会在 ClickHouse 里建临时库，跑完删除：

```bash
npm run typecheck
TEST_CLICKHOUSE_USER=gda TEST_CLICKHOUSE_PASSWORD=gda-internal npm test
```

## 第一版没有的功能

路径分析、分布分析、LTV、用户分群、SQL 查询。事件按明细保存，每个属性单独一列，之后可以在现有数据上直接增加这些分析。
