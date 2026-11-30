package library.migration;

/** Old catalog export. Pages hold up to 500 records; a fetch may take up to a minute. */
public interface OldCatalog {
    int PAGE_SIZE = 500;

    ExportPage fetchPage(long migrationNumber, String branchId, int pageIndex);
}
