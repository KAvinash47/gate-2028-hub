package in.avinash.gatehub.model;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.IdClass;
import jakarta.persistence.Table;
import org.hibernate.annotations.JdbcTypeCode;
import org.hibernate.type.SqlTypes;

import java.time.Instant;

@Entity
@Table(name = "user_app_state")
@IdClass(UserAppStateId.class)
public class UserAppState {

    @Id
    @Column(name = "owner_id", nullable = false, length = 128)
    private String ownerId;

    @Id
    @Column(name = "app_key", nullable = false, length = 32)
    private String appKey;

    @JdbcTypeCode(SqlTypes.JSON)
    @Column(name = "payload", nullable = false, columnDefinition = "jsonb")
    private JsonNode payload;

    @Column(name = "updated_at_ms", nullable = false)
    private long updatedAtMs;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt = Instant.now();

    @Column(name = "version", nullable = false)
    private long version = 1L;

    @Column(name = "payload_bytes", nullable = false)
    private int payloadBytes = 0;

    public UserAppState() {
    }

    public UserAppState(String ownerId, String appKey, JsonNode payload, long updatedAtMs, int payloadBytes) {
        this.ownerId = ownerId;
        this.appKey = appKey;
        this.payload = payload;
        this.updatedAtMs = updatedAtMs;
        this.updatedAt = Instant.now();
        this.version = 1L;
        this.payloadBytes = payloadBytes;
    }

    public String getOwnerId() {
        return ownerId;
    }

    public String getAppKey() {
        return appKey;
    }

    public JsonNode getPayload() {
        return payload;
    }

    public void setPayload(JsonNode payload) {
        this.payload = payload;
    }

    public long getUpdatedAtMs() {
        return updatedAtMs;
    }

    public void setUpdatedAtMs(long updatedAtMs) {
        this.updatedAtMs = updatedAtMs;
    }

    public Instant getUpdatedAt() {
        return updatedAt;
    }

    public void setUpdatedAt(Instant updatedAt) {
        this.updatedAt = updatedAt;
    }

    public long getVersion() {
        return version;
    }

    public void setVersion(long version) {
        this.version = version;
    }

    public int getPayloadBytes() {
        return payloadBytes;
    }

    public void setPayloadBytes(int payloadBytes) {
        this.payloadBytes = payloadBytes;
    }
}
