package agency.visa;

import java.util.List;

/** Start input: the application as filed by the agency. */
public record ApplicationRequest(String applicationNumber, String traveler, List<String> documents) {}
