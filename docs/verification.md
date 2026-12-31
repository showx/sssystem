# 验证记录

验证环境：4 核 Intel Xeon、16 GB 内存、Ubuntu 24.04、Docker 29.1、ClickHouse 26.8。

## 官方 SDK 真实上报

用官方 SDK 发送、从管理端接口读回核对，22 个用例全部通过。脚本在 [`scripts/official-sdk`](../scripts/official-sdk)。官方 SDK 的源码和构建产物不随本仓库分发；运行验证时由脚本从 GitHub、npm 和 Maven Central 下载，说明见该目录的 README。

| 端 | SDK 版本 | 验证方式 |
| --- | --- | --- |
| 网页 | thinkingdata-browser 2.7.3 | 真实 Chrome。图片、ajax、批量、离开页面补发、beacon、debug |
| Cocos Creator | mp-sdk 3.8.2 | 真实 Chrome，浏览器平台，`cc` 对象是模拟的 |
| 微信小游戏、小程序 | mp-sdk 3.8.2 | 官方源码构建的产物，在模拟的 `wx` 环境里运行，网络请求真实。逐条、批量、debug |
| 抖音小游戏 | mp-sdk 3.8.2 | 同上，模拟的 `tt` 环境 |
| Node.js | 1.5.0 | 批量 gzip、异步批量、debug |
| Python | 3.0.0 | 批量 gzip、异步批量、debug |
| Go | 2.3.1 | 批量 gzip、debug |
| Java | 3.0.7 | 批量 gzip、debug |

**没有用官方 SDK 验证的**：

- 微信、抖音的真机和开发者工具
- Android、iOS、Unity、Cocos Creator 原生平台。Android 和 Unity 的请求格式按开源代码实现，自动化测试里用相同格式的请求验证过，但没有在设备上运行过 SDK
- 其他服务端语言（PHP、C#、Ruby 等）和其他小游戏平台（快手、支付宝等）

## 轻量 SDK

- 真实 Chrome：正常上报、断网缓存、刷新后补发、多标签页、关闭页面前发送，条数全部一致（`scripts/sdk-browser.mjs`）
- 微信、抖音、Cocos Creator：在模拟环境里通过自动化测试，**没有在真机和开发者工具里运行过**

## 统计口径

`npm test` 里包含：

- 手算小样本：关卡漏斗、分组与总体并列、留存阶段值、跨时区的新用户判断
- 随机数据：3 组随机生成的数据，把漏斗、留存、事件分析、首次上报日期的结果，与一套单独编写的逐条计算逐项比对
- 去重：同批、跨批、重启后；用户归并的各种顺序；写入一半时崩溃再重放
- 权限：遍历全部接口，确认没有登录都被拒绝；三种角色的读写范围

## 故障恢复

`scripts/recovery.mjs` 在持续上报时依次执行：停止 ClickHouse 15 秒、停机期间强杀上报服务、写入过程中强杀上报服务 4 次、强杀 ClickHouse。

结果：确认接收 247,520 条，入库 247,520 条，丢失 0，重复 0。没有模拟整机断电。

## 性能

`scripts/bench.mjs`，压测程序和全部服务在同一台机器上，结果偏保守。每条事件约 430 字节、13 个属性。

**接收**

| 每个请求 | 并发 | 应答速率 | 应答时间 P50 / P99 |
| --- | --- | --- | --- |
| 1 条 | 64 | 6,500 条/秒 | 7 / 41 毫秒 |
| 10 条 | 64 | 53,000 条/秒 | 9 / 35 毫秒 |
| 50 条 | 32 | 158,000 条/秒 | 9 / 26 毫秒 |

写入 ClickHouse 的持续速率约 **3.5 万条/秒**。超过这个速率的部分先积压在本地队列，之后补上。

**查询**（5 次取中位数，含接口开销）

| 分析 | 100 万条事件 | 500 万条事件 |
| --- | --- | --- |
| 事件分析：30 天按天，次数和人数，按渠道分组 | 82 毫秒 | 284 毫秒 |
| 漏斗：30 天，8 步，按关卡分组 | 101 毫秒 | 291 毫秒 |
| 新用户漏斗：最近 3 天，8 步，按关卡分组 | 52 毫秒 | 98 毫秒 |
| 新用户留存：30 天，7 日，按关卡分组 | 74 毫秒 | 193 毫秒 |

500 万条事件占磁盘 240 MB。测试数据比较规整，真实数据的压缩率通常低一些。

复现时用单独的部署，避免影响正式数据：

```bash
export COMPOSE_PROJECT_NAME=gda-bench WEB_PORT=8180 COLLECTOR_PORT=8191 RATE_LIMIT_IP_RPS=1000000 RATE_LIMIT_APP_EPS=10000000
docker compose up -d            # 打开 http://127.0.0.1:8180 创建管理员
ADMIN_URL=http://127.0.0.1:8180 SERVER_URL=http://127.0.0.1:8191 ADMIN_PASSWORD=… node scripts/bench.mjs
docker compose down -v
```
