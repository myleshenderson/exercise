import { createMockDataLayer } from "./mock";
import { describeRideDaysContract } from "./rideDaysContract";

// Ride days (AI-898) on the mock: rideDaysContract.ts.
describeRideDaysContract("mock", () => createMockDataLayer({ seed: false }));
