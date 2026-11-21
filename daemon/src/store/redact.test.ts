import { describe, expect, it } from "vitest";
import { REDACTED, redact, redactDeep } from "./redact.ts";

describe("redact", () => {
  it("removes known secret values", () => {
    expect(redact("key is hunter2-secret ok", ["hunter2-secret"])).toBe(`key is ${REDACTED} ok`);
  });
  it("removes secret shapes", () => {
    const text = "sk-abcdef123456 gsk_abcdef123456 ghp_abcdef123456 gho_abcdef123456 github_pat_abc123def456";
    expect(redact(text)).toBe(Array(5).fill(REDACTED).join(" "));
  });
  it("removes bearer tokens", () => {
    expect(redact("Authorization: Bearer abc.def-123456789xyz")).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(redact("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig")).toBe(`Bearer ${REDACTED}`);
  });
  it("lets the word Bearer pass in prose", () => {
    expect(redact("Bearer authentication is used")).toBe("Bearer authentication is used");
    expect(redact("Bearer authenticationmethodlong is used")).toBe("Bearer authenticationmethodlong is used");
  });
  it("removes more token shapes, headers and passwords", () => {
    expect(redact("ghs_abcdef123456 ghu_abcdef123456 ghr_abcdef123456")).toBe(Array(3).fill(REDACTED).join(" "));
    expect(redact("x-api-key: abc123")).toBe(`x-api-key: ${REDACTED}`);
    expect(redact("password=hunter2 next")).toBe(`password=${REDACTED} next`);
    expect(redact('{"password":"hun ter2","a":1}')).toBe(`{"password":"${REDACTED}","a":1}`);
    expect(redact("DB_PASSWORD: s3cret")).toBe(`DB_PASSWORD: ${REDACTED}`);
  });
  it("redacts URL passwords holding @ or /", () => {
    expect(redact("https://user:p@ss@host/x")).toBe(`https://user:${REDACTED}@host/x`);
    expect(redact("postgres://u:pa/ss@h/db")).toBe(`postgres://u:${REDACTED}@h/db`);
    expect(redact("see https://example.com:8080/p?e=a@b.c")).toBe("see https://example.com:8080/p?e=a@b.c");
  });
  it("removes passwords in URLs but keeps the host", () => {
    expect(redact("postgres://app:s3cretpw@db.local:5432/x")).toBe(`postgres://app:${REDACTED}@db.local:5432/x`);
  });
  it("leaves ordinary text alone", () => {
    expect(redact("ask-me about task-12 and https://example.com/a")).toBe("ask-me about task-12 and https://example.com/a");
  });
  it("walks nested values", () => {
    expect(redactDeep({ a: ["sk-abcdef123456"], n: 1, b: { c: "x" } })).toEqual({ a: [REDACTED], n: 1, b: { c: "x" } });
  });
});
