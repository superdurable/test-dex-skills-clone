package org.library.migration;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;

/** One catalog record as exported by the old system; wire names match the services. */
@JsonIgnoreProperties(ignoreUnknown = true)
public record CatalogRecord(
        @JsonProperty("record_number") long recordNumber,
        @JsonProperty("title") String title,
        @JsonProperty("refers_to_record_number") Long refersToRecordNumber) {}
