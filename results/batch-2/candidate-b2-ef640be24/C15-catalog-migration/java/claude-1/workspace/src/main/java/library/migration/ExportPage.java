package library.migration;

import java.util.List;

/**
 * One page of the old system's export. {@code pageIndex} is 0-based; record numbers are
 * 1-based and continuous across pages. {@code last} marks the final page.
 */
public record ExportPage(int pageIndex, long firstRecordNumber, List<String> records, boolean last) {}
