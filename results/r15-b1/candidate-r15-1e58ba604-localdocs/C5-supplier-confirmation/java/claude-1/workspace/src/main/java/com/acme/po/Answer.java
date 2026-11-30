package com.acme.po;

/** RPC reply: received=true means the answer was stored before the decision closed. */
public class Answer {
    public boolean received;
    public String outcome;
    public Answer() {}
    public Answer(boolean received, String outcome) { this.received = received; this.outcome = outcome; }
}
