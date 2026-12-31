const { SDK_DIR, SERVER_URL, APP_ID, ACCOUNT, GUEST, MODE } = process.env;
const TD = require(SDK_DIR);
const t = MODE === 'debug' ? TD.initWithDebugMode(APP_ID, SERVER_URL, {}) : MODE === 'async' ? TD.initWithAsyncBatchMode(APP_ID, SERVER_URL, { compress: false }) : TD.initWithBatchMode(APP_ID, SERVER_URL, { batchSize: 5 });
const both = { accountId: ACCOUNT, distinctId: GUEST };
const callback = (e) => e && console.error('SDK 报错', e);
t.setSuperProperties({ channel: '抖音' });
// 调试模式下 SDK 每条单独并发发送，不保证先后；要核对先后有关的结果，就逐条间隔
const steps = [
  () => t.track({ distinctId: GUEST, event: 'sdk_event', properties: { num: 1, text: '中文 & "引号" + 100%', flag: true, when: new Date(1767225600000), list: ['甲', '乙'], obj: { k: 1 }, objs: [{ k: 1 }, { k: 2 }] }, callback }),
  () => t.track({ ...both, event: 'sdk_event', properties: { num: 2 }, callback }),
  () => t.trackFirst({ ...both, event: 'sdk_first', firstCheckId: ACCOUNT, properties: { num: 1 }, callback }),
  () => t.userSet({ ...both, properties: { nick: '小明', tmp: 1 }, callback }),
  () => t.userSetOnce({ ...both, properties: { first_src: 'a' }, callback }),
  () => t.userSetOnce({ ...both, properties: { first_src: 'b' }, callback }),
  () => t.userAdd({ ...both, properties: { score: 5 }, callback }),
  () => t.userAdd({ ...both, properties: { score: 3 }, callback }),
  () => t.userAppend({ ...both, properties: { tags: ['x', 'y'] }, callback }),
  () => t.userUniqAppend({ ...both, properties: { tags: ['y', 'z'] }, callback }),
  () => t.userUnset({ ...both, property: 'tmp', callback }),
];
(async () => {
  for (const s of steps) {
    s();
    if (MODE === 'debug') await new Promise((r) => setTimeout(r, 80));
  }
  t.flush(callback);
  setTimeout(() => (t.close(), setTimeout(() => process.exit(0), 1000)), 2500);
})();
