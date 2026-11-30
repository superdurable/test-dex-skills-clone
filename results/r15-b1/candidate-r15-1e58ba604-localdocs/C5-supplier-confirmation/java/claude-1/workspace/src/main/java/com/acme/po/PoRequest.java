package com.acme.po;

/** Start input: the purchase order number (also the Flow ID). */
public class PoRequest {
    public String purchaseOrderNumber;
    /** Internal: second pass that only takes an answer admitted before the deadline decision. */
    public boolean lateCheck;
    public PoRequest() {}
    public PoRequest(String n, boolean late) { this.purchaseOrderNumber = n; this.lateCheck = late; }
    public PoRequest(String n) { this.purchaseOrderNumber = n; }
}
