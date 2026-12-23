package in.avinash.gatehub.controller;

import in.avinash.gatehub.config.SyncAuthFilter;
import in.avinash.gatehub.model.PushSubscription;
import in.avinash.gatehub.repository.PushSubscriptionRepository;
import in.avinash.gatehub.service.PushService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Pattern;

@RestController
@RequestMapping("/api/v1/push")
public class PushController {

    private static final int MAX_DEVICES_PER_OWNER = 10;
    private static final Pattern BASE64URL_RE = Pattern.compile("^[A-Za-z0-9_\\-+=]{16,256}$");

    private final PushSubscriptionRepository repository;
    private final PushService pushService;

    public PushController(PushSubscriptionRepository repository, PushService pushService) {
        this.repository = repository;
        this.pushService = pushService;
    }

    @GetMapping("/status")
    public ResponseEntity<Map<String, Object>> status(HttpServletRequest request) {
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        List<PushSubscription> subs = repository.findByOwnerIdOrderByUpdatedAtDesc(ownerId);
        int reminderHour = subs.isEmpty() ? 21 : subs.get(0).getReminderHour();
        boolean faceprepAlerts = subs.isEmpty() || subs.get(0).isFaceprepAlerts();

        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(Map.of(
                        "enabled", pushService.isEnabled(),
                        "subscribed", !subs.isEmpty(),
                        "count", subs.size(),
                        "reminderHour", reminderHour,
                        "faceprepAlerts", faceprepAlerts
                ));
    }

    @PostMapping("/subscribe")
    public ResponseEntity<?> subscribe(
            @RequestBody SubscribeRequest body,
            HttpServletRequest request
    ) {
        if (!pushService.isEnabled()) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Web Push is not configured on this server"));
        }
        if (body == null || body.endpoint() == null || !pushService.isValidPushEndpoint(body.endpoint())) {
            return ResponseEntity.badRequest()
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Invalid or unsupported push endpoint"));
        }
        String p256dh = body.p256dh() != null ? body.p256dh().trim() : "";
        String auth = body.auth() != null ? body.auth().trim() : "";
        if (!BASE64URL_RE.matcher(p256dh).matches() || !BASE64URL_RE.matcher(auth).matches()) {
            return ResponseEntity.badRequest()
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Invalid push encryption keys"));
        }

        int hourVal = body.reminderHour() != null ? body.reminderHour() : 21;
        if (hourVal < 0 || hourVal > 23) {
            return ResponseEntity.badRequest()
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Reminder hour must be between 0 and 23"));
        }
        boolean faceprepAlerts = body.faceprepAlerts() == null || body.faceprepAlerts();
        String tz = (body.tz() != null && !body.tz().isBlank() && body.tz().length() <= 64)
                ? body.tz().trim()
                : "Asia/Kolkata";
        String endpoint = body.endpoint().trim();
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);

        Optional<PushSubscription> existingOpt = repository.findByOwnerIdAndEndpoint(ownerId, endpoint);
        if (existingOpt.isEmpty() && repository.countByOwnerId(ownerId) >= MAX_DEVICES_PER_OWNER) {
            return ResponseEntity.badRequest()
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Maximum of 10 push devices reached"));
        }

        PushSubscription sub = existingOpt.orElseGet(() ->
                new PushSubscription(ownerId, endpoint, p256dh, auth, tz, (short) hourVal, faceprepAlerts));
        sub.setP256dh(p256dh);
        sub.setAuth(auth);
        sub.setTz(tz);
        sub.setReminderHour((short) hourVal);
        sub.setFaceprepAlerts(faceprepAlerts);
        sub.setEnabled(true);
        sub.setUpdatedAt(Instant.now());
        repository.save(sub);

        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(Map.of(
                        "subscribed", true,
                        "reminderHour", (int) sub.getReminderHour(),
                        "faceprepAlerts", sub.isFaceprepAlerts()
                ));
    }

    @DeleteMapping("/subscribe")
    @Transactional
    public ResponseEntity<?> unsubscribe(
            @RequestParam(value = "endpoint", required = false) String endpointParam,
            @RequestBody(required = false) UnsubscribeRequest body,
            HttpServletRequest request
    ) {
        String endpoint = (endpointParam != null && !endpointParam.isBlank())
                ? endpointParam.trim()
                : (body != null && body.endpoint() != null ? body.endpoint().trim() : "");
        if (endpoint.isEmpty()) {
            return ResponseEntity.badRequest()
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Missing push endpoint"));
        }
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        repository.deleteByOwnerIdAndEndpoint(ownerId, endpoint);
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(Map.of("unsubscribed", true));
    }

    @PostMapping("/test")
    public ResponseEntity<?> sendTest(HttpServletRequest request) {
        if (!pushService.isEnabled()) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "Web Push is not configured on this server"));
        }
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        List<PushSubscription> subs = repository.findByOwnerIdOrderByUpdatedAtDesc(ownerId);
        if (subs.isEmpty()) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND)
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of("error", "No push subscriptions registered for this account"));
        }
        int sent = 0;
        int removed = 0;
        int failed = 0;
        for (PushSubscription sub : subs) {
            if (!sub.isEnabled()) continue;
            PushService.SendResult result = pushService.sendNotification(
                    sub,
                    "GATE 2028 Hub reminders active!",
                    "Daily streak checks and Saturday FacePrep alerts are ready.",
                    "tracker.html",
                    "gate-push-test"
            );
            switch (result) {
                case SENT -> sent++;
                case GONE -> removed++;
                default -> failed++;
            }
        }
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(Map.of("sent", sent, "removed", removed, "failed", failed));
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    public ResponseEntity<Map<String, String>> handleInvalidBody() {
        return ResponseEntity.badRequest()
                .cacheControl(CacheControl.noStore())
                .body(Map.of("error", "Invalid request body"));
    }

    public record SubscribeRequest(
            String endpoint,
            String p256dh,
            String auth,
            Integer reminderHour,
            Boolean faceprepAlerts,
            String tz
    ) {
    }

    public record UnsubscribeRequest(String endpoint) {
    }
}
