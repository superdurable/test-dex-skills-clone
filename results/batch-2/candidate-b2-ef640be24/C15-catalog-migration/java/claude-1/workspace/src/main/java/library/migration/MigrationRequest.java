package library.migration;

/** Start input: one migration covers one library branch. */
public record MigrationRequest(long migrationNumber, String branchId) {}
