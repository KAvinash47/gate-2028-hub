package in.avinash.gatehub.model;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.UniqueConstraint;

import java.time.Instant;
import java.time.LocalDate;

@Entity
@Table(
        name = "push_subscriptions",
        uniqueConstraints = @UniqueConstraint(columnNames = {"owner_id", "endpoint"})
)
public class PushSubscription {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "owner_id", nullable = false, length = 128)
    private String ownerId;

    @Column(name = "endpoint", nullable = false, columnDefinition = "text")
    private String endpoint;

    @Column(name = "p256dh", nullable = false, columnDefinition = "text")
    private String p256dh;

    @Column(name = "auth", nullable = false, columnDefinition = "text")
    private String auth;

    @Column(name = "tz", nullable = false, length = 64)
    private String tz = "Asia/Kolkata";

    @Column(name = "reminder_hour", nullable = false)
    private short reminderHour = 21;

    @Column(name = "faceprep_alerts", nullable = false)
    private boolean faceprepAlerts = true;

    @Column(name = "enabled", nullable = false)
    private boolean enabled = true;

    @Column(name = "last_streak_sent_date")
    private LocalDate lastStreakSentDate;

    @Column(name = "last_faceprep_sent_date")
    private LocalDate lastFaceprepSentDate;

    @Column(name = "created_at", nullable = false)
    private Instant createdAt = Instant.now();

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt = Instant.now();

    public PushSubscription() {
    }

    public PushSubscription(String ownerId, String endpoint, String p256dh, String auth,
                            String tz, short reminderHour, boolean faceprepAlerts) {
        this.ownerId = ownerId;
        this.endpoint = endpoint;
        this.p256dh = p256dh;
        this.auth = auth;
        this.tz = (tz != null && !tz.isBlank()) ? tz : "Asia/Kolkata";
        this.reminderHour = reminderHour;
        this.faceprepAlerts = faceprepAlerts;
        this.enabled = true;
        this.createdAt = Instant.now();
        this.updatedAt = Instant.now();
    }

    public Long getId() {
        return id;
    }

    public String getOwnerId() {
        return ownerId;
    }

    public String getEndpoint() {
        return endpoint;
    }

    public String getP256dh() {
        return p256dh;
    }

    public void setP256dh(String p256dh) {
        this.p256dh = p256dh;
    }

    public String getAuth() {
        return auth;
    }

    public void setAuth(String auth) {
        this.auth = auth;
    }

    public String getTz() {
        return tz;
    }

    public void setTz(String tz) {
        this.tz = tz;
    }

    public short getReminderHour() {
        return reminderHour;
    }

    public void setReminderHour(short reminderHour) {
        this.reminderHour = reminderHour;
    }

    public boolean isFaceprepAlerts() {
        return faceprepAlerts;
    }

    public void setFaceprepAlerts(boolean faceprepAlerts) {
        this.faceprepAlerts = faceprepAlerts;
    }

    public boolean isEnabled() {
        return enabled;
    }

    public void setEnabled(boolean enabled) {
        this.enabled = enabled;
    }

    public LocalDate getLastStreakSentDate() {
        return lastStreakSentDate;
    }

    public void setLastStreakSentDate(LocalDate lastStreakSentDate) {
        this.lastStreakSentDate = lastStreakSentDate;
    }

    public LocalDate getLastFaceprepSentDate() {
        return lastFaceprepSentDate;
    }

    public void setLastFaceprepSentDate(LocalDate lastFaceprepSentDate) {
        this.lastFaceprepSentDate = lastFaceprepSentDate;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }

    public Instant getUpdatedAt() {
        return updatedAt;
    }

    public void setUpdatedAt(Instant updatedAt) {
        this.updatedAt = updatedAt;
    }
}
