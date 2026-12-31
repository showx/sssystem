// 在模拟的 wx / tt 环境里运行官方小游戏 SDK 的构建产物。接口行为按小游戏文档模拟，网络请求是真的。
const fs = require('node:fs');
const vm = require('node:vm');
require('./scenario.js');
const { SDK_FILE, PLATFORM, SERVER_URL, APP_ID, ACCOUNT, GUEST, OPTIONS } = process.env;

const store = new Map();
const info = { brand: 'HUAWEI', model: 'Mate 60', system: 'HarmonyOS 4.0', platform: 'android', screenWidth: 390, screenHeight: 844, language: 'zh_CN', appName: 'Douyin', SDKVersion: '3.5.0', version: '8.0.50' };
const api = {
  getStorageSync: (k) => store.get(k) ?? '',
  setStorageSync: (k, v) => void store.set(k, v),
  getStorage: ({ key, success, fail }) => (store.has(key) ? success({ data: store.get(key) }) : fail?.({})),
  setStorage: ({ key, data, success }) => (store.set(key, data), success?.({})),
  removeStorage: ({ key, success }) => (store.delete(key), success?.({})),
  getSystemInfo: ({ success, complete }) => (success?.(info), complete?.()),
  getSystemInfoSync: () => info,
  getDeviceInfo: () => info,
  getAccountInfoSync: () => ({ miniProgram: { appId: 'wx0000', version: '1.2.3' } }),
  getEnvInfoSync: () => ({ microapp: { mpVersion: '1.2.3' } }),
  getNetworkType: ({ success, complete }) => (success?.({ networkType: 'wifi' }), complete?.()),
  onNetworkStatusChange() {},
  getLaunchOptionsSync: () => ({ scene: 1001, query: {} }),
  onShow() {},
  onHide() {},
  showToast() {},
  request({ url, method = 'GET', data, header, success, fail, complete }) {
    let body;
    if (data !== undefined && method === 'GET') url += (url.includes('?') ? '&' : '?') + new URLSearchParams(data);
    else if (data !== undefined) body = typeof data === 'string' ? data : JSON.stringify(data);
    fetch(url, { method, headers: header, body })
      .then(async (r) => {
        const text = await r.text();
        let parsed = text;
        try {
          parsed = JSON.parse(text);
        } catch {}
        success?.({ statusCode: r.status, data: parsed, header: Object.fromEntries(r.headers) });
      })
      .catch((e) => fail?.({ errMsg: 'request:fail ' + e.message }))
      .finally(() => complete?.());
    return { abort() {} };
  },
};
const module_ = { exports: {} };
const sandbox = { [PLATFORM]: api, module: module_, exports: module_.exports, console, setTimeout, clearTimeout, setInterval, clearInterval, GameGlobal: {}, Date };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(SDK_FILE, 'utf8'), sandbox);
const T = module_.exports.default ?? module_.exports;
T.init({ appId: APP_ID, serverUrl: SERVER_URL, ...JSON.parse(OPTIONS || '{}') });
runScenario(T, { mini: true, account: ACCOUNT, guest: GUEST, gap: 60 }).then(() => setTimeout(() => process.exit(0), 4000));
