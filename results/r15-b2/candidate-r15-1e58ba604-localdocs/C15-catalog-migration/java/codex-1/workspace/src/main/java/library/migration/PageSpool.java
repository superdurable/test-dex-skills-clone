package library.migration;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;

final class PageSpool {
    private final Path directory;

    PageSpool(Path directory) throws IOException {
        this.directory = directory.toAbsolutePath().normalize();
        createDurableDirectory(this.directory);
    }

    CatalogServices.Page read(String runId, int pageIndex) throws IOException {
        return CatalogServices.JSON.readValue(pageFile(runId, pageIndex).toFile(), CatalogServices.Page.class);
    }

    CatalogServices.Page getOrFetch(String runId, int pageIndex, String branch, String cursor,
                                    CatalogServices services) throws IOException, InterruptedException {
        Path destination = pageFile(runId, pageIndex);
        // An earlier attempt may have saved the page before Dex committed its result.
        if (Files.exists(destination)) {
            syncDirectory(directory);
            return read(runId, pageIndex);
        }
        CatalogServices.Page page = services.exportPage(branch, cursor);
        Path temporary = Files.createTempFile(directory, "page-", ".tmp");
        try {
            ByteBuffer bytes = ByteBuffer.wrap(CatalogServices.JSON.writeValueAsBytes(page));
            try (FileChannel file = FileChannel.open(temporary, StandardOpenOption.WRITE)) {
                while (bytes.hasRemaining()) {
                    file.write(bytes);
                }
                file.force(true);
            }
            try {
                // An overlapping retry can publish first. Every attempt then uses its page.
                Files.createLink(destination, temporary);
            } catch (FileAlreadyExistsException alreadySaved) {
                page = read(runId, pageIndex);
            }
            syncDirectory(directory);
            return page;
        } finally {
            Files.deleteIfExists(temporary);
        }
    }

    private Path pageFile(String runId, int pageIndex) {
        if (!runId.matches("[A-Za-z0-9_-]+") || pageIndex < 0) {
            throw new IllegalArgumentException("Invalid spool page identity");
        }
        return directory.resolve(runId + "-" + pageIndex + ".json");
    }

    private static void createDurableDirectory(Path directory) throws IOException {
        if (Files.isDirectory(directory)) {
            return;
        }
        Path parent = directory.getParent();
        if (parent == null) {
            throw new NoSuchFileException(directory.toString());
        }
        createDurableDirectory(parent);
        try {
            Files.createDirectory(directory);
        } catch (FileAlreadyExistsException existing) {
            if (!Files.isDirectory(directory)) {
                throw existing;
            }
        }
        syncDirectory(parent);
    }

    private static void syncDirectory(Path directory) throws IOException {
        try (FileChannel file = FileChannel.open(directory, StandardOpenOption.READ)) {
            file.force(true);
        }
    }
}
