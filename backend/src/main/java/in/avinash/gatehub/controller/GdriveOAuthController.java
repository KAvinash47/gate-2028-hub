package in.avinash.gatehub.controller;

import in.avinash.gatehub.config.SyncAuthFilter;
import in.avinash.gatehub.service.GdriveOAuthService;
import in.avinash.gatehub.service.GdriveOAuthService.AuthInitiation;
import in.avinash.gatehub.service.GdriveOAuthService.CallbackResult;
import in.avinash.gatehub.service.GdriveOAuthService.MintResult;
import in.avinash.gatehub.service.GdriveOAuthService.TokenStatus;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseCookie;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.net.URI;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Server-side Google Drive OAuth2 Authorization Code endpoints.
 * Refresh tokens stay encrypted at rest in PostgreSQL; browser receives
 * only short-lived in-memory access tokens on demand.
 */
@RestController
@RequestMapping("/api/v1/gdrive")
public class GdriveOAuthController {

    private static final String DISABLED_MESSAGE = "Permanent Google Drive sync is not configured on this server";
    private static final String OAUTH_CALLBACK_PATH = "/api/v1/gdrive/callback";

    private final GdriveOAuthService gdriveOAuthService;

    public GdriveOAuthController(GdriveOAuthService gdriveOAuthService) {
        this.gdriveOAuthService = gdriveOAuthService;
    }

    @GetMapping("/auth-url")
    public ResponseEntity<Map<String, Object>> authUrl(
            @RequestParam(value = "returnTo", required = false) String returnTo,
            HttpServletRequest request
    ) {
        if (!gdriveOAuthService.isEnabled()) {
            return disabledResponse();
        }
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        String candidateReturn = (returnTo != null && !returnTo.isBlank())
                ? returnTo
                : request.getHeader("Origin");
        AuthInitiation init = gdriveOAuthService.buildAuthUrl(ownerId, candidateReturn);
        ResponseCookie bindCookie = buildBindCookie(init.bindCookieValue(), init.ttlSeconds(), isSecureRequest(request));

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", true);
        body.put("url", init.url());
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .header("X-Content-Type-Options", "nosniff")
                .header(HttpHeaders.SET_COOKIE, bindCookie.toString())
                .body(body);
    }

    /**
     * Public browser redirect target from Google OAuth (exempt in SyncAuthFilter).
     * Authenticated via HMAC-SHA256 signed `state` token (10-min expiry), single-use nonce,
     * HttpOnly browser-binding cookie (SHA-256 matched in constant time), and PKCE S256 verifier.
     */
    @GetMapping("/callback")
    public ResponseEntity<Void> callback(
            @RequestParam(value = "code", required = false) String code,
            @RequestParam(value = "state", required = false) String state,
            @RequestParam(value = "error", required = false) String error,
            HttpServletRequest request
    ) {
        String bindCookieValue = extractBindCookie(request);
        CallbackResult result = gdriveOAuthService.handleCallback(code, state, error, bindCookieValue);
        ResponseCookie clearCookie = buildBindCookie("", 0L, isSecureRequest(request));
        String target = result.success()
                ? result.returnOrigin() + "/?gdrive=linked"
                : result.returnOrigin() + "/?gdrive=error&reason=" + result.reason();

        return ResponseEntity.status(HttpStatus.FOUND)
                .cacheControl(CacheControl.noStore())
                .header("X-Content-Type-Options", "nosniff")
                .header(HttpHeaders.SET_COOKIE, clearCookie.toString())
                .location(URI.create(target))
                .build();
    }

    @GetMapping("/status")
    public ResponseEntity<Map<String, Object>> status(HttpServletRequest request) {
        if (!gdriveOAuthService.isEnabled()) {
            return disabledResponse();
        }
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        TokenStatus st = gdriveOAuthService.getStatus(ownerId);

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", true);
        body.put("linked", st.linked());
        body.put("updatedAtMs", st.updatedAtMs());
        return okNoStore(body);
    }

    @GetMapping("/access-token")
    public ResponseEntity<Map<String, Object>> accessToken(HttpServletRequest request) {
        if (!gdriveOAuthService.isEnabled()) {
            return disabledResponse();
        }
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        MintResult result = gdriveOAuthService.mintFreshAccessToken(ownerId);

        return switch (result.status()) {
            case OK -> {
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("ok", true);
                body.put("accessToken", result.accessToken());
                body.put("expiresIn", result.expiresIn());
                body.put("scope", result.scope());
                yield okNoStore(body);
            }
            case NOT_LINKED -> {
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("ok", false);
                body.put("linked", false);
                body.put("needsReconnect", false);
                yield okNoStore(body);
            }
            case NEEDS_RECONNECT -> {
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("ok", false);
                body.put("linked", false);
                body.put("needsReconnect", true);
                body.put("reason", result.reason());
                yield okNoStore(body);
            }
            case ERROR -> {
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("ok", false);
                body.put("error", "Temporary error refreshing Google Drive token");
                yield ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                        .cacheControl(CacheControl.noStore())
                        .header("X-Content-Type-Options", "nosniff")
                        .body(body);
            }
        };
    }

    @PostMapping("/disconnect")
    public ResponseEntity<Map<String, Object>> disconnect(HttpServletRequest request) {
        if (!gdriveOAuthService.isEnabled()) {
            return disabledResponse();
        }
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        gdriveOAuthService.disconnect(ownerId);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", true);
        return okNoStore(body);
    }

    private static ResponseCookie buildBindCookie(String value, long maxAgeSeconds, boolean secureCookie) {
        return ResponseCookie.from(GdriveOAuthService.OAUTH_BIND_COOKIE_NAME, value)
                .httpOnly(true)
                .secure(secureCookie)
                .sameSite("Lax")
                .path(OAUTH_CALLBACK_PATH)
                .maxAge(maxAgeSeconds)
                .build();
    }

    private static String extractBindCookie(HttpServletRequest request) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null || cookies.length == 0) {
            return null;
        }
        String found = null;
        for (Cookie cookie : cookies) {
            if (cookie != null && GdriveOAuthService.OAUTH_BIND_COOKIE_NAME.equals(cookie.getName())) {
                if (found != null) {
                    // Fail closed if duplicate binding cookies are present (cookie-tossing defense).
                    return null;
                }
                found = cookie.getValue();
            }
        }
        return (found != null && !found.isBlank()) ? found.trim() : null;
    }

    private static boolean isSecureRequest(HttpServletRequest req) {
        if (req.isSecure()) {
            return true;
        }
        String proto = req.getHeader("X-Forwarded-Proto");
        if (proto != null && "https".equalsIgnoreCase(proto.split(",")[0].trim())) {
            return true;
        }
        String host = req.getServerName();
        return !("localhost".equalsIgnoreCase(host) || "127.0.0.1".equalsIgnoreCase(host));
    }

    private static ResponseEntity<Map<String, Object>> okNoStore(Map<String, Object> body) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .header("X-Content-Type-Options", "nosniff")
                .body(body);
    }

    private static ResponseEntity<Map<String, Object>> disabledResponse() {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", false);
        body.put("error", DISABLED_MESSAGE);
        return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                .cacheControl(CacheControl.noStore())
                .header("X-Content-Type-Options", "nosniff")
                .body(body);
    }
}
