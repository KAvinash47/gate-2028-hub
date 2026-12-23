package in.avinash.gatehub.repository;

import in.avinash.gatehub.model.PushSubscription;
import org.springframework.data.jpa.repository.JpaRepository;

import java.util.List;
import java.util.Optional;

public interface PushSubscriptionRepository extends JpaRepository<PushSubscription, Long> {
    List<PushSubscription> findByOwnerIdOrderByUpdatedAtDesc(String ownerId);

    Optional<PushSubscription> findByOwnerIdAndEndpoint(String ownerId, String endpoint);

    List<PushSubscription> findByEnabledTrue();

    long countByOwnerId(String ownerId);

    void deleteByOwnerIdAndEndpoint(String ownerId, String endpoint);
}
