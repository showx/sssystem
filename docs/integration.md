# 接入上报

先在「项目设置」里拿到两样东西：**APPID** 和 **上报地址**（默认 `http://服务器地址:8991`）。

微信、抖音小游戏只能请求 HTTPS 域名，正式接入前要给上报接口配好 HTTPS（见[部署文档](deploy.md)），并在小游戏后台把域名加入 request 合法域名。

## 已经接了 ThinkingData SDK 的游戏

埋点代码不用改，只改初始化里的两个值：

```js
TDAnalytics.init({
  appId: '本系统的 APPID',
  serverUrl: 'https://collect.example.com',
});
```

各端 SDK 会自己拼上路径。如果原来的地址带路径（例如老版本网页 SDK 的 `/sync_js`），保留路径，只换域名。

| 端 | 请求路径 | 说明 |
| --- | --- | --- |
| 网页 | `/sync_js`、`/data_debug` | 支持图片、ajax、sendBeacon 和批量 |
| 小游戏、小程序、Cocos Creator | `/sync_xcx`、`/data_debug` | |
| Android、iOS、Unity | `/sync`、`/data_debug` | |
| 服务端 SDK | `/sync_server`、`/data_debug` | 支持 gzip 和不压缩 |
| 直接调用接口 | `/sync_data`、`/sync_json` | |

哪些端用官方 SDK 实际验证过，见[验证记录](verification.md)。

**不支持的部分**：

- 加密上报（`enableEncrypt` / `secretKey`）。开启后数据会进「异常数据」并说明原因，请在 SDK 里关掉
- SDK 的远程配置、A/B 实验、推送等依赖对方服务端的功能
- LogBus 等文件传输工具。请改用 SDK 的批量上报方式

## 轻量 SDK

管理端的「项目设置」里可以直接下载，也可以在 `packages/sdk` 里构建。压缩后约 12 KB，gzip 后约 5 KB。

| 文件 | 用在哪 |
| --- | --- |
| `gda-sdk.min.js` | 网页，用 `<script>` 引入，全局变量 `GDA` |
| `gda-sdk.mjs` | Cocos Creator 3.x、TypeScript、打包工具 |
| `gda-sdk.cjs` | 用 `require` 的小游戏工程 |

```ts
import { createAnalytics } from './gda-sdk.mjs';

const analytics = createAnalytics({
  appId: '…',
  serverUrl: 'https://collect.example.com',
  autoTrack: true,            // 自动上报 app_start、app_show、app_hide
});

analytics.setSuperProperties({ channel: '抖音' });       // 之后每条事件都带上
analytics.track('enter_level', { level: 1 });
analytics.login('player_1');                              // 登录前的行为会归到这个账号
analytics.timeEvent('level_complete');                    // 下一次同名事件带上 #duration（秒）
analytics.track('level_complete', { level: 1 });
```

| 方法 | 作用 |
| --- | --- |
| `track(事件, 属性?, 时间?)` | 上报事件 |
| `trackFirst(事件, 属性?, 判断 ID?, 时间?)` | 同一个判断 ID 只入库一次，默认按设备 |
| `timeEvent(事件)` | 给下一次同名事件计时 |
| `login(账号 ID)` / `logout()` | 设置、清除账号 ID |
| `identify(访客 ID)` | 自定义访客 ID，默认用设备 ID |
| `userSet` / `userSetOnce` | 设置用户属性；后者只在没有值时写入 |
| `userAdd` | 数值累加 |
| `userAppend` / `userUniqAppend` | 往列表追加；后者去重 |
| `userUnset(...属性名)` / `userDelete()` | 清空属性、删除用户属性 |
| `setSuperProperties` / `setDynamicSuperProperties` | 公共属性 |
| `flush()` | 立即上报 |

发送规则：满 50 条或每 3 秒发一次。数据先存在本地，应答成功才删除；失败后逐步延长间隔重试，最长 1 分钟，重试时 `#uuid` 不变，不会重复计数。本地最多存 2000 条，超出丢最旧的。

## 服务端直接调用

```bash
curl -X POST 'https://collect.example.com/sync_server' \
  -H 'appid: 你的 APPID' -H 'compress: none' \
  -d '[{
    "#type": "track",
    "#event_name": "pay_success",
    "#time": "2026-01-01 12:00:00.000",
    "#account_id": "player_1",
    "#uuid": "b6a0…每条唯一，重试时保持不变",
    "properties": { "amount": 6, "product": "道具礼包" }
  }]'
```

成功返回 `{"code":0}`。`code` 为 `-1` 表示请求格式不对，`-2` 表示 APPID 不存在，`-3` 表示被限流或服务暂不可用，稍后用同样的内容重试。

返回 0 表示整个请求已经收下并落盘。单条数据的校验在后台进行，结果看管理端的「实时入库」和「异常数据」。

## 数据规则

- 事件名、属性名：字母开头，只含字母、数字、下划线，最长 50 个字符
- `#account_id`、`#distinct_id` 至少有一个，最长 128 个字符
- `#time` 格式 `yyyy-MM-dd HH:mm:ss.SSS`。带 `#zone_offset` 时按它换算，否则按项目时区理解。早于 3 年前或晚于当前 3 天以上的事件不收
- 属性类型以第一次上报为准，之后类型不一致的值会丢弃，事件的其余部分照常入库，原因记在「异常数据」
- 属性里的日期按字面保存，不换算时区。客户端 SDK 写的是设备本地时间
- 文本最长 2 KB，超出截断；列表最多 500 个元素
- 每条数据都应该带 `#uuid`。3 天内 `#uuid` 相同的数据只入库一次
