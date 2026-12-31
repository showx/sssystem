import { App } from 'antd';

/** 执行写操作，失败时弹出原因。返回是否成功。 */
export function useAct() {
  const { message } = App.useApp();
  return async (fn: () => Promise<unknown>, done?: string): Promise<boolean> => {
    try {
      await fn();
      if (done) message.success(done);
      return true;
    } catch (e) {
      message.error((e as Error).message);
      return false;
    }
  };
}
