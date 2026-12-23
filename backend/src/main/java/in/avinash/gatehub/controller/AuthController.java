package in.avinash.gatehub.controller;

import in.avinash.gatehub.config.SyncAuthFilter;
import in.avinash.gatehub.model.UserAppState;
import in.avinash.gatehub.model.UserAppStateId;
import in.avinash.gatehub.repository.UserAppStateRepository;
import in.avinash.gatehub.service.GoogleAuthService;
import in.avinash.gatehub.service.GoogleAuthService.SessionUser;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseCookie;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

@RestController
@RequestMapping("/api/v1/auth")
public class AuthController {

    private static final List<String> APP_KEYS = List.of("planner", "tracker", "syllabus", "mocks");

    private final GoogleAuthService googleAuthService;
    private final SyncAuthFilter syncAuthFilter;
    private final UserAppStateRepository stateRepository;

    @Value("${app.auth.session-cookie-name:gate_session}")
    private String sessionCookieName;

    public AuthController(
            GoogleAuthService googleAuthService,
            SyncAuthFilter syncAuthFilter,
            UserAppStateRepository stateRepository
    ) {
        this.googleAuthService = googleAuthService;
        this.syncAuthFilter = syncAuthFilter;
        this.stateRepository = stateRepository;
    }

    @PostMapping("/google")
    public ResponseEntity<?> signInWithGoogle(
            @RequestBody(required = false) GoogleSignInRequest body,
            HttpServletRequest request
    ) {
        if (!googleAuthService.isGoogleSignInEnabled()) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Google Sign-In is not configured on this server"));
        }
        String credential = (body != null) ? body.credential() : null;
        Optional<SessionUser> userOpt = googleAuthService.verifyGoogleIdToken(credential);
        if (userOpt.isEmpty()) {
            syncAuthFilter.recordAuthFailure(request);
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Invalid Google credential"));
        }

        SessionUser user = userOpt.get();
        String jwt = googleAuthService.mintSessionToken(user);
        boolean secureCookie = isSecureRequest(request);

        ResponseCookie cookie = ResponseCookie.from(sessionCookieName, jwt)
                .httpOnly(true)
                .secure(secureCookie)
                .sameSite(secureCookie ? "None" : "Lax")
                .path("/api")
                .maxAge(googleAuthService.getSessionTtlSeconds())
                .build();

        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("user", Map.of(
                "ownerId", user.ownerId(),
                "email", user.email(),
                "name", user.name(),
                "picture", user.picture()
        ));
        resp.put("sessionToken", jwt);

        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .header(HttpHeaders.SET_COOKIE, cookie.toString())
                .body(resp);
    }

    @GetMapping("/me")
    public ResponseEntity<?> me(HttpServletRequest request) {
        String authMethod = (String) request.getAttribute(SyncAuthFilter.AUTH_METHOD_ATTR);
        SessionUser user = (SessionUser) request.getAttribute(SyncAuthFilter.USER_ATTR);
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);

        if (user == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of(
                            "error", "Not signed in with Google",
                            "authMethod", authMethod != null ? authMethod : "none",
                            "ownerId", ownerId != null ? ownerId : ""
                    ));
        }

        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(Map.of(
                        "authMethod", "google",
                        "user", Map.of(
                                "ownerId", user.ownerId(),
                                "email", user.email(),
                                "name", user.name(),
                                "picture", user.picture()
                        )
                ));
    }

    @PostMapping("/logout")
    public ResponseEntity<?> logout(HttpServletRequest request) {
        boolean secureCookie = isSecureRequest(request);
        ResponseCookie clearCookie = ResponseCookie.from(sessionCookieName, "")
                .httpOnly(true)
                .secure(secureCookie)
                .sameSite(secureCookie ? "None" : "Lax")
                .path("/api")
                .maxAge(0)
                .build();

        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .header(HttpHeaders.SET_COOKIE, clearCookie.toString())
                .body(Map.of("ok", true));
    }

    /**
     * One-way non-destructive migration: copies legacy single-owner rows (`avinash`)
     * into the signed-in Google account (`google:<sub>`) for any appKey missing or older.
     * Legacy rows are NEVER deleted so rollback stays 100% safe.
     */
    @PostMapping("/migrate-legacy")
    public ResponseEntity<?> migrateLegacy(
            @RequestHeader(value = "X-Sync-Key", required = false) String headerKey,
            @RequestBody(required = false) MigrateLegacyRequest body,
            HttpServletRequest request
    ) {
        SessionUser user = (SessionUser) request.getAttribute(SyncAuthFilter.USER_ATTR);
        if (user == null) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN)
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Sign in with Google first to migrate legacy data"));
        }

        String providedKey = (headerKey != null && !headerKey.isBlank())
                ? headerKey.trim()
                : (body != null && body.legacyKey() != null ? body.legacyKey().trim() : "");

        if (!syncAuthFilter.isValidLegacyKey(providedKey)) {
            syncAuthFilter.recordAuthFailure(request);
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Invalid legacy sync key"));
        }

        String sourceOwner = syncAuthFilter.getDefaultOwner();
        String targetOwner = user.ownerId();
        List<String> migrated = new ArrayList<>();
        List<String> skipped = new ArrayList<>();

        for (String appKey : APP_KEYS) {
            Optional<UserAppState> srcOpt = stateRepository.findById(new UserAppStateId(sourceOwner, appKey));
            if (srcOpt.isEmpty()) {
                skipped.add(appKey);
                continue;
            }
            UserAppState src = srcOpt.get();
            Optional<UserAppState> dstOpt = stateRepository.findById(new UserAppStateId(targetOwner, appKey));
            if (dstOpt.isEmpty()) {
                UserAppState copy = new UserAppState(
                        targetOwner,
                        appKey,
                        src.getPayload().deepCopy(),
                        src.getUpdatedAtMs(),
                        src.getPayloadBytes()
                );
                stateRepository.save(copy);
                migrated.add(appKey);
            } else {
                UserAppState dst = dstOpt.get();
                if (src.getUpdatedAtMs() > dst.getUpdatedAtMs()) {
                    dst.setPayload(src.getPayload().deepCopy());
                    dst.setUpdatedAtMs(src.getUpdatedAtMs());
                    dst.setPayloadBytes(src.getPayloadBytes());
                    dst.setVersion(dst.getVersion() + 1L);
                    dst.setUpdatedAt(Instant.now());
                    stateRepository.save(dst);
                    migrated.add(appKey);
                } else {
                    skipped.add(appKey);
                }
            }
        }

        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(Map.of(
                        "migrated", migrated,
                        "skipped", skipped,
                        "targetOwner", targetOwner
                ));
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
        return !("localhost".equalsIgnoreCase(host) || "127.0.0.1".equals(host));
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    public ResponseEntity<Map<String, String>> handleInvalidBody() {
        return ResponseEntity.badRequest()
                .cacheControl(CacheControl.noStore())
                .body(Map.of("error", "Invalid request body"));
    }

    public record GoogleSignInRequest(String credential) {
    }

    public record MigrateLegacyRequest(String legacyKey) {
    }
}
