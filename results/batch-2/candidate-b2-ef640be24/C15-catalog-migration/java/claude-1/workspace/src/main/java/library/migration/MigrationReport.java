package library.migration;

/** Flow output: totals reported when the migration is finished. */
public record MigrationReport(long migrationNumber, long recordsRead, long recordsWritten) {}
