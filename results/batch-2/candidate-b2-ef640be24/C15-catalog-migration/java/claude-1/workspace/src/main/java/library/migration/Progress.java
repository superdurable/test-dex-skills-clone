package library.migration;

/** What librarians see while the migration runs. */
public record Progress(long recordsRead, long recordsWritten) {}
