import type { Client } from "@superdurable/dex";

/** Set once after bootstrap; lets Steps start grading Flows without importing the Client early. */
export class ClientHolder {
  private current: Client | undefined;

  public set(client: Client): void {
    this.current = client;
  }

  public get(): Client {
    if (this.current === undefined) {
      throw new Error("Dex client is not ready");
    }
    return this.current;
  }
}
