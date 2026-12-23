import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { hasPrivateSocialText } from "../codex/socialPrivacy.ts";

describe("social privacy filtering", () => {
  it("blocks generic private signals", () => {
    expect(hasPrivateSocialText("Do not publish this credential")).toBe(true);
    expect(hasPrivateSocialText("A general release note")).toBe(false);
  });

  it("supports user-configured project, account, and profile terms", () => {
    const privateTerms = ["internal-project", "account-alias"];
    expect(hasPrivateSocialText("Progress on Internal-Project", privateTerms)).toBe(true);
    expect(hasPrivateSocialText("Profile: account-alias", privateTerms)).toBe(true);
    expect(hasPrivateSocialText("Progress on example-app", privateTerms)).toBe(false);
  });
});
