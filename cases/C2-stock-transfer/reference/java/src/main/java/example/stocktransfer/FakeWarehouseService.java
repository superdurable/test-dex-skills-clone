package example.stocktransfer;

import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/** A fake warehouse system: one change per caller-chosen reference, with fixed results. */
public class FakeWarehouseService {
    public static final String WRITE_DISPATCH_NOTE = "write-dispatch-note";
    public static final String REMOVE_SOURCE_UNITS = "remove-source-units";
    public static final String WRITE_ARRIVAL_NOTE = "write-arrival-note";
    public static final String ADD_DESTINATION_UNITS = "add-destination-units";

    private final Set<String> appliedReferences = ConcurrentHashMap.newKeySet();
    private final Set<String> undoneReferences = ConcurrentHashMap.newKeySet();

    /** Returns whether the warehouse holds at least the quantity of the product. */
    public boolean hasUnits(final String warehouse, final String product, final int quantity) {
        return true;
    }

    /** Applies an operation once per reference. */
    public void applyOperation(final String operation, final String reference) {
        if (appliedReferences.add(reference)) {
            System.out.println("warehouse applied " + operation + " (" + reference + ")");
        }
    }

    /** Undoes an operation once per undo reference; does nothing if it was never applied. */
    public void undoOperation(final String operation, final String appliedReference, final String undoReference) {
        if (!appliedReferences.contains(appliedReference)) {
            return;
        }
        if (undoneReferences.add(undoReference)) {
            System.out.println("warehouse undid " + operation + " (" + undoReference + ")");
        }
    }
}
