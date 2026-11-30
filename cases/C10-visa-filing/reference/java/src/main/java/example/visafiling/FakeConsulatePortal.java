package example.visafiling;

import java.time.Duration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

/** Stands in for the consulate portal; each call takes its own request timeout. */
public class FakeConsulatePortal {
    private final Map<String, String> caseNumberByReference = new HashMap<>();
    private final Map<String, Integer> lookupCountByCaseNumber = new HashMap<>();
    private final Set<String> withdrawnReferences = new HashSet<>();

    /** Repeats with the same reference are one submission and return the same case number. */
    public synchronized String submitApplication(
            final String reference, final String applicationNumber, final Duration requestTimeout) {
        return caseNumberByReference.computeIfAbsent(reference, ignored -> "CASE-" + applicationNumber);
    }

    /** Answers received, then in review, then approved, a few lookups apart. */
    public synchronized SecurityCheckStatus lookupCheckStatus(
            final String caseNumber, final Duration requestTimeout) {
        final int lookups = lookupCountByCaseNumber.merge(caseNumber, 1, Integer::sum);
        if (lookups <= 2) {
            return SecurityCheckStatus.RECEIVED;
        }
        if (lookups <= 4) {
            return SecurityCheckStatus.IN_REVIEW;
        }
        return SecurityCheckStatus.APPROVED;
    }

    /** Repeats with the same reference withdraw the case once. */
    public synchronized void withdrawCase(
            final String reference, final String caseNumber, final Duration requestTimeout) {
        if (withdrawnReferences.add(reference)) {
            System.out.println("withdrew consulate case " + caseNumber);
        }
    }
}
