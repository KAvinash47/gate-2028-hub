package in.avinash.gatehub.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.annotation.PostConstruct;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.math.BigInteger;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.RSAPublicKeySpec;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * Pure Java 21 Google ID Token verifier (RS256 against Google's official JWKS)
 * plus compact HMAC-SHA256 app session JWT issuer/verifier.
 * Zero Spring Security or heavyweight OAuth SDK overhead.
 */
@Service
public class GoogleAuthService {

    private static final Logger log = LoggerFactory.getLogger(GoogleAuthService.class);

    private static final String GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
    private static final Set<String> VALID_ISSUERS = Set.of("https://accounts.google.com", "accounts.google.com");
    private static final long JWKS_TTL_MS = 6L * 60L * 60L * 1000L; // 6 hours
    private static final long JWKS_MIN_REFRESH_GAP_MS = 60_000L;     // 60 seconds anti-DoS throttle
    private static final long CLOCK_SKEW_SECONDS = 60L;
    private static final int MAX_TOKEN_LENGTH = 8192;
    private static final int MIN_SECRET_BYTES = 32;
    private static final Pattern SAFE_SUB_RE = Pattern.compile("^[A-Za-z0-9_-]{1,100}$");

    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;

    private final ConcurrentHashMap<String, PublicKey> jwksCache = new ConcurrentHashMap<>();
    private volatile long jwksFetchedAtMs = 0L;
    private volatile long lastRefreshAttemptMs = 0L;

    @Value("${app.auth.google-client-id:}")
    private String googleClientId;

    @Value("${app.auth.session-secret:}")
    private String sessionSecret;

    @Value("${app.auth.session-ttl-seconds:2592000}")
    private long sessionTtlSeconds;

    private byte[] secretKeyBytes = null;

    public GoogleAuthService(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .build();
    }

    @PostConstruct
    void init() {
        if (sessionSecret == null || sessionSecret.isBlank()) {
            log.warn("SESSION_JWT_SECRET is not set — cookie-based Google Sign-In sessions are disabled until configured (>= 32 bytes).");
            secretKeyBytes = null;
            return;
        }
        byte[] bytes = sessionSecret.getBytes(StandardCharsets.UTF_8);
        if (bytes.length < MIN_SECRET_BYTES) {
            log.warn("SESSION_JWT_SECRET is shorter than {} bytes — cookie-based Google Sign-In sessions are disabled.", MIN_SECRET_BYTES);
            secretKeyBytes = null;
            return;
        }
        secretKeyBytes = bytes;
    }

    public boolean isSessionEnabled() {
        return secretKeyBytes != null && secretKeyBytes.length >= MIN_SECRET_BYTES;
    }

    public boolean isGoogleSignInEnabled() {
        return isSessionEnabled() && googleClientId != null && !googleClientId.isBlank();
    }

    public String getGoogleClientId() {
        return isGoogleSignInEnabled() ? googleClientId.trim() : "";
    }

    public long getSessionTtlSeconds() {
        return Math.max(3600L, sessionTtlSeconds);
    }

    public Optional<SessionUser> verifyGoogleIdToken(String idToken) {
        if (!isGoogleSignInEnabled() || idToken == null || idToken.isBlank() || idToken.length() > MAX_TOKEN_LENGTH) {
            return Optional.empty();
        }
        String[] parts = idToken.trim().split("\\.");
        if (parts.length != 3) {
            return Optional.empty();
        }
        try {
            JsonNode header = objectMapper.readTree(Base64.getUrlDecoder().decode(parts[0]));
            if (!"RS256".equals(header.path("alg").asText(""))) {
                return Optional.empty();
            }
            String kid = header.path("kid").asText("");
            if (kid.isBlank() || kid.length() > 128) {
                return Optional.empty();
            }

            PublicKey publicKey = getGooglePublicKey(kid);
            if (publicKey == null) {
                return Optional.empty();
            }

            byte[] signingInput = (parts[0] + "." + parts[1]).getBytes(StandardCharsets.US_ASCII);
            byte[] signatureBytes = Base64.getUrlDecoder().decode(parts[2]);

            Signature sig = Signature.getInstance("SHA256withRSA");
            sig.initVerify(publicKey);
            sig.update(signingInput);
            if (!sig.verify(signatureBytes)) {
                return Optional.empty();
            }

            JsonNode payload = objectMapper.readTree(Base64.getUrlDecoder().decode(parts[1]));
            String iss = payload.path("iss").asText("");
            if (!VALID_ISSUERS.contains(iss)) {
                return Optional.empty();
            }

            String aud = payload.path("aud").asText("");
            if (!constantTimeEquals(googleClientId.trim(), aud)) {
                return Optional.empty();
            }

            long nowSec = Instant.now().getEpochSecond();
            long expSec = payload.path("exp").asLong(0L);
            if (expSec <= 0L || nowSec > expSec + CLOCK_SKEW_SECONDS) {
                return Optional.empty();
            }

            JsonNode emailVerifiedNode = payload.get("email_verified");
            boolean emailVerified = emailVerifiedNode != null && (
                    (emailVerifiedNode.isBoolean() && emailVerifiedNode.asBoolean())
                            || "true".equalsIgnoreCase(emailVerifiedNode.asText(""))
            );
            if (!emailVerified) {
                return Optional.empty();
            }

            String sub = payload.path("sub").asText("");
            if (!SAFE_SUB_RE.matcher(sub).matches()) {
                return Optional.empty();
            }

            String email = sanitizeText(payload.path("email").asText(""), 254);
            String name = sanitizeText(payload.path("name").asText(email), 120);
            String picture = sanitizePictureUrl(payload.path("picture").asText(""));

            return Optional.of(new SessionUser("google:" + sub, email, name, picture));
        } catch (Exception e) {
            log.debug("Google ID token verification rejected: {}", e.getClass().getSimpleName());
            return Optional.empty();
        }
    }

    public String mintSessionToken(SessionUser user) {
        if (!isSessionEnabled()) {
            throw new IllegalStateException("Session signing secret is not configured");
        }
        try {
            long now = Instant.now().getEpochSecond();
            long exp = now + getSessionTtlSeconds();

            ObjectNode header = objectMapper.createObjectNode();
            header.put("alg", "HS256");
            header.put("typ", "JWT");

            ObjectNode payload = objectMapper.createObjectNode();
            payload.put("sub", user.ownerId());
            payload.put("email", user.email());
            payload.put("name", user.name());
            payload.put("picture", user.picture());
            payload.put("iat", now);
            payload.put("exp", exp);

            Base64.Encoder enc = Base64.getUrlEncoder().withoutPadding();
            String h = enc.encodeToString(objectMapper.writeValueAsBytes(header));
            String p = enc.encodeToString(objectMapper.writeValueAsBytes(payload));
            String signingInput = h + "." + p;
            String sig = enc.encodeToString(hmacSha256(signingInput.getBytes(StandardCharsets.US_ASCII)));
            return signingInput + "." + sig;
        } catch (Exception e) {
            throw new IllegalStateException("Failed to mint session token", e);
        }
    }

    public Optional<SessionUser> verifySessionToken(String token) {
        if (!isSessionEnabled() || token == null || token.isBlank() || token.length() > MAX_TOKEN_LENGTH) {
            return Optional.empty();
        }
        String[] parts = token.trim().split("\\.");
        if (parts.length != 3) {
            return Optional.empty();
        }
        try {
            byte[] headerBytes = Base64.getUrlDecoder().decode(parts[0]);
            JsonNode header = objectMapper.readTree(headerBytes);
            if (!"HS256".equals(header.path("alg").asText(""))) {
                return Optional.empty();
            }

            byte[] expectedSig = hmacSha256((parts[0] + "." + parts[1]).getBytes(StandardCharsets.US_ASCII));
            byte[] providedSig = Base64.getUrlDecoder().decode(parts[2]);
            if (!MessageDigest.isEqual(expectedSig, providedSig)) {
                return Optional.empty();
            }

            JsonNode payload = objectMapper.readTree(Base64.getUrlDecoder().decode(parts[1]));
            long now = Instant.now().getEpochSecond();
            long exp = payload.path("exp").asLong(0L);
            if (exp <= 0L || now > exp + CLOCK_SKEW_SECONDS) {
                return Optional.empty();
            }

            String sub = payload.path("sub").asText("");
            if (!sub.startsWith("google:") || sub.length() <= 7 || sub.length() > 120) {
                return Optional.empty();
            }
            String rawSub = sub.substring(7);
            if (!SAFE_SUB_RE.matcher(rawSub).matches()) {
                return Optional.empty();
            }

            String email = sanitizeText(payload.path("email").asText(""), 254);
            String name = sanitizeText(payload.path("name").asText(email), 120);
            String picture = sanitizePictureUrl(payload.path("picture").asText(""));
            return Optional.of(new SessionUser(sub, email, name, picture));
        } catch (Exception e) {
            return Optional.empty();
        }
    }

    private PublicKey getGooglePublicKey(String kid) {
        long now = System.currentTimeMillis();
        boolean cacheStale = jwksCache.isEmpty() || (now - jwksFetchedAtMs > JWKS_TTL_MS);
        PublicKey key = cacheStale ? null : jwksCache.get(kid);
        if (key != null) {
            return key;
        }
        refreshJwksIfAllowed(now, cacheStale);
        return jwksCache.get(kid);
    }

    private synchronized void refreshJwksIfAllowed(long now, boolean forceWhenEmpty) {
        if (!forceWhenEmpty && (now - lastRefreshAttemptMs < JWKS_MIN_REFRESH_GAP_MS)) {
            return;
        }
        if (!jwksCache.isEmpty() && (now - lastRefreshAttemptMs < JWKS_MIN_REFRESH_GAP_MS)) {
            return;
        }
        lastRefreshAttemptMs = now;
        try {
            HttpRequest request = HttpRequest.newBuilder()
                    .uri(URI.create(GOOGLE_JWKS_URL))
                    .timeout(Duration.ofSeconds(10))
                    .GET()
                    .build();
            HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (response.statusCode() != 200) {
                log.warn("Failed to fetch Google JWKS: HTTP {}", response.statusCode());
                return;
            }
            JsonNode root = objectMapper.readTree(response.body());
            JsonNode keys = root.path("keys");
            if (!keys.isArray()) {
                return;
            }
            KeyFactory rsaFactory = KeyFactory.getInstance("RSA");
            Map<String, PublicKey> fresh = new ConcurrentHashMap<>();
            for (JsonNode k : keys) {
                if (!"RSA".equals(k.path("kty").asText(""))) continue;
                String kid = k.path("kid").asText("");
                String n = k.path("n").asText("");
                String e = k.path("e").asText("");
                if (kid.isBlank() || n.isBlank() || e.isBlank()) continue;
                BigInteger modulus = new BigInteger(1, Base64.getUrlDecoder().decode(n));
                BigInteger exponent = new BigInteger(1, Base64.getUrlDecoder().decode(e));
                fresh.put(kid, rsaFactory.generatePublic(new RSAPublicKeySpec(modulus, exponent)));
            }
            if (!fresh.isEmpty()) {
                jwksCache.clear();
                jwksCache.putAll(fresh);
                jwksFetchedAtMs = System.currentTimeMillis();
            }
        } catch (Exception e) {
            if (e instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            log.warn("Error refreshing Google JWKS: {}", e.getClass().getSimpleName());
        }
    }

    private byte[] hmacSha256(byte[] data) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secretKeyBytes, "HmacSHA256"));
        return mac.doFinal(data);
    }

    private static boolean constantTimeEquals(String a, String b) {
        return MessageDigest.isEqual(
                a.getBytes(StandardCharsets.UTF_8),
                b.getBytes(StandardCharsets.UTF_8)
        );
    }

    private static String sanitizeText(String raw, int maxLen) {
        if (raw == null) return "";
        String cleaned = raw.replaceAll("[\\p{Cntrl}]", "").trim();
        return cleaned.length() > maxLen ? cleaned.substring(0, maxLen) : cleaned;
    }

    private static String sanitizePictureUrl(String raw) {
        if (raw == null || raw.isBlank() || raw.length() > 512) return "";
        try {
            URI uri = URI.create(raw.trim());
            if ("https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null) {
                return uri.toString();
            }
        } catch (IllegalArgumentException ignored) {
            // drop invalid URL
        }
        return "";
    }

    public record SessionUser(String ownerId, String email, String name, String picture) {
    }
}
