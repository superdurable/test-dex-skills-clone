# Adoption applications on Dex (Java)

- `HomeVisitFlow` – one home visit; Flow ID = visit number. Asks `VisitService` for the result, ends as
  PASSED / FAILED, or TIMED_OUT after 21 days (a Timer in the Flow itself, so it holds for partner starts too).
- `ApplicationFlow` – application: home visit -> counselor decision. Starts the visit as its own Flow,
  and withdrawal (listed first in every wait, so it wins ties) stops it by visit number and records
  `stopped-visit-number`.
- `AdoptionController` – start, withdraw/approve/decline, read state, start/read/stop a visit.
- `Main` – demo with fixed visit results. Run `dexcli dev`, then `mvn compile exec:java -Dexec.mainClass=org.shelter.adoption.Main`.
- FDG check: `dexcli visualize src/main/java/org/shelter/adoption/ApplicationFlow.java --json --out /tmp/fdg/ApplicationFlow` (same for `HomeVisitFlow`).
