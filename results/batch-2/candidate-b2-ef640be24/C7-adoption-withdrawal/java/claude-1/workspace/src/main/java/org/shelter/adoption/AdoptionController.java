package org.shelter.adoption;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.util.Optional;

/** Minimal service boundary: starts the processes, triggers every user action, reads state. */
public class AdoptionController {
    private final Client client;
    private final ApplicationFlow applicationFlow;
    private final HomeVisitFlow homeVisitFlow;

    public AdoptionController(Client client, ApplicationFlow applicationFlow, HomeVisitFlow homeVisitFlow) {
        this.client = client;
        this.applicationFlow = applicationFlow;
        this.homeVisitFlow = homeVisitFlow;
    }

    static String applicationFlowId(String applicationNumber) {
        return "application-" + applicationNumber;
    }

    // ---- adoption application ----

    /** Applicant submits. Safe to repeat: the same application number returns the same run. */
    public String submitApplication(String applicationNumber, String applicant, String animal) {
        return client.startFlow(applicationFlow, applicationFlowId(applicationNumber),
                new ApplicationFlow.ApplicationRequest(applicationNumber, applicant, animal),
                StartFlowOptions.newBuilder()
                        .requestId(applicationFlowId(applicationNumber))
                        .ignoreAlreadyStarted(true)
                        .idReusePolicy(IdReusePolicy.DISALLOW)
                        .build());
    }

    /** Applicant withdraws. Returns the application state afterwards (a closed one is unchanged). */
    public Optional<ApplicationFlow.ApplicationState> withdraw(String applicationNumber, String reason) {
        return send(applicationNumber, stub -> client.invokeRPC(stub::withdrawApplication, reason));
    }

    public Optional<ApplicationFlow.ApplicationState> approve(String applicationNumber, String counselor, String note) {
        return send(applicationNumber, stub -> client.invokeRPC(stub::approveApplication,
                new ApplicationFlow.CounselorDecision(true, counselor, note)));
    }

    public Optional<ApplicationFlow.ApplicationState> decline(String applicationNumber, String counselor, String note) {
        return send(applicationNumber, stub -> client.invokeRPC(stub::declineApplication,
                new ApplicationFlow.CounselorDecision(false, counselor, note)));
    }

    private Optional<ApplicationFlow.ApplicationState> send(
            String applicationNumber, java.util.function.Consumer<ApplicationFlow> action) {
        String flowId = applicationFlowId(applicationNumber);
        try {
            action.accept(client.newRpcStub(ApplicationFlow.class, flowId));
        } catch (FlowNotActiveOrNotFoundException closed) {
            // Already closed (decided or withdrawn): the action changes nothing.
        }
        return getApplication(applicationNumber);
    }

    /** Staff view: current state, including the stopped visit number after a withdrawal. */
    public Optional<ApplicationFlow.ApplicationState> getApplication(String applicationNumber) {
        try {
            AttributeValues v = client.getAttributes(applicationFlowId(applicationNumber),
                    applicationFlow.applicationNumber, applicationFlow.applicant, applicationFlow.animal,
                    applicationFlow.status, applicationFlow.visitNumber, applicationFlow.visitResult,
                    applicationFlow.stoppedVisitNumber);
            return Optional.of(new ApplicationFlow.ApplicationState(
                    v.get(applicationFlow.applicationNumber).orElse(null),
                    v.get(applicationFlow.applicant).orElse(null),
                    v.get(applicationFlow.animal).orElse(null),
                    v.get(applicationFlow.status).orElse(null),
                    v.get(applicationFlow.visitNumber).orElse(null),
                    v.get(applicationFlow.visitResult).orElse(null),
                    v.get(applicationFlow.stoppedVisitNumber).orElse(null)));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    // ---- home visits (visit team and partner shelters) ----

    /** Starts a visit directly, as partner shelters do. Safe to repeat for the same visit number. */
    public String startHomeVisit(String visitNumber, String applicant, String animal) {
        return client.startFlow(homeVisitFlow, visitNumber,
                new HomeVisitFlow.VisitRequest(applicant, animal, null),
                StartFlowOptions.newBuilder()
                        .requestId(visitNumber)
                        .ignoreAlreadyStarted(true)
                        .idReusePolicy(IdReusePolicy.DISALLOW)
                        .build());
    }

    public Optional<HomeVisitFlow.VisitState> getHomeVisit(String visitNumber) {
        try {
            AttributeValues v = client.getAttributes(visitNumber, homeVisitFlow.visitStatus,
                    homeVisitFlow.visitApplicant, homeVisitFlow.visitAnimal, homeVisitFlow.visitApplicationNumber);
            return Optional.of(new HomeVisitFlow.VisitState(visitNumber,
                    v.get(homeVisitFlow.visitStatus).orElse(null),
                    v.get(homeVisitFlow.visitApplicant).orElse(null),
                    v.get(homeVisitFlow.visitAnimal).orElse(null),
                    v.get(homeVisitFlow.visitApplicationNumber).orElse(null)));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    /** Stops a visit by its number. A visit that already ended stays as it is. */
    public void stopHomeVisit(String visitNumber) {
        try {
            client.stopFlow(visitNumber);
        } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException ended) {
            // nothing to stop
        }
    }
}
