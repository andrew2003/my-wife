import { ensureStream, jetstreamName, subject } from "@my-wife/service-kit";

/** The one stream of the events `schedule` gave up on; its consumers share it. */
export async function ensureDeadLetterStream(
  nats: Parameters<typeof ensureStream>[0],
  prefix: string,
): Promise<void> {
  await ensureStream(nats, {
    name: jetstreamName("SCHEDULE_REPLIES_DEAD", prefix),
    subjects: [subject(prefix, "dead.schedule.>")],
  });
}
