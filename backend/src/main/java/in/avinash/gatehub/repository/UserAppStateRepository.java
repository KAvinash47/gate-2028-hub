package in.avinash.gatehub.repository;

import in.avinash.gatehub.model.UserAppState;
import in.avinash.gatehub.model.UserAppStateId;
import org.springframework.data.jpa.repository.JpaRepository;

public interface UserAppStateRepository extends JpaRepository<UserAppState, UserAppStateId> {
}
