package in.avinash.gatehub.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import in.avinash.gatehub.config.SyncAuthFilter;
import in.avinash.gatehub.controller.GdriveOAuthController;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.lang.reflect.Field;
import java.lang.reflect.Proxy;
import java.net.Authenticator;
import java.net.CookieHandler;
import java.net.ProxySelector;
import java.net.URI;
import java.net.URLDecoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.ResultSet;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Zero-dependency regression test for BUG-01:
 * OAuth2 Login CSRF browser binding, single-use state nonces, and PKCE S256.
 * Runs directly via main() with zero external test framework dependencies.
 */
public final class GdriveOAuthSecurityTest {

    private static final String TEST_SECRET = "unit-test-only-synthetic-secret-32-bytes!";
    private static final String ALLOWED_ORIGIN = "https://gate-2028-hub.vercel.app";
    private static final String CALLBACK_URL = "https://gate-2028-hub-api.onrender.com/api/v1/gdrive/callback";
    private static final ObjectMapper MAPPER = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        RecordingJdbcTemplate jdbc = new RecordingJdbcTemplate();
        RecordingHttpClient http = new RecordingHttpClient();

        GdriveOAuthService service = new GdriveOAuthService(jdbc, MAPPER, http);
        setField(service, "clientId", "test-client-id.apps.googleusercontent.com");
        setField(service, "clientSecret", "test-client-secret-placeholder");
        setField(service, "tokenEncKey", TEST_SECRET);
        setField(service, "sessionSecret", "");
        setField(service, "callbackUrl", CALLBACK_URL);
        setField(service, "allowedOriginsRaw", ALLOWED_ORIGIN + ",http://localhost:8088");
        service.init();

        assertTrue(service.isEnabled(), "Service should be enabled in synthetic test config");
        GdriveOAuthController controller = new GdriveOAuthController(service);

        // 1. Initiation sets HttpOnly, Secure, Path=/api/v1/gdrive/callback, Max-Age=600, SameSite=Lax cookie
        HttpServletRequest httpsInitReq = mockRequest("https", "gate-2028-hub-api.onrender.com", true, ALLOWED_ORIGIN,
                "google:victim_123", new Cookie[0]);
        ResponseEntity<Map<String, Object>> initRes = controller.authUrl(ALLOWED_ORIGIN, httpsInitReq);
        assertEquals(HttpStatus.OK, initRes.getStatusCode(), "auth-url should return 200");
        String setCookie = initRes.getHeaders().getFirst(HttpHeaders.SET_COOKIE);
        assertTrue(setCookie != null, "auth-url must set binding cookie");
        assertTrue(setCookie.startsWith(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME + "="), "cookie name mismatch");
        assertTrue(setCookie.contains("HttpOnly"), "cookie must be HttpOnly");
        assertTrue(setCookie.contains("Secure"), "cookie must be Secure on HTTPS");
        assertTrue(setCookie.contains("Path=/api/v1/gdrive/callback"), "cookie must be scoped to callback path");
        assertTrue(setCookie.contains("Max-Age=600"), "cookie must have 600s Max-Age");
        assertTrue(setCookie.contains("SameSite=Lax"), "cookie must be SameSite=Lax");

        String cookieVal = extractCookieValue(setCookie);
        String[] cookieParts = cookieVal.split("\\.", -1);
        assertEquals(2, cookieParts.length, "binding cookie must be <bind>.<verifier>");
        String bindSecret = cookieParts[0];
        String codeVerifier = cookieParts[1];

        String authUrl = (String) initRes.getBody().get("url");
        Map<String, String> authParams = parseQuery(URI.create(authUrl).getRawQuery());
        assertEquals("S256", authParams.get("code_challenge_method"), "PKCE method must be S256");
        assertEquals(sha256B64Url(codeVerifier), authParams.get("code_challenge"), "PKCE challenge must match verifier");

        String state = authParams.get("state");
        assertTrue(state != null && !state.contains(codeVerifier), "state must NEVER expose code_verifier");
        assertTrue(!state.contains(bindSecret), "state must NEVER expose raw bindSecret");
        JsonNode stateJson = decodeStatePayload(state);
        assertEquals(sha256B64Url(bindSecret), stateJson.path("bindHash").asText(""), "state bindHash must equal SHA-256(bind)");

        // 1b. HTTP localhost initiation omits Secure attribute so local dev continues to work
        HttpServletRequest localInitReq = mockRequest("http", "localhost", false, "http://localhost:8088",
                "google:local_1", new Cookie[0]);
        ResponseEntity<Map<String, Object>> localRes = controller.authUrl("http://localhost:8088", localInitReq);
        String localSetCookie = localRes.getHeaders().getFirst(HttpHeaders.SET_COOKIE);
        assertTrue(localSetCookie != null && !localSetCookie.contains("Secure"), "HTTP localhost cookie must omit Secure");
        assertTrue(localSetCookie.contains("HttpOnly") && localSetCookie.contains("SameSite=Lax"), "localhost cookie flags");

        // 2. Callback WITHOUT binding cookie (attacker CSRF link on victim browser) -> rejected, no HTTP/DB
        ResponseEntity<Void> noCookieRes = controller.callback("victim_code", state, null,
                mockRequest("https", "gate-2028-hub-api.onrender.com", true, null, null, new Cookie[0]));
        assertRedirectReason(noCookieRes, ALLOWED_ORIGIN + "/?gdrive=error&reason=invalid_state", "missing cookie");
        assertCookieCleared(noCookieRes.getHeaders().getFirst(HttpHeaders.SET_COOKIE));
        assertEquals(0, http.requests.size(), "missing cookie must NOT hit Google token endpoint");
        assertEquals(0, jdbc.updateCount.get(), "missing cookie must NOT write gdrive_tokens");

        // 3. Callback WITH WRONG binding cookie -> rejected, no HTTP/DB, victim nonce NOT burned
        ResponseEntity<Map<String, Object>> attackerInit = controller.authUrl(ALLOWED_ORIGIN,
                mockRequest("https", "gate-2028-hub-api.onrender.com", true, ALLOWED_ORIGIN, "google:attacker_9", new Cookie[0]));
        String attackerCookie = extractCookieValue(attackerInit.getHeaders().getFirst(HttpHeaders.SET_COOKIE));
        ResponseEntity<Void> wrongCookieRes = controller.callback("victim_code", state, null,
                mockRequest("https", "gate-2028-hub-api.onrender.com", true, null, null,
                        new Cookie[]{new Cookie(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME, attackerCookie)}));
        assertRedirectReason(wrongCookieRes, ALLOWED_ORIGIN + "/?gdrive=error&reason=invalid_state", "wrong cookie");
        assertCookieCleared(wrongCookieRes.getHeaders().getFirst(HttpHeaders.SET_COOKIE));
        assertEquals(0, http.requests.size(), "wrong cookie must NOT hit Google token endpoint");
        assertEquals(0, jdbc.updateCount.get(), "wrong cookie must NOT write gdrive_tokens");

        // 4. Duplicate binding cookie (cookie tossing) -> rejected, victim nonce NOT burned
        ResponseEntity<Void> dupCookieRes = controller.callback("victim_code", state, null,
                mockRequest("https", "gate-2028-hub-api.onrender.com", true, null, null, new Cookie[]{
                        new Cookie(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME, cookieVal),
                        new Cookie(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME, attackerCookie)
                }));
        assertRedirectReason(dupCookieRes, ALLOWED_ORIGIN + "/?gdrive=error&reason=invalid_state", "duplicate cookie");
        assertEquals(0, http.requests.size(), "duplicate cookie must NOT hit Google token endpoint");

        // 5. Legitimate callback with matching binding cookie -> succeeds, sends PKCE code_verifier, writes DB once
        ResponseEntity<Void> okRes = controller.callback("good_code_1", state, null,
                mockRequest("https", "gate-2028-hub-api.onrender.com", true, null, null,
                        new Cookie[]{new Cookie(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME, cookieVal)}));
        assertRedirectReason(okRes, ALLOWED_ORIGIN + "/?gdrive=linked", "legitimate callback");
        assertCookieCleared(okRes.getHeaders().getFirst(HttpHeaders.SET_COOKIE));
        assertEquals(1, http.requests.size(), "legitimate callback must call Google token endpoint once");
        assertEquals(1, jdbc.updateCount.get(), "legitimate callback must upsert gdrive_tokens once");
        Map<String, String> tokenForm = parseQuery(http.bodies.get(0));
        assertEquals(codeVerifier, tokenForm.get("code_verifier"), "token exchange must include matching PKCE code_verifier");

        // 6. Replay of SAME state + SAME binding cookie -> rejected!
        ResponseEntity<Void> replayRes = controller.callback("good_code_2", state, null,
                mockRequest("https", "gate-2028-hub-api.onrender.com", true, null, null,
                        new Cookie[]{new Cookie(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME, cookieVal)}));
        assertRedirectReason(replayRes, ALLOWED_ORIGIN + "/?gdrive=error&reason=invalid_state", "replayed state");
        assertEquals(1, http.requests.size(), "replayed state must NOT hit Google token endpoint");
        assertEquals(1, jdbc.updateCount.get(), "replayed state must NOT write gdrive_tokens");

        // 7. Legacy HMAC-signed state without bindHash -> rejected!
        String legacyState = buildLegacyState("google:attacker_9", ALLOWED_ORIGIN);
        ResponseEntity<Void> legacyRes = controller.callback("code_x", legacyState, null,
                mockRequest("https", "gate-2028-hub-api.onrender.com", true, null, null,
                        new Cookie[]{new Cookie(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME, attackerCookie)}));
        assertRedirectReason(legacyRes, ALLOWED_ORIGIN + "/?gdrive=error&reason=invalid_state", "legacy state without bindHash");
        assertEquals(1, http.requests.size(), "legacy state must NOT hit Google token endpoint");

        // 8. Google error callback consumes nonce so it cannot be replayed later with a code
        ResponseEntity<Map<String, Object>> cancelInit = controller.authUrl(ALLOWED_ORIGIN, httpsInitReq);
        String cancelCookie = extractCookieValue(cancelInit.getHeaders().getFirst(HttpHeaders.SET_COOKIE));
        String cancelState = parseQuery(URI.create((String) cancelInit.getBody().get("url")).getRawQuery()).get("state");
        ResponseEntity<Void> cancelRes = controller.callback(null, cancelState, "access_denied",
                mockRequest("https", "gate-2028-hub-api.onrender.com", true, null, null,
                        new Cookie[]{new Cookie(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME, cancelCookie)}));
        assertRedirectReason(cancelRes, ALLOWED_ORIGIN + "/?gdrive=error&reason=access_denied", "cancelled callback");
        ResponseEntity<Void> cancelReplay = controller.callback("code_after_cancel", cancelState, null,
                mockRequest("https", "gate-2028-hub-api.onrender.com", true, null, null,
                        new Cookie[]{new Cookie(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME, cancelCookie)}));
        assertRedirectReason(cancelReplay, ALLOWED_ORIGIN + "/?gdrive=error&reason=invalid_state", "replay after cancel");
        assertEquals(1, http.requests.size(), "replay after cancel must NOT hit Google token endpoint");

        // 9. Concurrent replay race: 8 threads, exact 1 winner
        ResponseEntity<Map<String, Object>> raceInit = controller.authUrl(ALLOWED_ORIGIN, httpsInitReq);
        String raceCookie = extractCookieValue(raceInit.getHeaders().getFirst(HttpHeaders.SET_COOKIE));
        String raceState = parseQuery(URI.create((String) raceInit.getBody().get("url")).getRawQuery()).get("state");
        int threads = 8;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch go = new CountDownLatch(1);
        List<Future<String>> futures = new ArrayList<>();
        for (int i = 0; i < threads; i++) {
            final int idx = i;
            futures.add(pool.submit(() -> {
                ready.countDown();
                go.await();
                ResponseEntity<Void> r = controller.callback("race_code_" + idx, raceState, null,
                        mockRequest("https", "gate-2028-hub-api.onrender.com", true, null, null,
                                new Cookie[]{new Cookie(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME, raceCookie)}));
                return r.getHeaders().getLocation().toString();
            }));
        }
        ready.await();
        go.countDown();
        int linkedCount = 0;
        int rejectedCount = 0;
        for (Future<String> f : futures) {
            String loc = f.get();
            if (loc.equals(ALLOWED_ORIGIN + "/?gdrive=linked")) {
                linkedCount++;
            } else if (loc.equals(ALLOWED_ORIGIN + "/?gdrive=error&reason=invalid_state")) {
                rejectedCount++;
            } else {
                throw new AssertionError("Unexpected race redirect: " + loc);
            }
        }
        pool.shutdown();
        assertEquals(1, linkedCount, "exactly 1 concurrent callback must succeed");
        assertEquals(threads - 1, rejectedCount, "all remaining concurrent callbacks must fail with invalid_state");
        assertEquals(2, http.requests.size(), "only 1 additional Google token exchange during race");
        assertEquals(2, jdbc.updateCount.get(), "only 1 additional DB upsert during race");

        testInvalidGrantCompareAndDelete();

        System.out.println("PASS: GdriveOAuthSecurityTest (all 10 BUG-01 + BUG-04 checks passed)");
    }

    private static void testInvalidGrantCompareAndDelete() throws Exception {
        record TokenRow(String ownerId, String encRefresh, String encIv, String scope, long updatedAtMs) {}
        AtomicReference<TokenRow> dbRow = new AtomicReference<>();
        CountDownLatch oldRefreshInFlight = new CountDownLatch(1);
        CountDownLatch newLinkCommitted = new CountDownLatch(1);

        JdbcTemplate casJdbc = new JdbcTemplate() {
            @Override
            public <T> List<T> query(String sql, RowMapper<T> rm, Object... args) {
                TokenRow r = dbRow.get();
                if (r == null || !r.ownerId.equals(args[0])) return List.of();
                ResultSet rs = (ResultSet) Proxy.newProxyInstance(
                        ResultSet.class.getClassLoader(),
                        new Class<?>[]{ResultSet.class},
                        (p, m, a) -> switch (m.getName()) {
                            case "getString" -> switch ((String) a[0]) {
                                case "enc_refresh" -> r.encRefresh;
                                case "enc_iv" -> r.encIv;
                                case "token_scope" -> r.scope;
                                default -> "";
                            };
                            case "getLong" -> r.updatedAtMs;
                            default -> null;
                        }
                );
                try {
                    return List.of(rm.mapRow(rs, 0));
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            }

            @Override
            public int update(String sql, Object... args) {
                String s = sql.trim().toUpperCase(Locale.ROOT);
                if (s.startsWith("INSERT INTO GDRIVE_TOKENS")) {
                    dbRow.set(new TokenRow((String) args[0], (String) args[1], (String) args[2], (String) args[3], (Long) args[5]));
                    return 1;
                }
                if (s.startsWith("DELETE FROM GDRIVE_TOKENS")) {
                    assertTrue(sql.contains("enc_refresh") && sql.contains("enc_iv"),
                            "invalid_grant delete must be conditioned on enc_refresh and enc_iv");
                    TokenRow cur = dbRow.get();
                    if (cur != null && cur.ownerId.equals(args[0])
                            && cur.encRefresh.equals(args[1]) && cur.encIv.equals(args[2])) {
                        dbRow.set(null);
                        return 1;
                    }
                    return 0;
                }
                return 0;
            }
        };

        HttpClient raceHttp = new HttpClient() {
            @Override
            @SuppressWarnings("unchecked")
            public <T> HttpResponse<T> send(HttpRequest req, HttpResponse.BodyHandler<T> h) {
                String body = RecordingHttpClient.readBody(req);
                int status;
                String json;
                if (body.contains("grant_type=refresh_token")) {
                    oldRefreshInFlight.countDown();
                    try {
                        newLinkCommitted.await(5, TimeUnit.SECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    status = 400;
                    json = "{\"error\":\"invalid_grant\"}";
                } else {
                    status = 200;
                    json = "{\"access_token\":\"at_new\",\"refresh_token\":\"rt_new\",\"scope\":\"https://www.googleapis.com/auth/drive.file\",\"expires_in\":3599}";
                }
                final int fStatus = status;
                final String fJson = json;
                return (HttpResponse<T>) Proxy.newProxyInstance(
                        HttpResponse.class.getClassLoader(),
                        new Class<?>[]{HttpResponse.class},
                        (p, m, a) -> switch (m.getName()) {
                            case "statusCode" -> fStatus;
                            case "body" -> fJson;
                            case "request" -> req;
                            case "uri" -> req.uri();
                            case "headers" -> java.net.http.HttpHeaders.of(Collections.emptyMap(), (k, v) -> true);
                            case "version" -> Version.HTTP_1_1;
                            case "previousResponse", "sslSession" -> Optional.empty();
                            default -> null;
                        }
                );
            }
            @Override public Optional<CookieHandler> cookieHandler() { return Optional.empty(); }
            @Override public Optional<Duration> connectTimeout() { return Optional.empty(); }
            @Override public Redirect followRedirects() { return Redirect.NEVER; }
            @Override public Optional<ProxySelector> proxy() { return Optional.empty(); }
            @Override public javax.net.ssl.SSLContext sslContext() { return null; }
            @Override public javax.net.ssl.SSLParameters sslParameters() { return null; }
            @Override public Optional<Authenticator> authenticator() { return Optional.empty(); }
            @Override public Version version() { return Version.HTTP_1_1; }
            @Override public Optional<java.util.concurrent.Executor> executor() { return Optional.empty(); }
            @Override public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest r, HttpResponse.BodyHandler<T> h) { throw new UnsupportedOperationException(); }
            @Override public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest r, HttpResponse.BodyHandler<T> h, HttpResponse.PushPromiseHandler<T> p) { throw new UnsupportedOperationException(); }
        };

        GdriveOAuthService svc = new GdriveOAuthService(casJdbc, MAPPER, raceHttp);
        setField(svc, "clientId", "test-client-id.apps.googleusercontent.com");
        setField(svc, "clientSecret", "test-client-secret-placeholder");
        setField(svc, "tokenEncKey", TEST_SECRET);
        setField(svc, "sessionSecret", "");
        setField(svc, "callbackUrl", CALLBACK_URL);
        setField(svc, "allowedOriginsRaw", ALLOWED_ORIGIN);
        svc.init();

        // Seed initial token via legitimate OAuth link
        var init1 = svc.buildAuthUrl("google:u1", ALLOWED_ORIGIN);
        String st1 = parseQuery(URI.create(init1.url()).getRawQuery()).get("state");
        assertTrue(svc.handleCallback("code_old", st1, null, init1.bindCookieValue()).success(), "seed link must succeed");
        String oldCipher = dbRow.get().encRefresh;

        // Thread 1 starts refresh on old token
        ExecutorService pool = Executors.newSingleThreadExecutor();
        Future<GdriveOAuthService.MintResult> f1 = pool.submit(() -> svc.mintFreshAccessToken("google:u1"));
        assertTrue(oldRefreshInFlight.await(5, TimeUnit.SECONDS), "old refresh must enter flight");

        // Thread 2 re-links brand-new token while stale refresh is in flight
        var init2 = svc.buildAuthUrl("google:u1", ALLOWED_ORIGIN);
        String st2 = parseQuery(URI.create(init2.url()).getRawQuery()).get("state");
        assertTrue(svc.handleCallback("code_new", st2, null, init2.bindCookieValue()).success(), "re-link must succeed");
        String newCipher = dbRow.get().encRefresh;
        assertTrue(!newCipher.equals(oldCipher), "new encrypted row must differ from old row");
        newLinkCommitted.countDown();

        // Stale invalid_grant must NOT delete the new token or return NEEDS_RECONNECT
        GdriveOAuthService.MintResult staleRes = f1.get(5, TimeUnit.SECONDS);
        pool.shutdown();
        assertEquals(GdriveOAuthService.MintStatus.ERROR, staleRes.status(), "stale invalid_grant must return retryable ERROR");
        assertEquals("token_replaced", staleRes.reason(), "stale invalid_grant reason must be token_replaced");
        assertTrue(dbRow.get() != null && newCipher.equals(dbRow.get().encRefresh), "brand-new token must survive stale invalid_grant");

        // Genuine invalid_grant (when row matches) MUST still delete the row and return NEEDS_RECONNECT
        GdriveOAuthService.MintResult genuineRes = svc.mintFreshAccessToken("google:u1");
        assertEquals(GdriveOAuthService.MintStatus.NEEDS_RECONNECT, genuineRes.status(), "genuine invalid_grant must return NEEDS_RECONNECT");
        assertEquals("invalid_grant", genuineRes.reason(), "genuine invalid_grant reason must be invalid_grant");
        assertTrue(dbRow.get() == null, "genuine invalid_grant must delete the matching row");
    }

    private static String buildLegacyState(String ownerId, String returnOrigin) throws Exception {
        byte[] stateKey = hmacSha256(TEST_SECRET.getBytes(StandardCharsets.UTF_8),
                "gate2028-gdrive-oauth-state-v1".getBytes(StandardCharsets.UTF_8));
        Base64.Encoder enc = Base64.getUrlEncoder().withoutPadding();
        ObjectNode node = MAPPER.createObjectNode();
        node.put("ownerId", ownerId);
        node.put("returnTo", returnOrigin);
        node.put("nonce", enc.encodeToString("0123456789abcdef".getBytes(StandardCharsets.UTF_8)));
        node.put("exp", Instant.now().getEpochSecond() + 600L);
        String payloadB64 = enc.encodeToString(MAPPER.writeValueAsBytes(node));
        byte[] sig = hmacSha256(stateKey, payloadB64.getBytes(StandardCharsets.US_ASCII));
        return payloadB64 + "." + enc.encodeToString(sig);
    }

    private static JsonNode decodeStatePayload(String state) throws Exception {
        String payloadB64 = state.split("\\.", -1)[0];
        return MAPPER.readTree(Base64.getUrlDecoder().decode(payloadB64));
    }

    private static byte[] hmacSha256(byte[] key, byte[] data) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return mac.doFinal(data);
    }

    private static String sha256B64Url(String ascii) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(ascii.getBytes(StandardCharsets.US_ASCII));
        return Base64.getUrlEncoder().withoutPadding().encodeToString(digest);
    }

    private static String extractCookieValue(String setCookieHeader) {
        Matcher m = Pattern.compile("^" + Pattern.quote(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME) + "=([^;]*)")
                .matcher(setCookieHeader);
        assertTrue(m.find(), "Could not parse Set-Cookie header: " + setCookieHeader);
        return m.group(1);
    }

    private static void assertCookieCleared(String setCookieHeader) {
        assertTrue(setCookieHeader != null, "callback must clear binding cookie");
        assertTrue(setCookieHeader.contains("Max-Age=0"), "cleared cookie must have Max-Age=0: " + setCookieHeader);
        assertTrue(setCookieHeader.contains("Path=/api/v1/gdrive/callback"), "cleared cookie must match path");
        assertTrue(setCookieHeader.contains("HttpOnly"), "cleared cookie must keep HttpOnly");
    }

    private static void assertRedirectReason(ResponseEntity<Void> res, String expectedLocation, String label) {
        assertEquals(HttpStatus.FOUND, res.getStatusCode(), label + " status must be 302");
        assertEquals(expectedLocation, String.valueOf(res.getHeaders().getLocation()), label + " location mismatch");
    }

    private static Map<String, String> parseQuery(String raw) {
        Map<String, String> out = new LinkedHashMap<>();
        if (raw == null || raw.isEmpty()) return out;
        for (String pair : raw.split("&")) {
            int eq = pair.indexOf('=');
            if (eq < 0) continue;
            String k = URLDecoder.decode(pair.substring(0, eq), StandardCharsets.UTF_8);
            String v = URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8);
            out.put(k, v);
        }
        return out;
    }

    private static HttpServletRequest mockRequest(
            String proto, String serverName, boolean isSecure, String origin, String ownerId, Cookie[] cookies) {
        return (HttpServletRequest) Proxy.newProxyInstance(
                HttpServletRequest.class.getClassLoader(),
                new Class<?>[]{HttpServletRequest.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "isSecure" -> isSecure;
                    case "getServerName" -> serverName;
                    case "getCookies" -> cookies;
                    case "getHeader" -> {
                        String name = (String) args[0];
                        if ("X-Forwarded-Proto".equalsIgnoreCase(name)) yield proto;
                        if ("Origin".equalsIgnoreCase(name)) yield origin;
                        yield null;
                    }
                    case "getAttribute" -> SyncAuthFilter.OWNER_ATTR.equals(args[0]) ? ownerId : null;
                    default -> null;
                }
        );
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

    private static final class RecordingJdbcTemplate extends JdbcTemplate {
        final AtomicInteger updateCount = new AtomicInteger();

        @Override
        public int update(String sql, Object... args) {
            updateCount.incrementAndGet();
            return 1;
        }
    }

    private static final class RecordingHttpClient extends HttpClient {
        final List<HttpRequest> requests = new CopyOnWriteArrayList<>();
        final List<String> bodies = new CopyOnWriteArrayList<>();

        @Override
        @SuppressWarnings("unchecked")
        public <T> HttpResponse<T> send(HttpRequest request, HttpResponse.BodyHandler<T> handler) {
            requests.add(request);
            bodies.add(readBody(request));
            String json = "{\"access_token\":\"dummy_at\",\"refresh_token\":\"dummy_rt\",\"scope\":\"https://www.googleapis.com/auth/drive.file\",\"expires_in\":3599}";
            return (HttpResponse<T>) Proxy.newProxyInstance(
                    HttpResponse.class.getClassLoader(),
                    new Class<?>[]{HttpResponse.class},
                    (p, m, a) -> switch (m.getName()) {
                        case "statusCode" -> 200;
                        case "body" -> json;
                        case "request" -> request;
                        case "uri" -> request.uri();
                        case "headers" -> java.net.http.HttpHeaders.of(Collections.emptyMap(), (k, v) -> true);
                        case "version" -> Version.HTTP_1_1;
                        case "previousResponse", "sslSession" -> Optional.empty();
                        default -> null;
                    }
            );
        }

        private static String readBody(HttpRequest req) {
            var pubOpt = req.bodyPublisher();
            if (pubOpt.isEmpty()) return "";
            StringBuilder sb = new StringBuilder();
            CountDownLatch done = new CountDownLatch(1);
            pubOpt.get().subscribe(new java.util.concurrent.Flow.Subscriber<>() {
                @Override
                public void onSubscribe(java.util.concurrent.Flow.Subscription s) {
                    s.request(Long.MAX_VALUE);
                }

                @Override
                public void onNext(ByteBuffer item) {
                    byte[] arr = new byte[item.remaining()];
                    item.get(arr);
                    sb.append(new String(arr, StandardCharsets.UTF_8));
                }

                @Override
                public void onError(Throwable t) {
                    done.countDown();
                }

                @Override
                public void onComplete() {
                    done.countDown();
                }
            });
            try {
                done.await();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            return sb.toString();
        }

        @Override public Optional<CookieHandler> cookieHandler() { return Optional.empty(); }
        @Override public Optional<Duration> connectTimeout() { return Optional.empty(); }
        @Override public Redirect followRedirects() { return Redirect.NEVER; }
        @Override public Optional<ProxySelector> proxy() { return Optional.empty(); }
        @Override public javax.net.ssl.SSLContext sslContext() { return null; }
        @Override public javax.net.ssl.SSLParameters sslParameters() { return null; }
        @Override public Optional<Authenticator> authenticator() { return Optional.empty(); }
        @Override public Version version() { return Version.HTTP_1_1; }
        @Override public Optional<java.util.concurrent.Executor> executor() { return Optional.empty(); }
        @Override public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest r, HttpResponse.BodyHandler<T> h) { throw new UnsupportedOperationException(); }
        @Override public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest r, HttpResponse.BodyHandler<T> h, HttpResponse.PushPromiseHandler<T> p) { throw new UnsupportedOperationException(); }
    }
}
