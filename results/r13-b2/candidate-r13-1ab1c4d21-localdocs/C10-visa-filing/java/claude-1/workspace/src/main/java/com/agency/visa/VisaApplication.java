package com.agency.visa;

import java.util.List;

/** Start input: one visa application filed on behalf of a traveler. */
public record VisaApplication(String applicationNumber, String traveler, List<String> documents) {
}
