package agency.visa;

/** What a viewer sees of one application. */
public record ApplicationState(
        String applicationNumber,
        String status,
        String checkStatus,
        String caseNumber,
        String pickupSlot,
        long revision,
        boolean finished) {}
