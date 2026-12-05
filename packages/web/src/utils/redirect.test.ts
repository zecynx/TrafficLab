import { describe, expect, it } from "vitest";
import { sanitizeRedirect } from "./redirect";

describe("sanitizeRedirect", () => {
  it("accepts same-origin absolute paths", () => {
    expect(sanitizeRedirect("/")).toBe("/");
    expect(sanitizeRedirect("/dashboard")).toBe("/dashboard");
    expect(sanitizeRedirect("/a/b?x=1#c")).toBe("/a/b?x=1#c");
  });

  it("rejects protocol-relative and absolute off-origin URLs", () => {
    expect(sanitizeRedirect("//evil.com")).toBe("/");
    expect(sanitizeRedirect("https://evil.com")).toBe("/");
    expect(sanitizeRedirect("http://evil.com/path")).toBe("/");
  });

  it("rejects backslash-smuggled protocol-relative URLs", () => {
    expect(sanitizeRedirect("/\\evil.com")).toBe("/");
    expect(sanitizeRedirect("/\\/evil.com")).toBe("/");
    expect(sanitizeRedirect("/a\\b")).toBe("/");
  });

  it("rejects whitespace and non-string values", () => {
    expect(sanitizeRedirect("/a b")).toBe("/");
    expect(sanitizeRedirect(undefined)).toBe("/");
    expect(sanitizeRedirect(null)).toBe("/");
    expect(sanitizeRedirect(123)).toBe("/");
  });
});
