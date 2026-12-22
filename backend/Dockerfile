# Multi-stage build — supports both AMD64 and Oracle Cloud ARM64 (Ampere A1)
FROM maven:3.9.9-eclipse-temurin-21-alpine AS builder
WORKDIR /app
COPY pom.xml .
RUN mvn -q -B dependency:go-offline
COPY src ./src
RUN mvn -q -B -DskipTests package

FROM eclipse-temurin:21-jre-alpine
WORKDIR /app
RUN addgroup -S spring && adduser -S spring -G spring
USER spring:spring
COPY --from=builder /app/target/gate-2028-hub-backend-1.0.0.jar app.jar
EXPOSE 8080
# Tuned for Render Free 512MB RAM / fractional vCPU:
# SerialGC avoids multi-thread GC thrash, TieredStopAtLevel=1 cuts cold-start time,
# MaxRAMPercentage=62 leaves headroom for metaspace, threads, and OS buffers.
ENTRYPOINT ["java", \
  "-XX:+UseContainerSupport", \
  "-XX:MaxRAMPercentage=62.0", \
  "-XX:+UseSerialGC", \
  "-XX:+TieredStopAtLevel=1", \
  "-Xss512k", \
  "-XX:ReservedCodeCacheSize=48m", \
  "-Djava.security.egd=file:/dev/./urandom", \
  "-jar", "app.jar"]
