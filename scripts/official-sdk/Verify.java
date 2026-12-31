import cn.thinkingdata.analytics.*;
import cn.thinkingdata.analytics.inter.ITDConsumer;
import java.util.*;

public class Verify {
    static Map<String, Object> m(Object... kv) {
        Map<String, Object> r = new HashMap<>();
        for (int i = 0; i < kv.length; i += 2) r.put((String) kv[i], kv[i + 1]);
        return r;
    }

    public static void main(String[] a) throws Exception {
        String url = System.getenv("SERVER_URL"), app = System.getenv("APP_ID"), acc = System.getenv("ACCOUNT"), guest = System.getenv("GUEST");
        ITDConsumer c = "debug".equals(System.getenv("MODE")) ? new TDDebugConsumer(url, app) : new TDBatchConsumer(url, app);
        TDAnalytics t = new TDAnalytics(c, true);
        t.setSuperProperties(m("channel", "抖音"));
        t.track(null, guest, "sdk_event", m("num", 1, "text", "中文 & \"引号\" + 100%", "flag", true, "when", new Date(1767225600000L), "list", Arrays.asList("甲", "乙"), "obj", m("k", 1), "objs", Arrays.asList(m("k", 1), m("k", 2))));
        t.track(acc, guest, "sdk_event", m("num", 2));
        t.trackFirst(acc, guest, "sdk_first", acc, m("num", 1));
        t.userSet(acc, guest, m("nick", "小明", "tmp", 1));
        t.userSetOnce(acc, guest, m("first_src", "a"));
        t.userSetOnce(acc, guest, m("first_src", "b"));
        t.userAdd(acc, guest, m("score", 5));
        t.userAdd(acc, guest, m("score", 3));
        t.userAppend(acc, guest, m("tags", Arrays.asList("x", "y")));
        t.userUniqAppend(acc, guest, m("tags", Arrays.asList("y", "z")));
        t.userUnset(acc, guest, "tmp");
        t.flush();
        t.close();
    }
}
