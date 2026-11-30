package example.purchaseorders;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/** A fake fulfilment service: one hand-off per caller-chosen reference, with a fixed result. */
public class FakeFulfilmentService {
    private final Map<String, String> handOffsByReference = new ConcurrentHashMap<>();

    /** Hands a confirmed purchase order to fulfilment once per reference. */
    public String handOff(final String purchaseOrderNumber, final String reference) {
        return handOffsByReference.computeIfAbsent(reference, key -> "FUL-" + purchaseOrderNumber);
    }
}
