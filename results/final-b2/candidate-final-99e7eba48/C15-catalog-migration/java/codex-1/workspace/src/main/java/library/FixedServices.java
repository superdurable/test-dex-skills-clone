package library;

/** Deterministic substitutes for the two catalog systems. */
public final class FixedServices {
    private FixedServices() {}
    public static MigrationFlow.Page fetchPage(String branch, int page) {
        // Fixed export: 1,003 records, returned in three pages.
        int first = page * 500;
        int size = Math.max(0, Math.min(500, 1003 - first));
        var records = new MigrationFlow.CatalogRecord[size];
        for (int i = 0; i < size; i++) {
            long number = first + i + 1L;
            records[i] = new MigrationFlow.CatalogRecord(number, "Record " + number);
        }
        return new MigrationFlow.Page(records, first + size >= 1003);
    }
    public static void writeRecord(String branch, MigrationFlow.CatalogRecord record) {
        // Fixed successful response; the real catalog must deduplicate on record number.
    }
}
