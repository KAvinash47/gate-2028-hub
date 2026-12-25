package in.avinash.gatehub.config;

import in.avinash.gatehub.service.GoogleAuthService;
import in.avinash.gatehub.service.GoogleAuthService.SessionUser;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Auth + security filter for /api/v1/** with:
 * 1. Verified Google Sign-In HttpOnly session cookie (`gate_session`) or `Authorization: Bearer <jwt>`
 * 2. Graceful legacy `X-Sync-Key` constant-time fallback while SYNC_ACCESS_KEY is configured
 * 3. Bounded per-IP rate limiting, auth-failure lockout, 256 KB payload guard, and security headers.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class SyncAuthFilter extends OncePerRequestFilter {

    public static final String OWNER_ATTR = "ownerId";
    public static final String USER_ATTR = "sessionUser";
    public static final String AUTH_METHOD_ATTR = "authMethod";
    public static final long MAX_PAYLOAD_BYTES = 262_144L; // 256 KB

    private static final int MAX_KEY_LENGTH = 256;
    private static final int MAX_TRACKED_IPS = 1024;
    private static final long API_WINDOW_MS = 60_000L;        // 1 min
    private static final int API_MAX_REQUESTS = 120;
    private static final long AUTH_FAIL_WINDOW_MS = 900_000L; // 15 min
    private static final int AUTH_MAX_FAILURES = 20;

    private final ConcurrentHashMap<String, WindowCounter> apiCounters = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, WindowCounter> authFailCounters = new ConcurrentHashMap<>();
    private final Object evictionLock = new Object();
    private final GoogleAuthService googleAuthService;

    @Value("${app.sync.access-key:}")
    private String expectedKey;

    @Value("${app.sync.default-owner:avinash}")
    private String defaultOwner;

    @Value("${app.auth.session-cookie-name:gate_session}")
    private String sessionCookieName;

    public SyncAuthFilter(GoogleAuthService googleAuthService) {
        this.googleAuthService = googleAuthService;
    }

    public boolean isLegacyKeyEnabled() {
        return expectedKey != null && !expectedKey.isBlank();
    }

    public boolean isValidLegacyKey(String provided) {
        if (!isLegacyKeyEnabled() || provided == null || provided.length() > MAX_KEY_LENGTH) {
            return false;
        }
        return constantTimeEquals(expectedKey, provided);
    }

    public String getDefaultOwner() {
        return defaultOwner;
    }

    public void recordAuthFailure(HttpServletRequest req) {
        recordEvent(authFailCounters, extractClientIp(req), System.currentTimeMillis(), AUTH_FAIL_WINDOW_MS, AUTH_MAX_FAILURES);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        applySecurityHeaders(res);

        String path = req.getRequestURI();
        String method = req.getMethod();
        if ("OPTIONS".equalsIgnoreCase(method) || !path.startsWith("/api/v1/")) {
            chain.doFilter(req, res);
            return;
        }

        String clientIp = extractClientIp(req);
        long now = System.currentTimeMillis();

        if (!allowRequest(apiCounters, clientIp, now, API_WINDOW_MS, API_MAX_REQUESTS)) {
            res.setHeader("Retry-After", "60");
            writeJsonError(res, 429, "Too many requests");
            return;
        }

        if (isBlocked(authFailCounters, clientIp, now, AUTH_FAIL_WINDOW_MS, AUTH_MAX_FAILURES)) {
            res.setHeader("Retry-After", "900");
            writeJsonError(res, 429, "Too many failed authentication attempts");
            return;
        }

        if (("PUT".equalsIgnoreCase(method) || "POST".equalsIgnoreCase(method))
                && req.getContentLengthLong() > MAX_PAYLOAD_BYTES) {
            writeJsonError(res, HttpServletResponse.SC_REQUEST_ENTITY_TOO_LARGE, "Payload exceeds 256 KB limit");
            return;
        }

        // Auth endpoints & Google OAuth callback exempt from session/key requirement
        // (callback is a direct browser redirect from Google, verified by HMAC state token)
        if ("/api/v1/auth/google".equals(path)
                || "/api/v1/auth/logout".equals(path)
                || "/api/v1/gdrive/callback".equals(path)) {
            chain.doFilter(req, res);
            return;
        }

        // 1. Check Google HttpOnly session cookie or Authorization: Bearer <sessionJwt>
        String sessionToken = extractSessionToken(req);
        if (sessionToken != null) {
            Optional<SessionUser> userOpt = googleAuthService.verifySessionToken(sessionToken);
            if (userOpt.isPresent()) {
                SessionUser user = userOpt.get();
                authFailCounters.remove(clientIp);
                req.setAttribute(OWNER_ATTR, user.ownerId());
                req.setAttribute(USER_ATTR, user);
                req.setAttribute(AUTH_METHOD_ATTR, "google");
                chain.doFilter(req, res);
                return;
            }
        }

        // 2. Fallback: Legacy constant-time X-Sync-Key header
        String providedKey = req.getHeader("X-Sync-Key");
        if (providedKey != null && !providedKey.isBlank()) {
            if (isValidLegacyKey(providedKey)) {
                authFailCounters.remove(clientIp);
                req.setAttribute(OWNER_ATTR, defaultOwner);
                req.setAttribute(AUTH_METHOD_ATTR, "legacy");
                chain.doFilter(req, res);
                return;
            }
            recordEvent(authFailCounters, clientIp, now, AUTH_FAIL_WINDOW_MS, AUTH_MAX_FAILURES);
            writeJsonError(res, HttpServletResponse.SC_UNAUTHORIZED, "Invalid or missing sync credentials");
            return;
        }

        if (!isLegacyKeyEnabled() && !googleAuthService.isGoogleSignInEnabled()) {
            writeJsonError(res, HttpServletResponse.SC_SERVICE_UNAVAILABLE, "Sync service unavailable");
            return;
        }

        // Only count as auth failure if caller attempted a credential header/cookie
        if (sessionToken != null || req.getHeader("Authorization") != null) {
            recordEvent(authFailCounters, clientIp, now, AUTH_FAIL_WINDOW_MS, AUTH_MAX_FAILURES);
        }
        writeJsonError(res, HttpServletResponse.SC_UNAUTHORIZED, "Authentication required");
    }

    private String extractSessionToken(HttpServletRequest req) {
        Cookie[] cookies = req.getCookies();
        if (cookies != null) {
            for (Cookie c : cookies) {
                if (sessionCookieName.equals(c.getName()) && c.getValue() != null && !c.getValue().isBlank()) {
                    return c.getValue().trim();
                }
            }
        }
        String authHeader = req.getHeader("Authorization");
        if (authHeader != null && authHeader.length() > 7
                && authHeader.regionMatches(true, 0, "Bearer ", 0, 7)) {
            String token = authHeader.substring(7).trim();
            if (!token.isEmpty()) {
                return token;
            }
        }
        return null;
    }

    private void applySecurityHeaders(HttpServletResponse res) {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
        res.setHeader("Cache-Control", "no-store");
    }

    private void writeJsonError(HttpServletResponse res, int status, String message) throws IOException {
        res.setStatus(status);
        res.setCharacterEncoding(StandardCharsets.UTF_8.name());
        res.setContentType("application/json;charset=UTF-8");
        res.getWriter().write("{\"error\":\"" + message + "\"}");
    }

    private boolean constantTimeEquals(String expected, String provided) {
        try {
            MessageDigest sha = MessageDigest.getInstance("SHA-256");
            byte[] a = sha.digest(expected.getBytes(StandardCharsets.UTF_8));
            byte[] b = sha.digest(provided.getBytes(StandardCharsets.UTF_8));
            return MessageDigest.isEqual(a, b);
        } catch (NoSuchAlgorithmException e) {
            return MessageDigest.isEqual(
                    expected.getBytes(StandardCharsets.UTF_8),
                    provided.getBytes(StandardCharsets.UTF_8));
        }
    }

    private String extractClientIp(HttpServletRequest req) {
        // Rely on req.getRemoteAddr(), which Spring Boot's server.forward-headers-strategy=framework
        // resolves safely from trusted proxies. Never trust raw client-supplied X-Forwarded-For.
        String remote = req.getRemoteAddr();
        if (remote == null || remote.isBlank()) {
            return "unknown";
        }
        String trimmed = remote.trim();
        return trimmed.length() <= 128 ? trimmed : trimmed.substring(0, 128);
    }

    private boolean allowRequest(ConcurrentHashMap<String, WindowCounter> map, String ip, long now, long windowMs, int max) {
        int count = recordEvent(map, ip, now, windowMs, max);
        return count <= max;
    }

    private boolean isBlocked(ConcurrentHashMap<String, WindowCounter> map, String ip, long now, long windowMs, int max) {
        WindowCounter c = map.get(ip);
        if (c == null) return false;
        synchronized (c) {
            if (now - c.windowStartMs >= windowMs) {
                map.remove(ip, c);
                return false;
            }
            return c.count >= max;
        }
    }

    private int recordEvent(ConcurrentHashMap<String, WindowCounter> map, String ip, long now, long windowMs, int max) {
        WindowCounter existing = map.get(ip);
        if (existing != null) {
            synchronized (existing) {
                if (now - existing.windowStartMs >= windowMs) {
                    existing.windowStartMs = now;
                    existing.count = 1;
                } else {
                    existing.count++;
                }
                return existing.count;
            }
        }
        if (map.size() >= MAX_TRACKED_IPS && !evictIfNeeded(map, now, windowMs, max)) {
            // All tracked slots are actively blocked/rate-limited; preserve them without unbounded growth.
            return max + 1;
        }
        WindowCounter counter = map.compute(ip, (k, cur) -> {
            if (cur == null) return new WindowCounter(now, 1);
            synchronized (cur) {
                if (now - cur.windowStartMs >= windowMs) {
                    cur.windowStartMs = now;
                    cur.count = 1;
                } else {
                    cur.count++;
                }
                return cur;
            }
        });
        synchronized (counter) {
            return counter.count;
        }
    }

    private boolean evictIfNeeded(ConcurrentHashMap<String, WindowCounter> map, long now, long windowMs, int max) {
        synchronized (evictionLock) {
            if (map.size() < MAX_TRACKED_IPS) return true;
            // 1. Remove all expired windows first.
            map.entrySet().removeIf(entry -> {
                WindowCounter c = entry.getValue();
                synchronized (c) {
                    return now - c.windowStartMs >= windowMs;
                }
            });
            if (map.size() < MAX_TRACKED_IPS) return true;
            // 2. Never wipe active lockouts/rate-limit blocks; evict only the lowest-count,
            // oldest non-blocked entry so active blocks remain enforced.
            String victimKey = null;
            WindowCounter victimCounter = null;
            int minCount = Integer.MAX_VALUE;
            long oldestStart = Long.MAX_VALUE;
            for (var entry : map.entrySet()) {
                WindowCounter c = entry.getValue();
                int count;
                long start;
                synchronized (c) {
                    count = c.count;
                    start = c.windowStartMs;
                }
                if (count >= max) {
                    continue;
                }
                if (count < minCount || (count == minCount && start < oldestStart)) {
                    minCount = count;
                    oldestStart = start;
                    victimKey = entry.getKey();
                    victimCounter = c;
                }
            }
            if (victimKey != null) {
                map.remove(victimKey, victimCounter);
            }
            return map.size() < MAX_TRACKED_IPS;
        }
    }

    private static final class WindowCounter {
        long windowStartMs;
        int count;

        WindowCounter(long windowStartMs, int count) {
            this.windowStartMs = windowStartMs;
            this.count = count;
        }
    }
}
