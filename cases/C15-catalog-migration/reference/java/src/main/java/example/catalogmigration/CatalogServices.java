package example.catalogmigration;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;

/** Fake old-catalog export and new-catalog services that return fixed results. */
public final class CatalogServices {
    public static final int EXPORT_PAGE_SIZE = 500;

    private CatalogServices() {
    }

    /** One catalog record from the old system's export. */
    public static class CatalogRecord {
        public long recordNumber;
        public String title;
        /** An earlier record this one refers to, such as the series it belongs to; null when none. */
        public Long refersToRecordNumber;

        public CatalogRecord() {
        }

        public CatalogRecord(final long recordNumber, final String title, final Long refersToRecordNumber) {
            this.recordNumber = recordNumber;
            this.title = title;
            this.refersToRecordNumber = refersToRecordNumber;
        }
    }

    /** One export page; nextPageCursor is null on the last page. */
    public static class ExportPage {
        public final List<CatalogRecord> records;
        public final String nextPageCursor;

        public ExportPage(final List<CatalogRecord> records, final String nextPageCursor) {
            this.records = records;
            this.nextPageCursor = nextPageCursor;
        }
    }

    public static class FakeOldCatalogExport {
        private final long recordsPerBranch;

        public FakeOldCatalogExport(final long recordsPerBranch) {
            this.recordsPerBranch = recordsPerBranch;
        }

        /**
         * Returns one page of the branch's export; an empty cursor is the first page. The real
         * client is blocking and cannot see the handler's cancellation, so it sends the request
         * with this client timeout. The fake answers at once and ignores it.
         */
        public ExportPage fetchExportPage(final String branchId, final String pageCursor, final Duration timeout) {
            final long pageIndex = pageCursor.isEmpty() ? 0 : Long.parseLong(pageCursor);
            final long first = pageIndex * EXPORT_PAGE_SIZE + 1;
            final long last = Math.min(first + EXPORT_PAGE_SIZE - 1, recordsPerBranch);
            final List<CatalogRecord> records = new ArrayList<>();
            for (long number = first; number <= last; number++) {
                records.add(new CatalogRecord(number, branchId + " title " + number, number > 1 ? number - 1 : null));
            }
            final String next = last < recordsPerBranch ? String.valueOf(pageIndex + 1) : null;
            return new ExportPage(records, next);
        }
    }

    public static class FakeNewCatalog {
        /** Writes one record; the real catalog ignores a repeated record number, this fake only prints. */
        public void writeRecord(final long recordNumber, final CatalogRecord record) {
            System.out.println("new catalog stored record " + recordNumber + ": " + record.title);
        }
    }
}
