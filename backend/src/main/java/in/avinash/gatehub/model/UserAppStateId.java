package in.avinash.gatehub.model;

import java.io.Serializable;
import java.util.Objects;

public class UserAppStateId implements Serializable {
    private String ownerId;
    private String appKey;

    public UserAppStateId() {
    }

    public UserAppStateId(String ownerId, String appKey) {
        this.ownerId = ownerId;
        this.appKey = appKey;
    }

    public String getOwnerId() {
        return ownerId;
    }

    public void setOwnerId(String ownerId) {
        this.ownerId = ownerId;
    }

    public String getAppKey() {
        return appKey;
    }

    public void setAppKey(String appKey) {
        this.appKey = appKey;
    }

    @Override
    public boolean equals(Object o) {
        if (this == o) return true;
        if (!(o instanceof UserAppStateId that)) return false;
        return Objects.equals(ownerId, that.ownerId) && Objects.equals(appKey, that.appKey);
    }

    @Override
    public int hashCode() {
        return Objects.hash(ownerId, appKey);
    }
}
