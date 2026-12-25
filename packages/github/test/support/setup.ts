// Fails a test that left scripted responses unasked for: see `unconsumed` in `fake.ts`.
import { afterEach } from "vitest";
import { unconsumed } from "./fake.ts";

afterEach(() => {
  const left = unconsumed.map((check) => check()).filter((m) => m !== undefined);
  unconsumed.length = 0;
  if (left.length > 0) throw new Error(left.join("\n"));
});
