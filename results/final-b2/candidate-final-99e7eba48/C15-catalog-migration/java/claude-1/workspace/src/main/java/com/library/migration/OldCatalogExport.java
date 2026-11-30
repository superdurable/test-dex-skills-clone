package com.library.migration;

import java.util.List;

/** Old catalog export. Stubbed: the real call can take up to a minute per page. */
public interface OldCatalogExport {
    int PAGE_SIZE = 500;

    ExportPage fetchPage(long migrationNumber, String branchId, int pageIndex);

    record ExportPage(List<MigrationFlow.LibraryRecord> records, boolean hasMore) {}

    /** Fixed result: 1,200 records, so three pages (500, 500, 200). */
    static OldCatalogExport fixed() {
        return (migrationNumber, branchId, pageIndex) -> {
            final int total = 1200;
            int from = pageIndex * PAGE_SIZE;
            int to = Math.min(total, from + PAGE_SIZE);
            List<MigrationFlow.LibraryRecord> records = new java.util.ArrayList<>();
            for (int n = from + 1; n <= to; n++) {
                // Later records refer to earlier ones, so order matters.
                records.add(new MigrationFlow.LibraryRecord(n, "Title " + n, n == 1 ? null : (long) (n - 1)));
            }
            return new ExportPage(records, to < total);
        };
    }
}
