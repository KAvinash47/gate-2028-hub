package in.avinash.gatehub.controller;

import com.fasterxml.jackson.databind.JsonNode;
import in.avinash.gatehub.config.SyncAuthFilter;
import in.avinash.gatehub.model.UserAppState;
import in.avinash.gatehub.model.UserAppStateId;
import in.avinash.gatehub.repository.UserAppStateRepository;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.PositiveOrZero;
import org.springframework.http.ResponseEntity;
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
    private final UserAppStateRepository repository;

    public StateController(UserAppStateRepository repository) {
        this.repository = repository;
    }

    @GetMapping("/health")
    public Map<String, Object> health() {
        return Map.of("status", "ok", "timestamp", Instant.now().toString());
    }

    @GetMapping("/v1/state/{appKey}")
    public ResponseEntity<?> getState(@PathVariable String appKey, HttpServletRequest request) {
        if (!VALID_KEYS.contains(appKey)) {
            return ResponseEntity.badRequest().body(Map.of("error", "Unknown appKey: " + appKey));
        }
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        return repository.findById(new UserAppStateId(ownerId, appKey))
                .<ResponseEntity<?>>map(s -> ResponseEntity.ok(Map.of(
                        "appKey", s.getAppKey(),
                        "payload", s.getPayload(),
                        "updatedAtMs", s.getUpdatedAtMs()
                )))
                .orElseGet(() -> ResponseEntity.notFound().build());
    }

    @PutMapping("/v1/state/{appKey}")
    public ResponseEntity<?> putState(
            @PathVariable String appKey,
            @Valid @RequestBody StateUpsertRequest body,
            HttpServletRequest request
    ) {
        if (!VALID_KEYS.contains(appKey)) {
            return ResponseEntity.badRequest().body(Map.of("error", "Unknown appKey: " + appKey));
        }
        String ownerId = (String) request.getAttribute(SyncAuthFilter.OWNER_ATTR);
        long nowMs = body.updatedAtMs() > 0 ? body.updatedAtMs() : System.currentTimeMillis();

        UserAppState entity = repository.findById(new UserAppStateId(ownerId, appKey))
                .orElseGet(() -> new UserAppState(ownerId, appKey, body.payload(), nowMs));

        // Guard against stale delayed network writes overwriting newer state
        if (nowMs >= entity.getUpdatedAtMs()) {
            entity.setPayload(body.payload());
            entity.setUpdatedAtMs(nowMs);
            entity.setUpdatedAt(Instant.now());
            repository.save(entity);
        }

        return ResponseEntity.ok(Map.of(
                "appKey", entity.getAppKey(),
                "updatedAtMs", entity.getUpdatedAtMs(),
                "status", "saved"
        ));
    }

    public record StateUpsertRequest(
            @NotNull JsonNode payload,
            @PositiveOrZero long updatedAtMs
    ) {
    }
}
