/** A minimal controller for the employee's chat screen: every user action and every read. */

import { Client, IdReusePolicy, Registry, RpcLockConflictError, openBlobCache } from "@superdurable/dex";

import {
  TravelAssistantFlow,
  answerText,
  conversationMessages,
  validateHistoryPageToken,
  type ConversationSnapshot,
  type HistoryPage,
} from "./travel-assistant-flow.js";
import { FakeTravelLanguageModel, FakeTravelServices, MODEL_CHOICE_CAREFUL } from "./travel-services.js";

export class TravelAssistantController {
  public constructor(
    private readonly client: Client,
    private readonly flow: TravelAssistantFlow,
  ) {}

  /** Starts the employee's one conversation; it has no Flow timeout. */
  public async openConversation(employeeId: string): Promise<string> {
    const flowId = conversationFlowId(employeeId);
    await this.client.startFlow(this.flow, flowId, {}, {
      requestId: `open-${flowId}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
    return flowId;
  }

  /** Queues a message; it is answered after the current answer, in the order sent. */
  public async sendMessage(employeeId: string, text: string): Promise<boolean> {
    return this.client.invokeRPC(this.flow.sendUserMessage, conversationFlowId(employeeId), { text });
  }

  /** Approves or rejects the booking or cancellation with this call ID. */
  public async decideToolCall(employeeId: string, callId: string, isApproved: boolean): Promise<boolean> {
    return retryOnLockConflict(() =>
      this.client.invokeRPC(this.flow.decideToolCall, conversationFlowId(employeeId), { callId, isApproved }),
    );
  }

  /** Presses Stop; false when no answer is running. */
  public async stopAnswer(employeeId: string): Promise<boolean> {
    return retryOnLockConflict(() => this.client.invokeRPC(this.flow.stopCurrentTurn, conversationFlowId(employeeId)));
  }

  /** Selects the fast or the careful model for the next answer. */
  public async switchModel(employeeId: string, choice: string): Promise<boolean> {
    return this.client.invokeRPC(this.flow.setModelChoice, conversationFlowId(employeeId), choice);
  }

  /** Reads one saved page; it loads only the archived chunk that the token names. */
  public async readHistoryPage(employeeId: string, pageToken: string): Promise<HistoryPage> {
    const chunkKey = validateHistoryPageToken(pageToken);
    return this.client.invokeRPCWithOptions(
      this.flow.getHistoryPage,
      conversationFlowId(employeeId),
      { pageToken: chunkKey },
      { loadAttributeMapInstances: [conversationMessages.load(chunkKey)] },
    );
  }

  /** Returns the saved history, the waiting approval, and queued messages after a reload. */
  public async readSnapshot(employeeId: string): Promise<ConversationSnapshot> {
    return this.client.invokeRPC(this.flow.getConversationSnapshot, conversationFlowId(employeeId));
  }

  /**
   * Reads the next piece of the answer being written, from a resume token.
   * The Stream is best effort; the committed messages in the snapshot are the record.
   */
  public async readAnswerText(employeeId: string, resumeToken: string): Promise<{ text: string; resumeToken: string }> {
    const message = await this.client.readStream(conversationFlowId(employeeId), answerText, resumeToken);
    return { text: message.value, resumeToken: message.resumeToken };
  }

  /** Walks through every user action once. */
  public async runTravelAssistantDemo(employeeId: string): Promise<void> {
    await this.openConversation(employeeId);
    await this.switchModel(employeeId, MODEL_CHOICE_CAREFUL);
    await this.sendMessage(employeeId, "Book me a flight to New York next Monday.");
    await this.sendMessage(employeeId, "Also, what is the hotel limit?");
    await this.readAnswerText(employeeId, "");
    const snapshot = await this.readSnapshot(employeeId);
    if (snapshot.pendingApproval !== undefined) {
      await this.decideToolCall(employeeId, snapshot.pendingApproval.callId, true);
    }
    await this.stopAnswer(employeeId);
    let page = await this.readHistoryPage(employeeId, "");
    while (page.nextPageToken !== "") {
      page = await this.readHistoryPage(employeeId, page.nextPageToken);
    }
  }
}

export function conversationFlowId(employeeId: string): string {
  return `travel-assistant-${employeeId}`;
}

/** Retries an RPC that lost a lock race with a short turn-state Step. */
async function retryOnLockConflict<T>(invoke: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await invoke();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || attempt >= 5) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 200));
    }
  }
}

export function newTravelAssistantController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): TravelAssistantController {
  const flow = new TravelAssistantFlow(new FakeTravelLanguageModel(), new FakeTravelServices());
  const cache = openBlobCache({ directory: ".dex-blob-cache/travel-assistant", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new TravelAssistantController(client, flow);
}
