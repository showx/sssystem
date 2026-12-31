# 用官方 SDK 验证上报

`verify.mjs` 用官方 SDK 向正在运行的系统真实上报同一组数据，再从管理端接口读回来核对：事件条数、七种数据类型、中文和特殊字符、公共属性、访客和账号归并、首次事件，以及六种用户属性操作。

本仓库**不包含**数数官方 SDK 的源码或构建产物。运行验证时，脚本会把它们下载到本目录的 `.sdk-cache/`（可用环境变量 `SDK_ROOT` 改到其他目录）。该目录已加入 `.gitignore`，不要提交。

下载来源：

| 用途 | 官方来源 |
| --- | --- |
| 网页 SDK | npm `thinkingdata-browser@2.7.3` |
| Node.js SDK | npm `thinkingdata-node@1.5.0` |
| 微信 / 抖音小游戏、小程序、Cocos Creator | https://github.com/ThinkingDataAnalytics/mp-sdk （下载后在本地构建） |
| Python SDK | https://github.com/ThinkingDataAnalytics/python-sdk |
| Go SDK | https://github.com/ThinkingDataAnalytics/go-sdk |
| Java SDK | https://github.com/ThinkingDataAnalytics/java-sdk |
| Java 依赖 | Maven Central 上的 fastjson2、httpclient、httpcore、commons-logging、commons-codec |

本机需要：`git`、`npm`、`npx`、`python3`、`go`、`javac`、`curl`、`tar`，以及 Playwright 使用的 Chrome。Python 侧若提示缺少 `requests`，先执行 `pip install requests`。

在仓库根目录运行：

```bash
ADMIN_PASSWORD=管理员密码 CHROME=/usr/bin/google-chrome node scripts/official-sdk/verify.mjs
```

`ONLY=微信` 只跑名称里包含「微信」的用例。`ADMIN_URL`、`SERVER_URL` 可以指向其他部署。会在系统里新建「官方 SDK 上报验证」项目。
