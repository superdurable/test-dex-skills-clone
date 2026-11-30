/** A minimal controller: start reminders, record a refill or STOP, and read what pharmacists see. */

import {
  Client,
  FlowNotActiveOrNotFoundError,
  IdReusePolicy,
  Registry,
  openBlobCache,
} from "@superdurable/dex";

import {
  RefillReminderFlow,
  endedBy,
  remindersSent,
  unreadableReminderTime,
} from "./refill-reminder-flow.js";
import { FakeSmsGateway } from "./sms-gateway.js";

export interface FilledPrescription {
  readonly prescriptionId: string;
  readonly patientPhone: string;
  /** Local time and zone as the partner pharmacy entered it, such as "2026-12-01 09:00 Europe/Berlin". */
  readonly firstReminderAt: string;
}

export interface ReminderStatus {
  readonly remindersSent: number;
  readonly endedBy: string | undefined;
  readonly unreadableTime: boolean;
}

export type PatientActionResult = "recorded" | "reminders-already-ended";

export class RefillReminderController {
  public constructor(
    private readonly client: Client,
    private readonly flow: RefillReminderFlow,
  ) {}

  /** Starts one run per prescription; a repeated start attaches to the same run. */
  public async startReminders(prescription: FilledPrescription): Promise<string> {
    const flowId = refillFlowId(prescription.prescriptionId);
    await this.client.startFlow(
      this.flow,
      flowId,
      { patientPhone: prescription.patientPhone, firstReminderAt: prescription.firstReminderAt },
      {
        requestId: `start-${flowId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      },
    );
    return flowId;
  }

  public async recordRefill(prescriptionId: string): Promise<PatientActionResult> {
    return reportEndedReminders(this.client.invokeRPC(this.flow.recordRefill, refillFlowId(prescriptionId)));
  }

  /** The patient replied STOP. */
  public async optOutOfReminders(prescriptionId: string): Promise<PatientActionResult> {
    return reportEndedReminders(this.client.invokeRPC(this.flow.optOutOfReminders, refillFlowId(prescriptionId)));
  }

  public async readReminderStatus(prescriptionId: string): Promise<ReminderStatus> {
    const [sent, ending, unreadable] = await this.client.getAttributes(
      refillFlowId(prescriptionId),
      remindersSent,
      endedBy,
      unreadableReminderTime,
    );
    return { remindersSent: sent ?? 0, endedBy: ending, unreadableTime: unreadable ?? false };
  }
}

/** A refill or STOP after the reminders ended changes nothing; report it instead of failing. */
async function reportEndedReminders(invocation: Promise<void>): Promise<PatientActionResult> {
  try {
    await invocation;
    return "recorded";
  } catch (error: unknown) {
    if (error instanceof FlowNotActiveOrNotFoundError) {
      return "reminders-already-ended";
    }
    throw error;
  }
}

export function refillFlowId(prescriptionId: string): string {
  return `refill-${prescriptionId}`;
}

export function newRefillReminderController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): RefillReminderController {
  const flow = new RefillReminderFlow(new FakeSmsGateway());
  const cache = openBlobCache({ directory: ".dex-blob-cache/refill-reminders", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new RefillReminderController(client, flow);
}

/** Walks through every user action: a readable and an unreadable time, a refill, and a STOP. */
export async function runRefillReminderDemo(controller: RefillReminderController): Promise<void> {
  await controller.startReminders({
    prescriptionId: "rx-1001",
    patientPhone: "+4915100000001",
    firstReminderAt: "2026-12-01 09:00 Europe/Berlin",
  });
  await controller.startReminders({
    prescriptionId: "rx-1002",
    patientPhone: "+4915100000002",
    firstReminderAt: "next tuesday morning",
  });
  await controller.recordRefill("rx-1001");
  await controller.optOutOfReminders("rx-1002");
  for (const prescriptionId of ["rx-1001", "rx-1002"]) {
    console.log(prescriptionId, await controller.readReminderStatus(prescriptionId));
  }
}
