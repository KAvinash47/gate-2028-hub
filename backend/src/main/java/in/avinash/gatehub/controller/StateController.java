package in.avinash.gatehub.controller;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import in.avinash.gatehub.config.SyncAuthFilter;
import in.avinash.gatehub.model.UserAppState;
import in.avinash.gatehub.model.UserAppStateId;
import in.avinash.gatehub.repository.UserAppStateRepository;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.PositiveOrZero;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.time.Instant;
import java.util.Map;
import java.util.Set;

@RestController
@RequestMapping("/api")
public class StateController {

    private static final Set<String> VALID_KEYS = Set.of("planner", "tracker", "syllabus");
    private static final long MAX_CLOCK_SKEW_MS = 60_000L;

    private final UserAppStateRepository repository;
    private final ObjectMapper objectMapper;

    public StateController(UserAppStateRepository repository, ObjectMapper objectMapper) {
        this.repository = repository;
        this.objectMapper = objectMapper;
    }

    @GetMapping("/health")
    public ResponseEntity<Map<String, Object>> health() {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(Map.of("status", "ok", "timestamp", Instant.now().toString()));
    }

    @GetMapping("/v1/state/{appKey}")
    public ResponseEntity<?> getState(@PathVariable String appKey, HttpServletRequest request) {
        if (!VALID_KEYS.contains(appKey)) {
            return ResponseEntity.badRequest().body(Map.of("error", "Unknown appKey"));
        }
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        return repository.findById(new UserAppStateId(ownerId, appKey))
                .<ResponseEntity<?>>map(s -> ResponseEntity.ok()
                        .cacheControl(CacheControl.noStore())
                        .body(Map.of(
                                "appKey", s.getAppKey(),
                                "payload", s.getPayload(),
                                "updatedAtMs", s.getUpdatedAtMs()
                        )))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND)
                        .cacheControl(CacheControl.noStore())
                        .build());
    }

    @PutMapping("/v1/state/{appKey}")
    public ResponseEntity<?> putState(
            @PathVariable String appKey,
            @Valid @RequestBody StateUpsertRequest body,
            HttpServletRequest request
    ) {
        if (!VALID_KEYS.contains(appKey)) {
            return ResponseEntity.badRequest().body(Map.of("error", "Unknown appKey"));
        }
        if (body.payload() == null || !body.payload().isObject()) {
            return ResponseEntity.badRequest().body(Map.of("error", "Payload must be a JSON object"));
        }

        int payloadBytes;
        try {
            payloadBytes = objectMapper.writeValueAsBytes(body.payload()).length;
        } catch (JsonProcessingException e) {
            return ResponseEntity.badRequest().body(Map.of("error", "Invalid JSON payload"));
        }
        if (payloadBytes > SyncAuthFilter.MAX_PAYLOAD_BYTES) {
            return ResponseEntity.status(HttpStatus.PAYLOAD_TOO_LARGE)
                    .body(Map.of("error", "Payload exceeds 256 KB limit"));
        }

        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        long serverNow = System.currentTimeMillis();
        long requestedMs = body.updatedAtMs() > 0 ? body.updatedAtMs() : serverNow;
        // Clamp client timestamps so a fast clock cannot permanently block later writes
        long nowMs = Math.min(requestedMs, serverNow + MAX_CLOCK_SKEW_MS);

        UserAppState entity = repository.findById(new UserAppStateId(ownerId, appKey))
                .orElse(null);

        if (entity == null) {
            entity = new UserAppState(ownerId, appKey, body.payload(), nowMs);
            repository.save(entity);
            return ResponseEntity.ok()
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of(
                            "appKey", entity.getAppKey(),
                            "updatedAtMs", entity.getUpdatedAtMs(),
                            "status", "saved"
                    ));
        }

        // Guard against stale delayed network writes overwriting newer state
        if (nowMs >= entity.getUpdatedAtMs()) {
            entity.setPayload(body.payload());
            entity.setUpdatedAtMs(nowMs);
            entity.setUpdatedAt(Instant.now());
            repository.save(entity);
            return ResponseEntity.ok()
                    .cacheControl(CacheControl.noStore())
                    .body(Map.of(
                            "appKey", entity.getAppKey(),
                            "updatedAtMs", entity.getUpdatedAtMs(),
                            "status", "saved"
                    ));
        }

        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(Map.of(
                        "appKey", entity.getAppKey(),
                        "updatedAtMs", entity.getUpdatedAtMs(),
                        "status", "ignored_stale"
                ));
    }

    @ExceptionHandler({HttpMessageNotReadableException.class, MethodArgumentNotValidException.class})
    public ResponseEntity<Map<String, String>> handleInvalidBody() {
        return ResponseEntity.badRequest()
                .cacheControl(CacheControl.noStore())
                .body(Map.of("error", "Invalid request body"));
    }

    public record StateUpsertRequest(
            @NotNull JsonNode payload,
            @PositiveOrZero long updatedAtMs
    ) {
    }
}
