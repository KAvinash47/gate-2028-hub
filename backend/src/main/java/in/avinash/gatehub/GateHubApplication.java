package in.avinash.gatehub;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableScheduling;

@SpringBootApplication
@EnableScheduling
public class GateHubApplication {
    public static void main(String[] args) {
        SpringApplication.run(GateHubApplication.class, args);
    }
}
