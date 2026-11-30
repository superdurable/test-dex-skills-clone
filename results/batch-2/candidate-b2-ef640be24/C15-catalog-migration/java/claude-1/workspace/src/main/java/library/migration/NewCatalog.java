package library.migration;

/**
 * New catalog. One record per call. The record number is the reference; writing the same
 * record number again is ignored by the catalog.
 */
public interface NewCatalog {
    void writeRecord(long migrationNumber, long recordNumber, String record);
}
