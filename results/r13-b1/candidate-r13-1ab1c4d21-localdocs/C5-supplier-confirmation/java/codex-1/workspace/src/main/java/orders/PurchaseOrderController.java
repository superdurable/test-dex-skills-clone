package orders;

import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import orders.PurchaseOrderFlow.Action;
import orders.PurchaseOrderFlow.Decision;
import orders.PurchaseOrderFlow.OrderAction;
import orders.PurchaseOrderFlow.Reason;
import orders.PurchaseOrderFlow.Status;

public final class PurchaseOrderController {
    public record OrderView(String purchase_order_number, Status status, Reason reason, String note,
                            String fulfilment_number) {}
    public record ActionResult(boolean accepted, OrderView order) {}

    private final Client client;
    private final PurchaseOrderFlow flow;

    public PurchaseOrderController(Client client, PurchaseOrderFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public OrderView start(String number) {
        validateOrderNumber(number);
        client.startFlow(flow, number, number, StartFlowOptions.newBuilder()
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .addAttribute(flow.orderNumber, number)
                .build());
        return read(number);
    }

    public OrderView read(String number) {
        validateOrderNumber(number);
        AttributeValues values = client.getAttributes(number, flow.orderNumber, flow.decision, flow.fulfilmentNumber);
        String storedNumber = values.get(flow.orderNumber)
                .orElseThrow(() -> new OrderNotFoundException(number));
        Decision result = values.get(flow.decision).orElse(null);
        return new OrderView(storedNumber, result == null ? Status.WAITING : result.status(),
                result == null ? null : result.reason(), result == null ? null : result.note(),
                values.get(flow.fulfilmentNumber).orElse(null));
    }

    public ActionResult confirm(String number, String note) throws InterruptedException {
        return apply(number, new OrderAction(Action.CONFIRM, validateNote(note)));
    }

    public ActionResult decline(String number, String note) throws InterruptedException {
        return apply(number, new OrderAction(Action.DECLINE, validateNote(note)));
    }

    public ActionResult cancel(String number) throws InterruptedException {
        return apply(number, new OrderAction(Action.CANCEL, null));
    }

    private ActionResult apply(String number, OrderAction action) throws InterruptedException {
        validateOrderNumber(number);
        PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, number);
        for (int attempt = 0; ; attempt++) {
            try {
                boolean accepted = client.invokeRPC(stub::applyAction, action);
                return new ActionResult(accepted, read(number));
            } catch (RpcLockConflictException busy) {
                if (attempt == 19) {
                    throw busy;
                }
                Thread.sleep(Math.min(5L * (attempt + 1), 30L));
            } catch (FlowClosingException | FlowNotActiveOrNotFoundException | FlowNotFoundException closed) {
                return new ActionResult(false, read(number));
            }
        }
    }

    private static String validateNote(String note) {
        if (note == null || note.isBlank() || note.codePointCount(0, note.length()) > 500) {
            throw new IllegalArgumentException("A supplier note must contain 1 to 500 characters");
        }
        return note;
    }

    private static void validateOrderNumber(String number) {
        if (number == null || !number.matches("[A-Za-z0-9][A-Za-z0-9._-]{0,127}")) {
            throw new IllegalArgumentException("Use 1 to 128 letters, digits, dots, underscores or hyphens for the order number");
        }
    }

    public static final class OrderNotFoundException extends RuntimeException {
        OrderNotFoundException(String number) {
            super("Purchase order " + number + " was not found");
        }
    }
}
