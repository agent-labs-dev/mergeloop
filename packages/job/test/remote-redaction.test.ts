import { expect, it } from "vitest";
import { Main } from "../src/index.ts";

it("redacts the whole password when a mailbox URL contains an at sign in userinfo", async () => {
  let stderr = "";
  const status = await Main.main(
    ["--remote", "http://mailbox-user:password-prefix@password-suffix@127.0.0.1:9/jobs/self"],
    fetch,
    (text) => {
      stderr += text;
    },
  );
  expect(status).toBe(1);
  expect(stderr).not.toContain("mailbox-user");
  expect(stderr).not.toContain("password-prefix");
  expect(stderr).not.toContain("password-suffix");
});
