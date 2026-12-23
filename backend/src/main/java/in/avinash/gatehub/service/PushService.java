package in.avinash.gatehub.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import in.avinash.gatehub.model.PushSubscription;
import in.avinash.gatehub.repository.PushSubscriptionRepository;
import nl.martijndwars.webpush.Notification;
import org.apache.http.HttpResponse;
import org.bouncycastle.jce.provider.BouncyCastleProvider;
import org.jose4j.lang.JoseException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.net.InetAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.Security;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutionException;

/**
 * RFC 8291 / VAPID Web Push sender with lazy initialization,
 * BouncyCastle JDK 18+ provider registration, strict SSRF endpoint validation,
 * and automatic cleanup of expired (404/410) push subscriptions.
 */
@Service
public class PushService {

    private static final Logger log = LoggerFactory.getLogger(PushService.class);
    private static final List<String> ALLOWED_HOST_SUFFIXES = List.of(
            ".googleapis.com",
            ".push.services.mozilla.com",
            ".notify.windows.com",
            ".push.apple.com",
            ".push.opera.com"
    );
    private static final List<String> ALLOWED_EXACT_HOSTS = List.of(
            "fcm.googleapis.com",
            "updates.push.services.mozilla.com",
            "web.push.apple.com"
    );

    private final PushSubscriptionRepository repository;
    private final ObjectMapper objectMapper;

    @Value("${app.push.vapid-public-key:}")
    private String vapidPublicKey;

    @Value("${app.push.vapid-private-key:}")
    private String vapidPrivateKey;

    @Value("${app.push.vapid-subject:mailto:k.avinash000001@gmail.com}")
    private String vapidSubject;

    private volatile nl.martijndwars.webpush.PushService client;
    private volatile boolean initFailed = false;

    public PushService(PushSubscriptionRepository repository, ObjectMapper objectMapper) {
        this.repository = repository;
        this.objectMapper = objectMapper;
    }

    public boolean isEnabled() {
        return !initFailed
                && vapidPublicKey != null && !vapidPublicKey.isBlank()
                && vapidPrivateKey != null && !vapidPrivateKey.isBlank();
    }

    public String getVapidPublicKey() {
        return isEnabled() ? vapidPublicKey.trim() : "";
    }

    /**
     * Basic SSRF defense: accepts only HTTPS (port 443 / default) endpoints
     * hosted on known Web Push gateways that do not resolve to local/private IPs.
     */
    public boolean isValidPushEndpoint(String raw) {
        if (raw == null || raw.isBlank() || raw.length() > 2048) {
            return false;
        }
        URI uri;
        try {
            uri = URI.create(raw.trim());
        } catch (IllegalArgumentException e) {
            return false;
        }
        if (!"https".equalsIgnoreCase(uri.getScheme())) {
            return false;
        }
        if (uri.getRawUserInfo() != null) {
            return false;
        }
        int port = uri.getPort();
        if (port != -1 && port != 443) {
            return false;
        }
        String host = uri.getHost();
        if (host == null || host.isBlank()) {
            return false;
        }
        String lowerHost = host.toLowerCase(Locale.ROOT);
        boolean hostAllowed = ALLOWED_EXACT_HOSTS.contains(lowerHost)
                || ALLOWED_HOST_SUFFIXES.stream().anyMatch(lowerHost::endsWith);
        if (!hostAllowed) {
            return false;
        }
        try {
            for (InetAddress addr : InetAddress.getAllByName(lowerHost)) {
                if (addr.isAnyLocalAddress()
                        || addr.isLoopbackAddress()
                        || addr.isLinkLocalAddress()
                        || addr.isSiteLocalAddress()
                        || addr.isMulticastAddress()) {
                    return false;
                }
            }
        } catch (IOException e) {
            // Do not fail open if host cannot be resolved safely
            return false;
        }
        return true;
    }

    public SendResult sendNotification(PushSubscription sub, String title, String body, String url, String tag) {
        if (!isEnabled()) {
            return SendResult.DISABLED;
        }
        if (!isValidPushEndpoint(sub.getEndpoint())) {
            log.warn("Removing push subscription with disallowed endpoint host");
            repository.delete(sub);
            return SendResult.GONE;
        }
        nl.martijndwars.webpush.PushService sender = getOrInitClient();
        if (sender == null) {
            return SendResult.DISABLED;
        }
        try {
            ObjectNode json = objectMapper.createObjectNode();
            json.put("title", title);
            json.put("body", body);
            json.put("url", (url != null && !url.isBlank()) ? url : "tracker.html");
            json.put("tag", (tag != null && !tag.isBlank()) ? tag : "gate-2028-hub");
            byte[] payload = objectMapper.writeValueAsString(json).getBytes(StandardCharsets.UTF_8);

            Notification notification = new Notification(
                    sub.getEndpoint(),
                    sub.getP256dh(),
                    sub.getAuth(),
                    payload
            );
            HttpResponse response = sender.send(notification);
            int status = response.getStatusLine().getStatusCode();
            if (status == 404 || status == 410) {
                repository.delete(sub);
                return SendResult.GONE;
            }
            if (status >= 200 && status < 300) {
                return SendResult.SENT;
            }
            log.warn("Push gateway returned HTTP {}", status);
            return SendResult.FAILED;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return SendResult.FAILED;
        } catch (GeneralSecurityException | IOException | JoseException | ExecutionException e) {
            log.warn("Push delivery error: {}", e.getClass().getSimpleName());
            return SendResult.FAILED;
        }
    }

    private nl.martijndwars.webpush.PushService getOrInitClient() {
        nl.martijndwars.webpush.PushService current = client;
        if (current != null) return current;
        if (!isEnabled()) return null;
        synchronized (this) {
            if (client != null) return client;
            if (initFailed) return null;
            try {
                if (Security.getProvider("BC") == null) {
                    Security.addProvider(new BouncyCastleProvider());
                }
                String subject = (vapidSubject != null && !vapidSubject.isBlank())
                        ? vapidSubject.trim()
                        : "mailto:k.avinash000001@gmail.com";
                client = new nl.martijndwars.webpush.PushService(
                        vapidPublicKey.trim(),
                        vapidPrivateKey.trim(),
                        subject
                );
                return client;
            } catch (Exception e) {
                initFailed = true;
                log.error("Failed to initialize VAPID Web Push client (check VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY): {}",
                        e.getClass().getSimpleName());
                return null;
            }
        }
    }

    public enum SendResult {
        SENT,
        GONE,
        FAILED,
        DISABLED
    }
}
