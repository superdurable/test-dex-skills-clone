package shelter;
import io.superdurable.dex.*;
import java.security.MessageDigest;
import java.nio.charset.StandardCharsets;
import java.util.HexFormat;
final class Ids {
    static String application(String n) { return "application-" + n; }
    static String visit(String n) { return "visit-" + n; }
    static StartFlowOptions options(Object input) {
        try {
            byte[] data = new com.fasterxml.jackson.databind.ObjectMapper().writeValueAsBytes(input);
            String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(data));
            return StartFlowOptions.newBuilder().requestId(digest).idReusePolicy(IdReusePolicy.DISALLOW).ignoreAlreadyStarted(true).build();
        } catch (Exception e) { throw new IllegalArgumentException(e); }
    }
}
