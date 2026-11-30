package library.migration;

import java.util.ArrayList;
import java.util.List;

/** Stand-ins for the external systems: fixed results, no real calls. */
public final class FixedCatalogs {
    public static final long TOTAL_RECORDS = 1_200;

    private FixedCatalogs() {}

    public static OldCatalog oldCatalog() {
        return (migrationNumber, branchId, pageIndex) -> {
            long first = (long) pageIndex * OldCatalog.PAGE_SIZE + 1;
            long end = Math.min(first + OldCatalog.PAGE_SIZE - 1, TOTAL_RECORDS);
            List<String> records = new ArrayList<>();
            for (long n = first; n <= end; n++) {
                records.add("record-" + branchId + "-" + n);
            }
            return new ExportPage(pageIndex, first, records, end >= TOTAL_RECORDS);
        };
    }

    public static NewCatalog newCatalog() {
        return (migrationNumber, recordNumber, record) -> { };
    }
}
