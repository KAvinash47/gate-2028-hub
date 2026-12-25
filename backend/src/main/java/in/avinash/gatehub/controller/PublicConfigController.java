package in.avinash.gatehub.controller;

import in.avinash.gatehub.config.SyncAuthFilter;
import in.avinash.gatehub.service.GdriveOAuthService;
import in.avinash.gatehub.service.GoogleAuthService;
import in.avinash.gatehub.service.PushService;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Unauthenticated runtime feature discovery so the frontend activates
 * Google Sign-In & Web Push immediately when Render env vars are set.
 * Exposes ONLY public client identifiers — never secrets.
 */
@RestController
@RequestMapping("/api/public")
public class PublicConfigController {

    private final GoogleAuthService googleAuthService;
    private final PushService pushService;
    private final SyncAuthFilter syncAuthFilter;
    private final GdriveOAuthService gdriveOAuthService;

    public PublicConfigController(
            GoogleAuthService googleAuthService,
            PushService pushService,
            SyncAuthFilter syncAuthFilter,
            GdriveOAuthService gdriveOAuthService
    ) {
        this.googleAuthService = googleAuthService;
        this.pushService = pushService;
        this.syncAuthFilter = syncAuthFilter;
        this.gdriveOAuthService = gdriveOAuthService;
    }

    @GetMapping("/config")
    public ResponseEntity<Map<String, Object>> config() {
        boolean googleEnabled = googleAuthService.isGoogleSignInEnabled();
        boolean pushEnabled = pushService.isEnabled();
        boolean gdrivePermanentEnabled = gdriveOAuthService.isEnabled();

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("googleSignInEnabled", googleEnabled);
        body.put("googleClientId", googleEnabled ? googleAuthService.getGoogleClientId() : "");
        body.put("webPushEnabled", pushEnabled);
        body.put("vapidPublicKey", pushEnabled ? pushService.getVapidPublicKey() : "");
        body.put("legacySyncKeyEnabled", syncAuthFilter.isLegacyKeyEnabled());
        body.put("gdrivePermanentEnabled", gdrivePermanentEnabled);
        body.put("gdriveCallbackUrl", gdrivePermanentEnabled ? gdriveOAuthService.getCallbackUrl() : "");

        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(body);
    }
}
