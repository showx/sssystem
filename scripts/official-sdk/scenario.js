// 每个端都跑同一套动作：访客两次事件（一次带全部数据类型）→ 登录 → 再上报 → 用户属性的各种写法。
// 浏览器和小游戏环境共用，写成普通脚本。
(function (root) {
  root.runScenario = async function (T, o) {
    const wait = () => new Promise((r) => setTimeout(r, o.gap || 0));
    const track = (event, properties) => (o.mini ? T.track({ eventName: event, properties }) : T.track(event, properties));
    const user = (fn, properties) => (o.mini ? T[fn]({ properties }) : T[fn](properties));
    if (o.mini) T.setDistinctId(o.guest);
    else T.identify(o.guest);
    T.setSuperProperties({ channel: '抖音' });
    await wait();
    track('sdk_event', { num: 1, text: '中文 & "引号" + 100%', flag: true, when: new Date(1767225600000), list: ['甲', '乙'], obj: { k: 1 }, objs: [{ k: 1 }, { k: 2 }] });
    await wait();
    T.login(o.account);
    track('sdk_event', { num: 2 });
    await wait();
    if (o.mini) T.trackFirst({ eventName: 'sdk_first', firstCheckId: o.account, properties: { num: 1 } });
    else T.trackFirst({ eventName: 'sdk_first', firstCheckId: o.account, properties: { num: 1 } });
    await wait();
    user('userSet', { nick: '小明', tmp: 1 });
    await wait();
    user('userSetOnce', { first_src: 'a' });
    await wait();
    user('userSetOnce', { first_src: 'b' });
    await wait();
    user('userAdd', { score: 5 });
    await wait();
    user('userAdd', { score: 3 });
    await wait();
    user('userAppend', { tags: ['x', 'y'] });
    await wait();
    user('userUniqAppend', { tags: ['y', 'z'] });
    await wait();
    if (o.mini) T.userUnset({ property: 'tmp' });
    else T.userUnset('tmp');
    await wait();
    if (T.flush && !o.noFlush) T.flush();
  };
})(globalThis);
