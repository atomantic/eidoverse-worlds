// Entry-point dependency: register the sequencer before routes initialize
// world-local stores. Keep the registration through the final shutdown flush.
import { WORLDS_DIR } from "./config.ts";
import { acquireWorldRootWriter } from "./world-root-lease.ts";

acquireWorldRootWriter(WORLDS_DIR);
