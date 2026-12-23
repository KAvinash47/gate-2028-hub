package in.avinash.gatehub.service;

import com.fasterxml.jackson.databind.JsonNode;
import in.avinash.gatehub.model.PushSubscription;
import in.avinash.gatehub.model.UserAppState;
import in.avinash.gatehub.model.UserAppStateId;
import in.avinash.gatehub.repository.PushSubscriptionRepository;
import in.avinash.gatehub.repository.UserAppStateRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Lazy;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.DayOfWeek;
import java.time.LocalDate;
import java.time.LocalTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.List;
import java.util.Optional;

/**
 * Scheduled Web Push dispatcher (Asia/Kolkata IST):
 * - Daily streak nudge at the user's chosen reminderHour (skips if goal hit or exempt).
 * - Saturday FacePrep alert between 09:30 and 10:15 IST when faceprepAlerts is enabled.
 * Marked @Lazy(false) so it registers even when spring.main.lazy-initialization=true.
 */
@Component
@Lazy(false)
public class PushScheduler {

    private static final Logger log = LoggerFactory.getLogger(PushScheduler.class);
    private static final ZoneId IST = ZoneId.of("Asia/Kolkata");
    private static final LocalTime FACEPREP_START = LocalTime.of(9, 30);
    private static final LocalTime FACEPREP_END = LocalTime.of(10, 15);

    private final PushSubscriptionRepository pushRepository;
    private final UserAppStateRepository stateRepository;
    private final PushService pushService;

    public PushScheduler(
            PushSubscriptionRepository pushRepository,
            UserAppStateRepository stateRepository,
            PushService pushService
    ) {
        this.pushRepository = pushRepository;
        this.stateRepository = stateRepository;
        this.pushService = pushService;
    }

    @Scheduled(fixedDelay = 900_000L, initialDelay = 120_000L)
    public void dispatchReminders() {
        if (!pushService.isEnabled()) {
            return;
        }
        List<PushSubscription> subs = pushRepository.findByEnabledTrue();
        if (subs.isEmpty()) {
            return;
        }

        ZonedDateTime nowIst = ZonedDateTime.now(IST);
        LocalDate today = nowIst.toLocalDate();
        LocalTime time = nowIst.toLocalTime();
        String todayKey = today.toString();
        boolean isFaceprepWindow = nowIst.getDayOfWeek() == DayOfWeek.SATURDAY
                && !time.isBefore(FACEPREP_START)
                && !time.isAfter(FACEPREP_END);

        for (PushSubscription sub : subs) {
            try {
                boolean dirty = false;

                // 1. Saturday FacePrep Test Alert (09:30–10:15 IST)
                if (isFaceprepWindow && sub.isFaceprepAlerts() && !today.equals(sub.getLastFaceprepSentDate())) {
                    PushService.SendResult result = pushService.sendNotification(
                            sub,
                            "FacePrep Test starts at 10:00 AM",
                            "Mandatory Poornima University assessment (10:00 AM – 12:00 PM IST).",
                            "tracker.html",
                            "faceprep-sat"
                    );
                    if (result == PushService.SendResult.GONE) {
                        continue;
                    }
                    if (result == PushService.SendResult.SENT) {
                        sub.setLastFaceprepSentDate(today);
                        dirty = true;
                    }
                }

                // 2. Daily Streak Nudge at configured reminderHour
                if (nowIst.getHour() == sub.getReminderHour() && !today.equals(sub.getLastStreakSentDate())) {
                    if (shouldSkipStreakNudge(sub.getOwnerId(), today, todayKey)) {
                        sub.setLastStreakSentDate(today);
                        dirty = true;
                    } else {
                        PushService.SendResult result = pushService.sendNotification(
                                sub,
                                "Streak check — GATE 2028 Hub",
                                "Quick 25m sprint before bed? Log today's session to keep your streak alive.",
                                "tracker.html",
                                "streak-daily"
                        );
                        if (result == PushService.SendResult.GONE) {
                            continue;
                        }
                        if (result == PushService.SendResult.SENT) {
                            sub.setLastStreakSentDate(today);
                            dirty = true;
                        }
                    }
                }

                if (dirty) {
                    pushRepository.save(sub);
                }
            } catch (Exception e) {
                log.warn("Push scheduler skipped subscription due to {}", e.getClass().getSimpleName());
            }
        }
    }

    private boolean shouldSkipStreakNudge(String ownerId, LocalDate today, String todayKey) {
        Optional<UserAppState> trackerOpt = stateRepository.findById(new UserAppStateId(ownerId, "tracker"));
        if (trackerOpt.isEmpty() || trackerOpt.get().getPayload() == null) {
            return false;
        }
        JsonNode root = trackerOpt.get().getPayload();
        JsonNode dayEntry = root.path("logs").path(todayKey);
        if (dayEntry.isMissingNode() || !dayEntry.isObject()) {
            return false;
        }
        if (dayEntry.path("exempt").asBoolean(false)) {
            return true;
        }
        double totalHours = Math.max(0.0, dayEntry.path("manualHours").asDouble(0.0));
        JsonNode sessions = dayEntry.path("sessions");
        if (sessions.isArray()) {
            for (JsonNode s : sessions) {
                totalHours += Math.max(0.0, s.path("hours").asDouble(0.0));
            }
        }
        boolean isWeekend = today.getDayOfWeek() == DayOfWeek.SATURDAY || today.getDayOfWeek() == DayOfWeek.SUNDAY;
        JsonNode settings = root.path("settings");
        double goal = isWeekend
                ? settings.path("weekendGoal").asDouble(4.5)
                : settings.path("weekdayGoal").asDouble(3.0);
        if (goal <= 0.0) {
            goal = isWeekend ? 4.5 : 3.0;
        }
        return totalHours >= goal;
    }
}
