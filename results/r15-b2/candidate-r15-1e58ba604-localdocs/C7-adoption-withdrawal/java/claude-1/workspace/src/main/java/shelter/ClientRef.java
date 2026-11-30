package shelter;

import io.superdurable.dex.Client;

/** The Client is built after the Registry, which needs the Flows; Flows reach it through this holder. */
public final class ClientRef {
    private volatile Client client;

    public void set(Client client) { this.client = client; }

    public Client get() {
        Client c = client;
        if (c == null) throw new IllegalStateException("Dex client not ready");
        return c;
    }
}
