package lab3.service;

import jakarta.annotation.PreDestroy;
import jakarta.annotation.Resource;
import jakarta.enterprise.concurrent.ManagedScheduledExecutorService;
import jakarta.enterprise.context.ApplicationScoped;
import jakarta.enterprise.event.Observes;
import jakarta.enterprise.event.Startup;
import jakarta.inject.Inject;
import jakarta.json.bind.Jsonb;
import org.eclipse.microprofile.config.inject.ConfigProperty;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

@ApplicationScoped
public class AuditRelay {
    @Inject AuditJournal audit;
    @Inject Jsonb json;
    @Inject @ConfigProperty(name = "JOURNAL_PROXY_URL", defaultValue = "http://journal:8000") String journal;
    @Inject @ConfigProperty(name = "JOURNAL_RELAY_SECRET", defaultValue = "lab6-local-only") String secret;

    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();

    @Resource(lookup = "java:comp/DefaultManagedScheduledExecutorService")
    ManagedScheduledExecutorService scheduler;

    private ScheduledFuture<?> task;

    void start(@Observes Startup event) {
        task = scheduler.scheduleWithFixedDelay(() -> {
            try {
                relay();
            } catch (RuntimeException error) {
                org.slf4j.LoggerFactory.getLogger(AuditRelay.class)
                        .warn("Повтор доставки аудита после ошибки {}", error.getClass().getSimpleName());
            }
        }, 2, 2, TimeUnit.SECONDS);
    }

    @PreDestroy
    void stop() {
        if (task != null) {
            task.cancel(true);
        }
    }

    private void relay() {
        for (var event : audit.read(Long.MAX_VALUE, true)) {
            var request = HttpRequest.newBuilder(URI.create(journal + "/private/student-changes"))
                    .timeout(Duration.ofSeconds(3))
                    .header("Authorization", "Bearer " + secret)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(json.toJson(event))).build();
            try {
                if (client.send(request, HttpResponse.BodyHandlers.discarding()).statusCode() != 204) {
                    return;
                }
                audit.acknowledge(event.sequence());
            } catch (IOException e) {
                return;
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }
}
