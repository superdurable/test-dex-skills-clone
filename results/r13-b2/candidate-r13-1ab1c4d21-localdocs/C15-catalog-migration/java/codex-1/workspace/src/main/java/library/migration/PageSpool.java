package library.migration;

import com.fasterxml.jackson.databind.ObjectMapper;
import library.migration.CatalogServices.Page;

import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.LinkedHashMap;
import java.util.Map;

final class PageSpool {
    private static final int CACHE_PAGES = 8;

    private final Path root;
    private final ObjectMapper json;
    private final Map<Path, Page> cache = new LinkedHashMap<>(CACHE_PAGES, 0.75f, true);

    PageSpool(Path root, ObjectMapper json) throws IOException {
        this.root = root.toAbsolutePath().normalize();
        this.json = json;
        createDurableDirectory(this.root);
    }

    Page stage(String runId, int pageIndex, String branch, String cursor, CatalogServices services)
            throws IOException, InterruptedException {
        Path path = pagePath(runId, pageIndex);
        Page page;
        try {
            page = read(path);
        } catch (NoSuchFileException missing) {
            Page fetched = services.fetchPage(branch, cursor);
            Path temporary = Files.createTempFile(root, "pending-", ".json");
            try {
                json.writeValue(temporary.toFile(), fetched);
                try (FileChannel file = FileChannel.open(temporary, StandardOpenOption.WRITE)) {
                    file.force(true);
                }
                try {
                    // Link only a fully written file. Another attempt may already have published it.
                    Files.createLink(path, temporary);
                    page = fetched;
                } catch (FileAlreadyExistsException stagedByAnotherAttempt) {
                    page = read(path);
                }
            } finally {
                Files.deleteIfExists(temporary);
            }
        }
        // Also sync on retry in case a previous attempt stopped immediately after linking.
        syncDirectory(root);
        remember(path, page);
        return page;
    }

    Page get(String runId, int pageIndex) throws IOException {
        return read(pagePath(runId, pageIndex));
    }

    private Page read(Path path) throws IOException {
        synchronized (cache) {
            Page cached = cache.get(path);
            if (cached != null) {
                return cached;
            }
        }
        Page page = json.readValue(Files.readAllBytes(path), Page.class);
        remember(path, page);
        return page;
    }

    private void remember(Path path, Page page) {
        synchronized (cache) {
            cache.put(path, page);
            if (cache.size() > CACHE_PAGES) {
                cache.remove(cache.keySet().iterator().next());
            }
        }
    }

    private Path pagePath(String runId, int pageIndex) {
        if (!runId.matches("[a-zA-Z0-9_-]+")) {
            throw new IllegalArgumentException("Unsupported Dex run ID");
        }
        return root.resolve(runId + "-" + pageIndex + ".json");
    }

    private static void createDurableDirectory(Path directory) throws IOException {
        Path parent = directory.getParent();
        if (!Files.isDirectory(parent)) {
            createDurableDirectory(parent);
        }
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
        try (FileChannel channel = FileChannel.open(directory, StandardOpenOption.READ)) {
            channel.force(true);
        }
    }
}
