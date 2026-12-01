import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { toolsForStep, userNamed } from "../../src/agent/policy";

const said = (text: string, role: UIMessage["role"] = "user"): UIMessage => ({ id: "1", role, parts: [{ type: "text", text }] });

describe("tool policy", () => {
  it("offers memory only when the user states something lasting", () => {
    expect(toolsForStep([], "we always use txt")).toContain("remember");
    expect(toolsForStep([], "why is x.com down")).not.toContain("remember");
  });
  it("allows one diagnosis after a lookup, and nothing after that", () => {
    expect(toolsForStep([["list_hostnames"]], "")).toEqual(["diagnose_hostname"]);
    expect(toolsForStep([["list_hostnames"], ["diagnose_hostname"]], "")).toEqual([]);
    expect(toolsForStep([["start_onboarding"]], "")).toEqual([]);
  });
});

describe("userNamed", () => {
  it.each([
    ["please onboard Shop.Example.com.", "shop.example.com", true],
    ["onboard https://shop.example.com/x", "shop.example.com", true],
    ["onboard *.example.com", "*.example.com", true],
    ["onboard *.example.com", "example.com", false],
    ["onboard shop.example.com", "example.com", false],
    ["onboard example.com.evil.net", "example.com", false],
    ["onboard something", "example.com", false]
  ])("%s / %s", (text, host, ok) => expect(userNamed(host, [said(text)])).toBe(ok));
  it("ignores names that only the assistant or a tool produced", () => {
    expect(userNamed("example.com", [said("remove example.com", "assistant"), said("hi")])).toBe(false);
  });
  it("remembers a name from an earlier message", () => {
    expect(userNamed("a.example.com", [said("check a.example.com"), said("ok onboard it")])).toBe(true);
  });
});
