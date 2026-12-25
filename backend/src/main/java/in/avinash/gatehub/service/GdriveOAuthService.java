package in.avinash.gatehub.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.annotation.PostConstruct;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * Pure Java 21 server-side Google Drive OAuth2 Authorization Code + AES-256-GCM
 * encrypted refresh-token vault backed by PostgreSQL via JdbcTemplate.
 * Zero new Maven dependencies; never logs authorization codes or tokens.
 */
@Service
public class GdriveOAuthService {

    private static final Logger log = LoggerFactory.getLogger(GdriveOAuthService.class);

    public static final String DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
    public static final String OAUTH_BIND_COOKIE_NAME = "gate_gdrive_oauth";
    public static final long STATE_TTL_SECONDS = 600L; // 10 minutes

    private static final String GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
    private static final String GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
    private static final String GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";

    private static final String ENC_KEY_DOMAIN = "gate2028-gdrive-refresh-v1";
    private static final String STATE_KEY_DOMAIN = "gate2028-gdrive-oauth-state-v1";
    private static final int MIN_SECRET_BYTES = 16;
    private static final int GCM_IV_BYTES = 12;
    private static final int GCM_TAG_BITS = 128;
    private static final int BIND_SECRET_BYTES = 32;
    private static final int PKCE_VERIFIER_BYTES = 32;
    private static final int MAX_STATE_LENGTH = 2048;
    private static final int MAX_CODE_LENGTH = 2048;
    private static final int MAX_BIND_COOKIE_LENGTH = 256;
    private static final int MAX_CONSUMED_NONCES = 4096;
    private static final Pattern SAFE_OWNER_RE = Pattern.compile("^[A-Za-z0-9:_-]{1,128}$");
    private static final Pattern SAFE_REASON_RE = Pattern.compile("^[a-z0-9_]{1,40}$");
    private static final Pattern SAFE_NONCE_RE = Pattern.compile("^[A-Za-z0-9_-]{16,128}$");
    private static final Pattern SAFE_B64URL_32_RE = Pattern.compile("^[A-Za-z0-9_-]{43}$");

    private final JdbcTemplate jdbcTemplate;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;
    private final SecureRandom secureRandom = new SecureRandom();
    private final ConcurrentHashMap<String, Long> consumedNonces = new ConcurrentHashMap<>();
    private final Object nonceLock = new Object();

    @Value("${app.gdrive.client-id:}")
    private String clientId;

    @Value("${app.gdrive.client-secret:}")
    private String clientSecret;

    @Value("${app.gdrive.token-enc-key:}")
    private String tokenEncKey;

    @Value("${app.auth.session-secret:}")
    private String sessionSecret;

    @Value("${app.gdrive.callback-url:https://gate-2028-hub-api.onrender.com/api/v1/gdrive/callback}")
    private String callbackUrl;

    @Value("${app.cors.allowed-origins:http://localhost:8088,http://127.0.0.1:8088}")
    private String allowedOriginsRaw;

    private byte[] encKeyBytes = null;
    private byte[] stateMacKeyBytes = null;
    private List<String> allowedOrigins = List.of();
    private boolean validCallbackUrl = false;

    @Autowired
    public GdriveOAuthService(JdbcTemplate jdbcTemplate, ObjectMapper objectMapper) {
        this(jdbcTemplate, objectMapper, HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .build());
    }

    GdriveOAuthService(JdbcTemplate jdbcTemplate, ObjectMapper objectMapper, HttpClient httpClient) {
        this.jdbcTemplate = jdbcTemplate;
        this.objectMapper = objectMapper;
        this.httpClient = httpClient;
    }

    @PostConstruct
    void init() {
        allowedOrigins = Arrays.stream(allowedOriginsRaw.split(","))
                .map(String::trim)
                .filter(s -> !s.isEmpty() && !"*".equals(s))
                .map(GdriveOAuthService::normalizeOrigin)
                .filter(s -> !s.isEmpty())
                .distinct()
                .toList();

        validCallbackUrl = isValidCallbackUrl(callbackUrl);

        String preferredSecret = (tokenEncKey != null && !tokenEncKey.isBlank()) ? tokenEncKey : "";
        String fallbackSecret = (sessionSecret != null && !sessionSecret.isBlank()) ? sessionSecret : "";
        String selectedSecret = !preferredSecret.isEmpty() ? preferredSecret : fallbackSecret;

        if (selectedSecret.isEmpty()) {
            log.info("Permanent Google Drive sync disabled: neither GDRIVE_TOKEN_ENC_KEY nor SESSION_JWT_SECRET is set.");
            encKeyBytes = null;
            stateMacKeyBytes = null;
            return;
        }

        byte[] rawBytes = selectedSecret.getBytes(StandardCharsets.UTF_8);
        if (rawBytes.length < MIN_SECRET_BYTES) {
            log.warn("Permanent Google Drive sync disabled: encryption secret must be at least {} bytes.", MIN_SECRET_BYTES);
            encKeyBytes = null;
            stateMacKeyBytes = null;
            return;
        }

        try {
            encKeyBytes = deriveSubkey(rawBytes, ENC_KEY_DOMAIN);
            stateMacKeyBytes = deriveSubkey(rawBytes, STATE_KEY_DOMAIN);
        } catch (Exception e) {
            log.warn("Permanent Google Drive sync disabled: key derivation failed ({}).", e.getClass().getSimpleName());
            encKeyBytes = null;
            stateMacKeyBytes = null;
        }

        if (!isEnabled()) {
            log.info("Permanent Google Drive sync disabled until GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are configured.");
        } else {
            log.info("Permanent Google Drive sync enabled (encrypted refresh-token vault active).");
        }
    }

    public boolean isEnabled() {
        return clientId != null && !clientId.isBlank()
                && clientSecret != null && !clientSecret.isBlank()
                && encKeyBytes != null && encKeyBytes.length == 32
                && stateMacKeyBytes != null && stateMacKeyBytes.length == 32
                && validCallbackUrl
                && !allowedOrigins.isEmpty();
    }

    public String getCallbackUrl() {
        return isEnabled() ? callbackUrl.trim() : "";
    }

    public String getDefaultReturnOrigin() {
        for (String origin : allowedOrigins) {
            if (origin.startsWith("https://")) {
                return origin;
            }
        }
        return allowedOrigins.isEmpty() ? "https://gate-2028-hub.vercel.app" : allowedOrigins.get(0);
    }

    public String resolveSafeReturnOrigin(String rawReturnTo) {
        if (rawReturnTo != null && !rawReturnTo.isBlank()) {
            String normalized = normalizeOrigin(rawReturnTo.trim());
            if (!normalized.isEmpty() && allowedOrigins.contains(normalized)) {
                return normalized;
            }
        }
        return getDefaultReturnOrigin();
    }

    public AuthInitiation buildAuthUrl(String ownerId, String rawReturnTo) {
        if (!isEnabled()) {
            throw new IllegalStateException("Permanent Google Drive sync is not configured");
        }
        if (ownerId == null || !SAFE_OWNER_RE.matcher(ownerId).matches()) {
            throw new IllegalArgumentException("Invalid owner identifier");
        }
        String returnOrigin = resolveSafeReturnOrigin(rawReturnTo);
        Base64.Encoder enc = Base64.getUrlEncoder().withoutPadding();

        byte[] bindBytes = new byte[BIND_SECRET_BYTES];
        secureRandom.nextBytes(bindBytes);
        String bindSecret = enc.encodeToString(bindBytes);

        byte[] verifierBytes = new byte[PKCE_VERIFIER_BYTES];
        secureRandom.nextBytes(verifierBytes);
        String codeVerifier = enc.encodeToString(verifierBytes);

        String bindHash;
        String codeChallenge;
        try {
            bindHash = sha256B64Url(bindSecret);
            codeChallenge = sha256B64Url(codeVerifier);
        } catch (Exception e) {
            throw new IllegalStateException("Could not compute OAuth binding hashes", e);
        }

        String state = signState(ownerId, returnOrigin, bindHash);
        String url = GOOGLE_AUTH_URL
                + "?client_id=" + urlEncode(clientId.trim())
                + "&redirect_uri=" + urlEncode(callbackUrl.trim())
                + "&response_type=code"
                + "&scope=" + urlEncode(DRIVE_SCOPE)
                + "&access_type=offline"
                + "&prompt=consent"
                + "&include_granted_scopes=true"
                + "&code_challenge=" + urlEncode(codeChallenge)
                + "&code_challenge_method=S256"
                + "&state=" + urlEncode(state);

        return new AuthInitiation(url, bindSecret + "." + codeVerifier, STATE_TTL_SECONDS);
    }

    public CallbackResult handleCallback(String code, String state, String googleError, String bindCookieValue) {
        if (!isEnabled()) {
            return CallbackResult.error(getDefaultReturnOrigin(), "not_configured");
        }

        StatePayload verifiedState = verifyAndConsumeState(state, bindCookieValue);
        if (verifiedState == null) {
            return CallbackResult.error(getDefaultReturnOrigin(), "invalid_state");
        }

        String returnOrigin = verifiedState.returnOrigin();

        if (googleError != null && !googleError.isBlank()) {
            return CallbackResult.error(returnOrigin, sanitizeReason(googleError));
        }
        if (code == null || code.isBlank() || code.length() > MAX_CODE_LENGTH) {
            return CallbackResult.error(returnOrigin, "missing_code");
        }

        try {
            String formBody = "code=" + urlEncode(code.trim())
                    + "&client_id=" + urlEncode(clientId.trim())
                    + "&client_secret=" + urlEncode(clientSecret.trim())
                    + "&redirect_uri=" + urlEncode(callbackUrl.trim())
                    + "&code_verifier=" + urlEncode(verifiedState.codeVerifier())
                    + "&grant_type=authorization_code";

            HttpRequest req = HttpRequest.newBuilder()
                    .uri(URI.create(GOOGLE_TOKEN_URL))
                    .timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .POST(HttpRequest.BodyPublishers.ofString(formBody, StandardCharsets.UTF_8))
                    .build();

            HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (res.statusCode() != 200) {
                log.warn("Google OAuth code exchange rejected with HTTP {}", res.statusCode());
                return CallbackResult.error(returnOrigin, "token_exchange_failed");
            }

            JsonNode json = objectMapper.readTree(res.body());
            String refreshToken = json.path("refresh_token").asText("");
            if (refreshToken.isBlank()) {
                log.warn("Google OAuth token response did not include refresh_token");
                return CallbackResult.error(returnOrigin, "no_refresh_token");
            }
            String scope = json.path("scope").asText(DRIVE_SCOPE);
            if (scope.isBlank()) {
                scope = DRIVE_SCOPE;
            }

            EncryptedSecret enc = encrypt(refreshToken, verifiedState.ownerId());
            long nowMs = System.currentTimeMillis();

            jdbcTemplate.update(
                    """
                    INSERT INTO gdrive_tokens (owner_id, enc_refresh, enc_iv, token_scope, google_email, created_at_ms, updated_at_ms)
                    VALUES (?, ?, ?, ?, NULL, ?, ?)
                    ON CONFLICT (owner_id) DO UPDATE SET
                        enc_refresh = EXCLUDED.enc_refresh,
                        enc_iv = EXCLUDED.enc_iv,
                        token_scope = EXCLUDED.token_scope,
                        updated_at_ms = EXCLUDED.updated_at_ms
                    """,
                    verifiedState.ownerId(),
                    enc.ciphertextB64(),
                    enc.ivB64(),
                    scope,
                    nowMs,
                    nowMs
            );

            return CallbackResult.linked(returnOrigin);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            log.warn("Google OAuth code exchange interrupted");
            return CallbackResult.error(returnOrigin, "interrupted");
        } catch (Exception e) {
            log.warn("Google OAuth code exchange error: {}", e.getClass().getSimpleName());
            return CallbackResult.error(returnOrigin, "exchange_error");
        }
    }

    public TokenStatus getStatus(String ownerId) {
        if (!isEnabled() || ownerId == null || ownerId.isBlank()) {
            return new TokenStatus(false, 0L);
        }
        List<Long> rows = jdbcTemplate.query(
                "SELECT updated_at_ms FROM gdrive_tokens WHERE owner_id = ?",
                (rs, rowNum) -> rs.getLong("updated_at_ms"),
                ownerId
        );
        if (rows.isEmpty()) {
            return new TokenStatus(false, 0L);
        }
        return new TokenStatus(true, rows.get(0));
    }

    public MintResult mintFreshAccessToken(String ownerId) {
        if (!isEnabled()) {
            return MintResult.error("not_configured");
        }
        if (ownerId == null || !SAFE_OWNER_RE.matcher(ownerId).matches()) {
            return MintResult.notLinked();
        }

        List<StoredTokenRow> rows = jdbcTemplate.query(
                "SELECT enc_refresh, enc_iv, token_scope FROM gdrive_tokens WHERE owner_id = ?",
                (rs, rowNum) -> new StoredTokenRow(
                        rs.getString("enc_refresh"),
                        rs.getString("enc_iv"),
                        rs.getString("token_scope")
                ),
                ownerId
        );
        if (rows.isEmpty()) {
            return MintResult.notLinked();
        }

        StoredTokenRow stored = rows.get(0);
        String refreshToken;
        try {
            refreshToken = decrypt(stored.encRefresh(), stored.encIv(), ownerId);
        } catch (Exception e) {
            log.warn("Failed to decrypt stored Drive refresh token ({}); reconnect required.", e.getClass().getSimpleName());
            return MintResult.needsReconnect("decrypt_failed");
        }

        try {
            String formBody = "client_id=" + urlEncode(clientId.trim())
                    + "&client_secret=" + urlEncode(clientSecret.trim())
                    + "&refresh_token=" + urlEncode(refreshToken)
                    + "&grant_type=refresh_token";

            HttpRequest req = HttpRequest.newBuilder()
                    .uri(URI.create(GOOGLE_TOKEN_URL))
                    .timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .POST(HttpRequest.BodyPublishers.ofString(formBody, StandardCharsets.UTF_8))
                    .build();

            HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            int status = res.statusCode();
            JsonNode json = null;
            try {
                json = objectMapper.readTree(res.body());
            } catch (Exception ignored) {
                // non-JSON response handled below
            }

            if (status == 200 && json != null) {
                String accessToken = json.path("access_token").asText("");
                if (!accessToken.isBlank()) {
                    long expiresIn = Math.max(60L, json.path("expires_in").asLong(3599L));
                    String scope = json.path("scope").asText(stored.tokenScope() != null ? stored.tokenScope() : DRIVE_SCOPE);
                    return MintResult.ok(accessToken, expiresIn, scope);
                }
            }

            String errCode = json != null ? json.path("error").asText("") : "";
            if ("invalid_grant".equals(errCode)) {
                // Compare-and-delete against the exact encrypted row snapshot that produced invalid_grant,
                // preventing a stale in-flight refresh from wiping a newly re-linked refresh token.
                int deleted = jdbcTemplate.update(
                        "DELETE FROM gdrive_tokens WHERE owner_id = ? AND enc_refresh = ? AND enc_iv = ?",
                        ownerId,
                        stored.encRefresh(),
                        stored.encIv()
                );
                if (deleted > 0) {
                    log.info("Removed expired or revoked Google Drive refresh token row (invalid_grant).");
                    return MintResult.needsReconnect("invalid_grant");
                }
                log.info("Skipped deleting Google Drive refresh token after stale invalid_grant (row replaced or removed).");
                return MintResult.error("token_replaced");
            }

            log.warn("Google Drive token refresh failed with HTTP {}", status);
            return MintResult.error("token_refresh_failed");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            log.warn("Google Drive token refresh interrupted");
            return MintResult.error("interrupted");
        } catch (Exception e) {
            log.warn("Google Drive token refresh error: {}", e.getClass().getSimpleName());
            return MintResult.error("token_refresh_error");
        }
    }

    public void disconnect(String ownerId) {
        if (ownerId == null || ownerId.isBlank()) {
            return;
        }
        List<StoredTokenRow> rows = jdbcTemplate.query(
                "SELECT enc_refresh, enc_iv, token_scope FROM gdrive_tokens WHERE owner_id = ?",
                (rs, rowNum) -> new StoredTokenRow(
                        rs.getString("enc_refresh"),
                        rs.getString("enc_iv"),
                        rs.getString("token_scope")
                ),
                ownerId
        );

        if (!rows.isEmpty() && encKeyBytes != null) {
            try {
                String refreshToken = decrypt(rows.get(0).encRefresh(), rows.get(0).encIv(), ownerId);
                String formBody = "token=" + urlEncode(refreshToken);
                HttpRequest req = HttpRequest.newBuilder()
                        .uri(URI.create(GOOGLE_REVOKE_URL))
                        .timeout(Duration.ofSeconds(5))
                        .header("Content-Type", "application/x-www-form-urlencoded")
                        .POST(HttpRequest.BodyPublishers.ofString(formBody, StandardCharsets.UTF_8))
                        .build();
                httpClient.send(req, HttpResponse.BodyHandlers.discarding());
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } catch (Exception e) {
                log.debug("Best-effort Google Drive revoke skipped: {}", e.getClass().getSimpleName());
            }
        }

        jdbcTemplate.update("DELETE FROM gdrive_tokens WHERE owner_id = ?", ownerId);
    }

    private String signState(String ownerId, String returnOrigin, String bindHash) {
        try {
            byte[] nonceBytes = new byte[16];
            secureRandom.nextBytes(nonceBytes);
            Base64.Encoder enc = Base64.getUrlEncoder().withoutPadding();

            ObjectNode node = objectMapper.createObjectNode();
            node.put("ownerId", ownerId);
            node.put("returnTo", returnOrigin);
            node.put("nonce", enc.encodeToString(nonceBytes));
            node.put("bindHash", bindHash);
            node.put("exp", Instant.now().getEpochSecond() + STATE_TTL_SECONDS);

            String payloadB64 = enc.encodeToString(objectMapper.writeValueAsBytes(node));
            byte[] sig = hmacSha256(stateMacKeyBytes, payloadB64.getBytes(StandardCharsets.US_ASCII));
            return payloadB64 + "." + enc.encodeToString(sig);
        } catch (Exception e) {
            throw new IllegalStateException("Could not sign OAuth state", e);
        }
    }

    private StatePayload verifyAndConsumeState(String state, String bindCookieValue) {
        BindCookie parsedCookie = parseBindCookie(bindCookieValue);
        if (parsedCookie == null) {
            return null;
        }
        if (state == null || state.isBlank() || state.length() > MAX_STATE_LENGTH) {
            return null;
        }
        String[] parts = state.trim().split("\\.", -1);
        if (parts.length != 2) {
            return null;
        }
        try {
            byte[] expectedSig = hmacSha256(stateMacKeyBytes, parts[0].getBytes(StandardCharsets.US_ASCII));
            byte[] providedSig = Base64.getUrlDecoder().decode(parts[1]);
            if (!MessageDigest.isEqual(expectedSig, providedSig)) {
                return null;
            }
            JsonNode node = objectMapper.readTree(Base64.getUrlDecoder().decode(parts[0]));
            long nowSec = Instant.now().getEpochSecond();
            long expSec = node.path("exp").asLong(0L);
            if (expSec <= nowSec || expSec > nowSec + STATE_TTL_SECONDS + 300L) {
                return null;
            }
            String ownerId = node.path("ownerId").asText("");
            if (!SAFE_OWNER_RE.matcher(ownerId).matches()) {
                return null;
            }
            String returnTo = normalizeOrigin(node.path("returnTo").asText(""));
            if (returnTo.isEmpty() || !allowedOrigins.contains(returnTo)) {
                return null;
            }
            String nonce = node.path("nonce").asText("");
            if (!SAFE_NONCE_RE.matcher(nonce).matches()) {
                return null;
            }
            String bindHash = node.path("bindHash").asText("");
            if (!SAFE_B64URL_32_RE.matcher(bindHash).matches()) {
                return null;
            }
            byte[] expectedBindHash = sha256(parsedCookie.bindSecret().getBytes(StandardCharsets.US_ASCII));
            byte[] providedBindHash = Base64.getUrlDecoder().decode(bindHash);
            if (!MessageDigest.isEqual(expectedBindHash, providedBindHash)) {
                return null;
            }
            // Consume nonce only after signature, expiry, and browser-binding cookie all verify,
            // preventing unauthenticated callers from burning a victim's in-flight state nonce.
            if (!consumeNonce(nonce, expSec, nowSec)) {
                return null;
            }
            return new StatePayload(ownerId, returnTo, parsedCookie.codeVerifier());
        } catch (Exception e) {
            return null;
        }
    }

    private BindCookie parseBindCookie(String raw) {
        if (raw == null || raw.isBlank() || raw.length() > MAX_BIND_COOKIE_LENGTH) {
            return null;
        }
        String[] parts = raw.trim().split("\\.", -1);
        if (parts.length != 2) {
            return null;
        }
        if (!SAFE_B64URL_32_RE.matcher(parts[0]).matches()
                || !SAFE_B64URL_32_RE.matcher(parts[1]).matches()) {
            return null;
        }
        return new BindCookie(parts[0], parts[1]);
    }

    private boolean consumeNonce(String nonce, long expSec, long nowSec) {
        synchronized (nonceLock) {
            if (consumedNonces.size() > 256 || consumedNonces.size() >= MAX_CONSUMED_NONCES) {
                consumedNonces.entrySet().removeIf(entry -> entry.getValue() <= nowSec);
            }
            if (consumedNonces.size() >= MAX_CONSUMED_NONCES) {
                log.warn("OAuth state nonce cache full ({}); rejecting callback.", MAX_CONSUMED_NONCES);
                return false;
            }
            return consumedNonces.putIfAbsent(nonce, expSec) == null;
        }
    }

    private static byte[] sha256(byte[] data) throws Exception {
        return MessageDigest.getInstance("SHA-256").digest(data);
    }

    private static String sha256B64Url(String asciiValue) throws Exception {
        byte[] digest = sha256(asciiValue.getBytes(StandardCharsets.US_ASCII));
        return Base64.getUrlEncoder().withoutPadding().encodeToString(digest);
    }

    private EncryptedSecret encrypt(String plaintext, String ownerId) throws Exception {
        byte[] iv = new byte[GCM_IV_BYTES];
        secureRandom.nextBytes(iv);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(encKeyBytes, "AES"), new GCMParameterSpec(GCM_TAG_BITS, iv));
        cipher.updateAAD(ownerId.getBytes(StandardCharsets.UTF_8));
        byte[] ciphertext = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
        Base64.Encoder b64 = Base64.getEncoder();
        return new EncryptedSecret(b64.encodeToString(ciphertext), b64.encodeToString(iv));
    }

    private String decrypt(String ciphertextB64, String ivB64, String ownerId) throws Exception {
        Base64.Decoder dec = Base64.getDecoder();
        byte[] iv = dec.decode(ivB64);
        if (iv.length != GCM_IV_BYTES) {
            throw new IllegalArgumentException("Invalid GCM IV length");
        }
        byte[] ciphertext = dec.decode(ciphertextB64);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(encKeyBytes, "AES"), new GCMParameterSpec(GCM_TAG_BITS, iv));
        cipher.updateAAD(ownerId.getBytes(StandardCharsets.UTF_8));
        byte[] plain = cipher.doFinal(ciphertext);
        return new String(plain, StandardCharsets.UTF_8);
    }

    private static byte[] deriveSubkey(byte[] master, String domain) throws Exception {
        return hmacSha256(master, domain.getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] hmacSha256(byte[] key, byte[] data) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return mac.doFinal(data);
    }

    private static boolean isValidCallbackUrl(String raw) {
        if (raw == null || raw.isBlank()) {
            return false;
        }
        try {
            URI uri = URI.create(raw.trim());
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null || host.isBlank()) {
                return false;
            }
            if ("https".equalsIgnoreCase(scheme)) {
                return true;
            }
            return "http".equalsIgnoreCase(scheme)
                    && ("localhost".equalsIgnoreCase(host) || "127.0.0.1".equalsIgnoreCase(host));
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    private static String normalizeOrigin(String raw) {
        if (raw == null || raw.isBlank()) {
            return "";
        }
        try {
            URI uri = URI.create(raw.trim());
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null || host.isBlank()) {
                return "";
            }
            String lowerScheme = scheme.toLowerCase(Locale.ROOT);
            if (!"https".equals(lowerScheme) && !"http".equals(lowerScheme)) {
                return "";
            }
            String lowerHost = host.toLowerCase(Locale.ROOT);
            int port = uri.getPort();
            boolean defaultPort = (port == -1)
                    || ("https".equals(lowerScheme) && port == 443)
                    || ("http".equals(lowerScheme) && port == 80);
            return defaultPort
                    ? lowerScheme + "://" + lowerHost
                    : lowerScheme + "://" + lowerHost + ":" + port;
        } catch (IllegalArgumentException e) {
            return "";
        }
    }

    private static String sanitizeReason(String raw) {
        if (raw == null || raw.isBlank()) {
            return "oauth_error";
        }
        String cleaned = raw.trim().toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9_]", "_");
        if (cleaned.length() > 40) {
            cleaned = cleaned.substring(0, 40);
        }
        return SAFE_REASON_RE.matcher(cleaned).matches() ? cleaned : "oauth_error";
    }

    private static String urlEncode(String val) {
        return URLEncoder.encode(val, StandardCharsets.UTF_8);
    }

    private record EncryptedSecret(String ciphertextB64, String ivB64) {
    }

    private record StoredTokenRow(String encRefresh, String encIv, String tokenScope) {
    }

    private record BindCookie(String bindSecret, String codeVerifier) {
    }

    private record StatePayload(String ownerId, String returnOrigin, String codeVerifier) {
    }

    public record AuthInitiation(String url, String bindCookieValue, long ttlSeconds) {
    }

    public record TokenStatus(boolean linked, long updatedAtMs) {
    }

    public record CallbackResult(boolean success, String returnOrigin, String reason) {
        public static CallbackResult linked(String returnOrigin) {
            return new CallbackResult(true, returnOrigin, "");
        }

        public static CallbackResult error(String returnOrigin, String reason) {
            return new CallbackResult(false, returnOrigin, sanitizeReason(reason));
        }
    }

    public record MintResult(
            MintStatus status,
            String accessToken,
            long expiresIn,
            String scope,
            String reason
    ) {
        public static MintResult ok(String accessToken, long expiresIn, String scope) {
            return new MintResult(MintStatus.OK, accessToken, expiresIn, scope, "");
        }

        public static MintResult notLinked() {
            return new MintResult(MintStatus.NOT_LINKED, "", 0L, "", "not_linked");
        }

        public static MintResult needsReconnect(String reason) {
            return new MintResult(MintStatus.NEEDS_RECONNECT, "", 0L, "", reason);
        }

        public static MintResult error(String reason) {
            return new MintResult(MintStatus.ERROR, "", 0L, "", reason);
        }
    }

    public enum MintStatus {
        OK,
        NOT_LINKED,
        NEEDS_RECONNECT,
        ERROR
    }
}
