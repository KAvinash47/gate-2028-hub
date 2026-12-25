package in.avinash.gatehub.config;

import com.fasterxml.jackson.databind.ObjectMapper;
import in.avinash.gatehub.service.GoogleAuthService;
import jakarta.servlet.FilterChain;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import java.io.PrintWriter;
import java.io.StringWriter;
import java.lang.reflect.Field;
import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Zero-dependency regression test for BUG-02:
 * Ensures SyncAuthFilter ignores spoofed raw X-Forwarded-For headers and never wipes
 * active rate-limit or auth-failure lockouts during map eviction.
 */
public final class SyncAuthFilterSecurityTest {

    public static void main(String[] args) throws Exception {
        FilterChain noop = (req, res) -> {};

        // Test 1 & 2: Baseline lockout + spoofed X-Forwarded-For bypass rejected
        SyncAuthFilter f1 = newFilter();
        for (int i = 1; i <= 20; i++) {
            MockRes r = new MockRes();
            f1.doFilter(mockReq("203.0.113.10", null, "wrong-key"), r.proxy(), noop);
            assertEquals(401, r.status, "attempt " + i + " should be 401");
        }
        MockRes locked = new MockRes();
        f1.doFilter(mockReq("203.0.113.10", null, "wrong-key"), locked.proxy(), noop);
        assertEquals(429, locked.status, "attempt 21 from same IP must be locked out (429)");

        int spoofed429 = 0;
        for (int i = 1; i <= 50; i++) {
            MockRes r = new MockRes();
            f1.doFilter(mockReq("203.0.113.10", "198.51.100." + i, "wrong-key"), r.proxy(), noop);
            if (r.status == 429) spoofed429++;
        }
        assertEquals(50, spoofed429, "all 50 spoofed X-Forwarded-For attempts from locked remoteAddr must return 429");

        // Test 3: Eviction flood of 1030 distinct real remoteAddrs must NOT wipe active lockout
        for (int i = 0; i < 1030; i++) {
            String ip = "10.0." + (i / 250) + "." + (i % 250);
            MockRes r = new MockRes();
            f1.doFilter(mockReq(ip, null, "wrong-key"), r.proxy(), noop);
        }
        MockRes afterFlood = new MockRes();
        f1.doFilter(mockReq("203.0.113.10", null, "wrong-key"), afterFlood.proxy(), noop);
        assertEquals(429, afterFlood.status, "active auth lockout must survive 1030-IP eviction flood");
        assertTrue(getMapSize(f1, "authFailCounters") <= 1024, "authFailCounters must stay bounded <= 1024");
        assertTrue(getMapSize(f1, "apiCounters") <= 1024, "apiCounters must stay bounded <= 1024");

        // Test 4: API rate-limit ignores spoofed XFF and survives 1030-IP flood
        SyncAuthFilter f2 = newFilter();
        for (int i = 1; i <= 120; i++) {
            MockRes r = new MockRes();
            f2.doFilter(mockReq("203.0.113.20", "192.0.2." + i, null), r.proxy(), noop);
            assertEquals(401, r.status, "unauthenticated request " + i + " should be 401");
        }
        MockRes rateLimited = new MockRes();
        f2.doFilter(mockReq("203.0.113.20", "192.0.2.250", null), rateLimited.proxy(), noop);
        assertEquals(429, rateLimited.status, "request 121 with rotating XFF must hit 429");

        for (int i = 0; i < 1030; i++) {
            String ip = "10.1." + (i / 250) + "." + (i % 250);
            MockRes r = new MockRes();
            f2.doFilter(mockReq(ip, null, null), r.proxy(), noop);
        }
        MockRes rlAfterFlood = new MockRes();
        f2.doFilter(mockReq("203.0.113.20", null, null), rlAfterFlood.proxy(), noop);
        assertEquals(429, rlAfterFlood.status, "active API rate limit must survive 1030-IP eviction flood");

        // Test 5: When all 1024 authFailCounters slots are locked out, 1025th IP must NOT evict any locked IP
        SyncAuthFilter f3 = newFilter();
        for (int i = 0; i < 1024; i++) {
            String ip = "10.2." + (i / 250) + "." + (i % 250);
            for (int k = 0; k < 20; k++) {
                MockRes r = new MockRes();
                f3.doFilter(mockReq(ip, null, "wrong-key"), r.proxy(), noop);
            }
        }
        MockRes extraIp = new MockRes();
        f3.doFilter(mockReq("198.51.100.254", null, "wrong-key"), extraIp.proxy(), noop);
        assertEquals(1024, getMapSize(f3, "authFailCounters"), "full locked map must remain at 1024");
        MockRes firstLocked = new MockRes();
        f3.doFilter(mockReq("10.2.0.0", null, "wrong-key"), firstLocked.proxy(), noop);
        assertEquals(429, firstLocked.status, "earliest locked IP must NOT be evicted when map is saturated");

        // Test 6: Valid legacy key still works when X-Forwarded-For is spoofed or missing
        SyncAuthFilter f4 = newFilter();
        MockRes okRes = new MockRes();
        f4.doFilter(mockReq("203.0.113.30", "198.51.100.9", "synthetic-test-key-not-real"), okRes.proxy(), noop);
        assertEquals(200, okRes.status, "valid key request must still succeed");

        System.out.println("PASS: SyncAuthFilterSecurityTest (all 6 BUG-02 checks passed)");
    }

    private static SyncAuthFilter newFilter() throws Exception {
        GoogleAuthService auth = new GoogleAuthService(new ObjectMapper());
        SyncAuthFilter filter = new SyncAuthFilter(auth);
        setField(filter, "expectedKey", "synthetic-test-key-not-real");
        setField(filter, "defaultOwner", "avinash");
        setField(filter, "sessionCookieName", "gate_session");
        return filter;
    }

    private static int getMapSize(SyncAuthFilter filter, String fieldName) throws Exception {
        Field f = SyncAuthFilter.class.getDeclaredField(fieldName);
        f.setAccessible(true);
        return ((ConcurrentHashMap<?, ?>) f.get(filter)).size();
    }

    private static void setField(Object target, String name, Object value) throws Exception {
        Field f = target.getClass().getDeclaredField(name);
        f.setAccessible(true);
        f.set(target, value);
    }

    private static void assertTrue(boolean cond, String msg) {
        if (!cond) throw new AssertionError(msg);
    }

    private static void assertEquals(Object expected, Object actual, String msg) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError(msg + " (expected=" + expected + ", actual=" + actual + ")");
        }
    }

    private static HttpServletRequest mockReq(String remoteAddr, String xff, String syncKey) {
        return (HttpServletRequest) Proxy.newProxyInstance(
                HttpServletRequest.class.getClassLoader(),
                new Class<?>[]{HttpServletRequest.class},
                (p, m, a) -> switch (m.getName()) {
                    case "getRequestURI" -> "/api/v1/state/planner";
                    case "getMethod" -> "GET";
                    case "getRemoteAddr" -> remoteAddr;
                    case "getContentLengthLong" -> 0L;
                    case "getHeader" -> {
                        String h = (String) a[0];
                        if ("X-Forwarded-For".equalsIgnoreCase(h)) yield xff;
                        if ("X-Sync-Key".equalsIgnoreCase(h)) yield syncKey;
                        yield null;
                    }
                    case "getAttribute" -> null;
                    case "getCookies" -> null;
                    default -> null;
                }
        );
    }

    private static final class MockRes {
        int status = 200;
        final Map<String, String> headers = new HashMap<>();
        final StringWriter sw = new StringWriter();

        HttpServletResponse proxy() {
            return (HttpServletResponse) Proxy.newProxyInstance(
                    HttpServletResponse.class.getClassLoader(),
                    new Class<?>[]{HttpServletResponse.class},
                    (p, m, a) -> switch (m.getName()) {
                        case "setStatus" -> { status = (Integer) a[0]; yield null; }
                        case "getStatus" -> status;
                        case "setHeader" -> { headers.put((String) a[0], (String) a[1]); yield null; }
                        case "getWriter" -> new PrintWriter(sw);
                        default -> null;
                    }
            );
        }
    }
}
