package in.avinash.gatehub.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/**
 * Simple constant-time X-Sync-Key guard for /api/v1/**.
 * Swap point for Google Sign-In later: replace header check with verified Google ID token
 * JWT validation and bind request attribute "ownerId" to the verified Google `sub` claim.
 */
@Component
public class SyncAuthFilter extends OncePerRequestFilter {

    public static final String OWNER_ATTR = "ownerId";

    @Value("${app.sync.access-key:}")
    private String expectedKey;

    @Value("${app.sync.default-owner:avinash}")
    private String defaultOwner;

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        String path = req.getRequestURI();

        if ("OPTIONS".equalsIgnoreCase(req.getMethod()) || !path.startsWith("/api/v1/")) {
            chain.doFilter(req, res);
            return;
        }

        if (expectedKey == null || expectedKey.isBlank()) {
            res.setStatus(HttpServletResponse.SC_SERVICE_UNAVAILABLE);
            res.setContentType("application/json");
            res.getWriter().write("{\"error\":\"SYNC_ACCESS_KEY is not configured on server\"}");
            return;
        }

        String provided = req.getHeader("X-Sync-Key");
        if (provided == null || !MessageDigest.isEqual(
                expectedKey.getBytes(StandardCharsets.UTF_8),
                provided.getBytes(StandardCharsets.UTF_8))) {
            res.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
            res.setContentType("application/json");
            res.getWriter().write("{\"error\":\"Invalid or missing X-Sync-Key\"}");
            return;
        }

        req.setAttribute(OWNER_ATTR, defaultOwner);
        chain.doFilter(req, res);
    }
}
