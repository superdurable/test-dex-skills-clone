package example.visafiling;

import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.FlowTimeoutHandlerOptions;
import io.superdurable.dex.FlowTimeoutPolicy;
import io.superdurable.dex.Registry;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.StreamMessage;
import io.superdurable.dex.StreamMessagesPage;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.LongPollTimeoutException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import io.superdurable.dex.exceptions.WorkerInvocationException;
import example.visafiling.VisaApplicationFlow.VisaApplication;

import java.time.Duration;
import java.util.List;

/** A minimal controller: start an application, choose a pickup slot, and read the application screen. */
public class VisaApplicationController {
    private static final Duration STREAM_LONG_POLL = Duration.ofSeconds(20);

    /**
     * What a newly opened screen shows. checkStatus is the committed check status; every observed
     * change is committed. Pass resumeToken to readNextCheckStatusChange.
     */
    public record ApplicationScreen(
            String status, String caseNumber, String checkStatus, String pickupSlot, String resumeToken) {
    }

    /** One long-poll result: the change, or null when none arrived, and the token to continue from. */
    public record CheckStatusUpdate(CheckStatusChange change, String resumeToken) {
    }

    private final Client client;
    private final VisaApplicationFlow flow;

    public VisaApplicationController(final Client client, final VisaApplicationFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public static String applicationFlowId(final String applicationNumber) {
        return "visa-" + applicationNumber;
    }

    /** Starts one run per application with the 14-day legal deadline; a repeated start starts nothing new. */
    public String startApplication(final VisaApplication application) {
        final String flowId = applicationFlowId(application.applicationNumber());
        final StartFlowOptions options = StartFlowOptions.newBuilder()
                .timeout(VisaApplicationFlow.APPLICATION_DEADLINE)
                .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .methodTimeout(Duration.ofMinutes(1))
                        .retry(RetryPolicy.newBuilder()
                                .initialInterval(Duration.ofSeconds(5))
                                .backoffCoefficient(2.0)
                                .maximumAttempts(10)
                                .build())
                        .build())
                .addAttribute(VisaApplicationFlow.visaApplication, application)
                .build();
        try {
            client.startFlow(flow, flowId, application, options);
        } catch (final FlowAlreadyStartedException alreadyStarted) {
            // The application already has its run.
        }
        return flowId;
    }

    /** Returns false when the application is not waiting for a pickup slot. */
    public boolean choosePickupSlot(final String applicationNumber, final String slotId) {
        final VisaApplicationFlow stub =
                client.newRpcStub(VisaApplicationFlow.class, applicationFlowId(applicationNumber));
        try {
            client.invokeRPC(stub::choosePickupSlot, new PickupSlotChoice(slotId));
            return true;
        } catch (final RpcLockConflictException lockConflict) {
            return false;
        } catch (final WorkerInvocationException rejected) {
            if (VisaApplicationFlow.ApplicationNotAwaitingPickupSlotException.class.getName()
                    .equals(rejected.getWorkerErrorType())) {
                return false;
            }
            throw rejected;
        }
    }

    /** What a newly opened screen shows: durable Attributes, plus the newest live check change. */
    public ApplicationScreen openApplicationScreen(final String applicationNumber) {
        final String flowId = applicationFlowId(applicationNumber);
        final AttributeValues values = client.getAttributes(
                flowId,
                VisaApplicationFlow.applicationStatus,
                VisaApplicationFlow.caseNumber,
                VisaApplicationFlow.checkStatus,
                VisaApplicationFlow.pickupSlot);
        final StreamMessagesPage<CheckStatusChange> newest =
                client.listStreamMessages(flowId, VisaApplicationFlow.checkStatusChanges, 1, "");
        final StreamMessage<CheckStatusChange> newestChange =
                newest.getMessages().isEmpty() ? null : newest.getMessages().get(0);
        return new ApplicationScreen(
                values.get(VisaApplicationFlow.applicationStatus).orElse(null),
                values.get(VisaApplicationFlow.caseNumber).orElse(null),
                values.get(VisaApplicationFlow.checkStatus).orElse(null),
                values.get(VisaApplicationFlow.pickupSlot).orElse(null),
                newestChange == null ? "" : newestChange.getResumeToken());
    }

    /** Long-polls for the next check status change after the resume token. */
    public CheckStatusUpdate readNextCheckStatusChange(final String applicationNumber, final String resumeToken) {
        try {
            final StreamMessage<CheckStatusChange> message = client.readStream(
                    applicationFlowId(applicationNumber),
                    VisaApplicationFlow.checkStatusChanges,
                    resumeToken,
                    STREAM_LONG_POLL);
            return new CheckStatusUpdate(message.getValue(), message.getResumeToken());
        } catch (final LongPollTimeoutException noChangeYet) {
            return new CheckStatusUpdate(null, resumeToken);
        }
    }

    public static VisaApplicationController create(final String serverAddress) {
        final VisaApplicationFlow flow =
                new VisaApplicationFlow(new FakeConsulatePortal(), new FakeNotificationService());
        final BlobCache cache =
                BlobCache.open(new BlobCacheConfig(".dex-blob-cache/visa-applications", 256L * 1024 * 1024));
        final ClientOptions options = ClientOptions.newBuilder().serverAddress(serverAddress).build();
        final Client client = new Client(new Registry(List.of(flow)), cache, options);
        return new VisaApplicationController(client, flow);
    }

    /** Walks one application through every user action and screen read. */
    public static void main(final String[] args) {
        final VisaApplicationController controller = create("127.0.0.1:8801");
        final VisaApplication application =
                new VisaApplication("A-1001", "traveler-42", List.of("passport-scan.pdf", "photo.jpg"));
        controller.startApplication(application);

        ApplicationScreen screen = controller.openApplicationScreen(application.applicationNumber());
        System.out.println("screen opened " + screen);
        String resumeToken = screen.resumeToken();
        while (screen.status() == null || VisaApplicationFlow.IN_SECURITY_CHECK.equals(screen.status())) {
            final CheckStatusUpdate update =
                    controller.readNextCheckStatusChange(application.applicationNumber(), resumeToken);
            resumeToken = update.resumeToken();
            if (update.change() != null) {
                System.out.println("check status changed " + update.change().status().label());
            }
            screen = controller.openApplicationScreen(application.applicationNumber());
        }

        if (VisaApplicationFlow.AWAITING_PICKUP_SLOT.equals(screen.status())) {
            controller.choosePickupSlot(application.applicationNumber(), "consulate-desk-2026-12-03T10:00");
        }
        System.out.println("final screen " + controller.openApplicationScreen(application.applicationNumber()));
    }
}
