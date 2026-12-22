package in.avinash.gatehub.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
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
import java.util.concurrent.ConcurrentHashMap;

/**
 * Constant-time X-Sync-Key guard for /api/v1/** with security headers,
 * early payload-size protection, and memory-bounded per-IP rate limiting.
 * Swap point for Google Sign-In later: replace header check with verified Google ID token
 * JWT validation and bind request attribute "ownerId" to the verified Google `sub` claim.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class SyncAuthFilter extends OncePerRequestFilter {

    public static final String OWNER_ATTR = "ownerId";
    public static final long MAX_PAYLOAD_BYTES = 262_144L; // 256 KB

    private static final int MAX_KEY_LENGTH = 256;
    private static final int MAX_TRACKED_IPS = 1024;
    private static final long API_WINDOW_MS = 60_000L;      // 1 min
    private static final int API_MAX_REQUESTS = 120;
    private static final long AUTH_FAIL_WINDOW_MS = 900_000L; // 15 min
    private static final int AUTH_MAX_FAILURES = 20;

    private final ConcurrentHashMap<String, WindowCounter> apiCounters = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, WindowCounter> authFailCounters = new ConcurrentHashMap<>();

    @Value("${app.sync.access-key:}")
    private String expectedKey;

    @Value("${app.sync.default-owner:avinash}")
    private String defaultOwner;

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        applySecurityHeaders(res);

        String path = req.getRequestURI();
        if ("OPTIONS".equalsIgnoreCase(req.getMethod()) || !path.startsWith("/api/v1/")) {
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

        if ("PUT".equalsIgnoreCase(req.getMethod()) && req.getContentLengthLong() > MAX_PAYLOAD_BYTES) {
            writeJsonError(res, HttpServletResponse.SC_REQUEST_ENTITY_TOO_LARGE, "Payload exceeds 256 KB limit");
            return;
        }

        if (expectedKey == null || expectedKey.isBlank()) {
            writeJsonError(res, HttpServletResponse.SC_SERVICE_UNAVAILABLE, "Sync service unavailable");
            return;
        }

        String provided = req.getHeader("X-Sync-Key");
        if (provided == null || provided.length() > MAX_KEY_LENGTH || !constantTimeEquals(expectedKey, provided)) {
            recordEvent(authFailCounters, clientIp, now, AUTH_FAIL_WINDOW_MS);
            writeJsonError(res, HttpServletResponse.SC_UNAUTHORIZED, "Invalid or missing sync key");
            return;
        }

        authFailCounters.remove(clientIp);
        req.setAttribute(OWNER_ATTR, defaultOwner);
        chain.doFilter(req, res);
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
        String forwarded = req.getHeader("X-Forwarded-For");
        if (forwarded != null && !forwarded.isBlank()) {
            int comma = forwarded.indexOf(',');
            String first = (comma >= 0 ? forwarded.substring(0, comma) : forwarded).trim();
            if (!first.isEmpty() && first.length() <= 64) {
                return first;
            }
        }
        String remote = req.getRemoteAddr();
        return (remote != null && !remote.isBlank()) ? remote : "unknown";
    }

    private boolean allowRequest(ConcurrentHashMap<String, WindowCounter> map, String ip, long now, long windowMs, int max) {
        evictIfNeeded(map, now, windowMs);
        int count = recordEvent(map, ip, now, windowMs);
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

    private int recordEvent(ConcurrentHashMap<String, WindowCounter> map, String ip, long now, long windowMs) {
        evictIfNeeded(map, now, windowMs);
        WindowCounter counter = map.compute(ip, (k, existing) -> {
            if (existing == null) return new WindowCounter(now, 1);
            synchronized (existing) {
                if (now - existing.windowStartMs >= windowMs) {
                    existing.windowStartMs = now;
                    existing.count = 1;
                } else {
                    existing.count++;
                }
                return existing;
            }
        });
        synchronized (counter) {
            return counter.count;
        }
    }

    private void evictIfNeeded(ConcurrentHashMap<String, WindowCounter> map, long now, long windowMs) {
        if (map.size() < MAX_TRACKED_IPS) return;
        map.entrySet().removeIf(entry -> {
            WindowCounter c = entry.getValue();
            synchronized (c) {
                return now - c.windowStartMs >= windowMs;
            }
        });
        if (map.size() >= MAX_TRACKED_IPS) {
            map.clear();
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
