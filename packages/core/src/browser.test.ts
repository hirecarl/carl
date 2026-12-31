import { expect, it } from "vitest";
import { holdsCardNumber, memberNamed, publicPage, soundsConsequential } from "./browser.js";

it("accepts only public HTTPS addresses on the usual port", () => {
  expect(publicPage("https://example.com/a?b=c")?.href).toBe("https://example.com/a?b=c");
  for (const url of [
    "http://example.com/",
    "https://example.com:8443/",
    "https://user:pw@example.com/",
    "https://localhost/",
    "https://127.0.0.1/",
    "https://2130706433/",
    "https://0x7f.1/",
    "https://10.0.0.1/",
    "https://169.254.169.254/latest",
    "https://[::1]/",
    "https://[::ffff:10.0.0.1]/",
    "https://db.internal/",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "not a url",
  ])
    expect(publicPage(url), url).toBeUndefined();
});

it("knows an address the member wrote from one the model built", () => {
  const named = (url: string, text: string) => memberNamed(new URL(url), text);
  expect(named("https://www.example.com/", "look at example.com, please")).toBe(true);
  expect(named("https://example.com/a?b=1", "see <https://example.com/a?b=1|this>.")).toBe(true);
  expect(named("https://example.com/", "see https://example.com/a/b")).toBe(true);
  expect(named("https://example.com/a?b=secret", "see https://example.com/a")).toBe(false);
  expect(named("https://example.com.evil.net/", "see example.com")).toBe(false);
  expect(named("https://secret.example.com/", "see example.com")).toBe(false);
  expect(named("https://example.com/", "find a chair")).toBe(false);
});

it("spots names and addresses that change something, also when encoded", () => {
  for (const text of [
    "Buy now",
    "https://example.com/account/log-out",
    "https://example.com/?action=%64elete",
    "UNSUBSCRIBE",
    "https://example.com/100%/delete",
  ])
    expect(soundsConsequential(text), text).toBe(true);
  for (const text of ["Next page", "https://example.com/orders-guide", "Border styles"])
    expect(soundsConsequential(text), text).toBe(false);
});

it("finds card numbers by their check digit", () => {
  expect(holdsCardNumber("card 4242 4242 4242 4242 thanks")).toBe(true);
  expect(holdsCardNumber("3782-822463-10005")).toBe(true);
  expect(holdsCardNumber("4242 4242 4242 4241")).toBe(false);
  expect(holdsCardNumber("+44 20 7946 0958, order 12345")).toBe(false);
});
