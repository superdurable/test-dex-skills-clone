package example.adoption;

import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;

import java.util.List;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;

/** A minimal controller: start an application, withdraw or decide it, and read its state. */
public class AdoptionController {
    /** The status and, after a withdrawal, the stopped visit number. */
    public record ApplicationState(Optional<String> status, Optional<String> stoppedVisitNumber) {
    }

    private final Client client;
    private final AdoptionApplicationFlow flow;

    public AdoptionController(final Client client, final AdoptionApplicationFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public static String applicationFlowId(final String applicationNumber) {
        return "adoption-" + applicationNumber;
    }

    /** Starts one run per application number; a repeated start starts nothing new. */
    public String startApplication(final AdoptionApplicationFlow.AdoptionApplication application) {
        final String flowId = applicationFlowId(application.applicationNumber());
        try {
            client.startFlow(flow, flowId, application);
        } catch (final FlowAlreadyStartedException alreadyStarted) {
            // The application already runs under this ID.
        }
        return flowId;
    }

    /** Withdraws; returns false when the application was already closed, which changes nothing. */
    public boolean withdrawApplication(final String applicationNumber, final String reason) {
        final AdoptionApplicationFlow stub =
                client.newRpcStub(AdoptionApplicationFlow.class, applicationFlowId(applicationNumber));
        try {
            client.invokeRPC(stub::withdrawApplication, reason);
            return true;
        } catch (final FlowNotActiveOrNotFoundException closed) {
            return false;
        }
    }

    /** Sends the counselor's decision to the application. */
    public void decideApplication(
            final String applicationNumber, final AdoptionApplicationFlow.CounselorDecision decision) {
        final AdoptionApplicationFlow stub =
                client.newRpcStub(AdoptionApplicationFlow.class, applicationFlowId(applicationNumber));
        client.invokeRPC(stub::decideApplication, decision);
    }

    /** Reads the status and the stopped visit number; empty when the application does not exist. */
    public Optional<ApplicationState> readApplicationState(final String applicationNumber) {
        try {
            final AttributeValues values = client.getAttributes(
                    applicationFlowId(applicationNumber),
                    AdoptionApplicationFlow.applicationStatus,
                    AdoptionApplicationFlow.stoppedVisitFlowId);
            return Optional.of(new ApplicationState(
                    values.get(AdoptionApplicationFlow.applicationStatus),
                    values.get(AdoptionApplicationFlow.stoppedVisitFlowId)));
        } catch (final FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    public static AdoptionController create(final String serverAddress) {
        final HomeVisitFlow homeVisitFlow = new HomeVisitFlow(
                new FakeHomeVisitService(FakeHomeVisitService.VISIT_PASSED));
        // The Flow receives a Client provider in its constructor; it is called only during execute.
        final AtomicReference<Client> clientHolder = new AtomicReference<>();
        final AdoptionApplicationFlow applicationFlow = new AdoptionApplicationFlow(() -> {
            final Client opened = clientHolder.get();
            if (opened == null) {
                throw new IllegalStateException("the Dex Client is not open yet");
            }
            return opened;
        });
        final BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-blob-cache/adoption", 1L << 28));
        final Client client = new Client(
                new Registry(List.of(applicationFlow, homeVisitFlow)),
                cache,
                ClientOptions.newBuilder().serverAddress(serverAddress).build());
        clientHolder.set(client);
        return new AdoptionController(client, applicationFlow);
    }
}
