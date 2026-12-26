import { serveTranscripts } from "../../src/node/index.ts";
import { driverStore } from "./stored.ts";

serveTranscripts(() => undefined, {
  harness: () => undefined,
  stores: [driverStore, { ...driverStore, name: "other", id: driverStore.name }],
  drivers: [],
});
