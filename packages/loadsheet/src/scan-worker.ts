// The worker thread `scanMachine` reads transcripts and session stores on.
import { findHarness, sessionDrivers, sessionStores, t3Lineage } from "@loadsheet/harnesses";
import type { Harness } from "@loadsheet/kit";
import { serveTranscripts } from "@loadsheet/kit/node";

serveTranscripts(
  (id) => {
    const harness: Harness | undefined = findHarness(id);
    return harness?.machine?.transcripts;
  },
  { harness: findHarness, stores: [...sessionStores, t3Lineage], drivers: sessionDrivers },
);
