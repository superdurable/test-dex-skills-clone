package com.agency.visa;

import com.agency.visa.VisaApplicationFlow.VisaApplicationRequest;
import com.agency.visa.VisaApplicationFlow.Traveler;

import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;

import java.time.Duration;
import java.util.List;
import java.util.concurrent.TimeoutException;

/** Wires Registry, Worker and Client against a Dex Server and exposes the controller. */
public final class VisaApplicationApp implements AutoCloseable {
    private final BlobCache blobCache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;
    private final VisaApplicationController controller;

    private VisaApplicationApp(BlobCache blobCache, Worker worker, Client client, Thread workerThread,
                               VisaApplicationController controller) {
        this.blobCache = blobCache;
        this.worker = worker;
        this.client = client;
        this.workerThread = workerThread;
        this.controller = controller;
    }

    public static VisaApplicationApp start(String serverAddress, String cacheDirectory, ConsulatePortal portal,
                                           Notifications notifications)
            throws InterruptedException, TimeoutException {
        VisaApplicationFlow flow = new VisaApplicationFlow(portal, notifications);
        Registry registry = new Registry(List.<io.superdurable.dex.Flow<?>>of(flow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(serverAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(serverAddress));
        Thread workerThread = new Thread(() -> {
            try {
                worker.start();
            } catch (Throwable failure) {
                failure.printStackTrace();
            }
        }, "dex-worker");
        workerThread.start();
        VisaApplicationApp app = new VisaApplicationApp(blobCache, worker, client, workerThread,
                new VisaApplicationController(client, flow));
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (InterruptedException | TimeoutException | RuntimeException failure) {
            app.close();
            throw failure;
        }
        return app;
    }

    public VisaApplicationController controller() {
        return controller;
    }

    @Override
    public void close() throws InterruptedException {
        worker.close();
        workerThread.join();
        client.close();
        blobCache.close();
    }

    /** Runs the app against a local Dex Server with the fixed stand-ins. */
    public static void main(String[] args) throws Exception {
        String address = args.length > 0 ? args[0] : "127.0.0.1:8801";
        try (VisaApplicationApp app = start(address, "build/dex-cache", new FixedConsulatePortal(),
                new FixedNotifications())) {
            VisaApplicationController c = app.controller();
            String id = c.startApplication(new VisaApplicationRequest("A-1",
                    new Traveler("Ada Traveler", "ada@example.com"), List.of("passport.pdf", "photo.jpg")));
            System.out.println("started " + id);
            System.out.println("first change: " + c.awaitCheckStatusChange("A-1", null, Duration.ofSeconds(30)));
            System.out.println("pick slot: " + c.choosePickupSlot("A-1", "2026-12-01T10:00"));
            System.out.println("state: " + c.getApplicationState("A-1"));
        }
    }
}
