import test from "node:test";
import assert from "node:assert/strict";
import { readTiquetTab, readTiquetJobId, tiquetNavigationPath } from "../src/navigationState.js";

test("Tiquet keeps a selected ticket on refresh", () => {
  const path = tiquetNavigationPath("https://tiquet.v79sl.com/?utm_source=hub#workspace", "jobs", "ticket-123");
  assert.equal(path, "/?utm_source=hub&tab=jobs&job=ticket-123#workspace");
  assert.equal(readTiquetTab(new URL(path, "https://tiquet.v79sl.com").search), "jobs");
  assert.equal(readTiquetJobId(new URL(path, "https://tiquet.v79sl.com").search), "ticket-123");
});
test("Tiquet removes ticket selection after leaving jobs", () => {
  const path = tiquetNavigationPath("https://tiquet.v79sl.com/?tab=jobs&job=ticket-123&utm_campaign=test", "clients");
  assert.equal(readTiquetTab(new URL(path, "https://tiquet.v79sl.com").search), "clients");
  assert.equal(readTiquetJobId(new URL(path, "https://tiquet.v79sl.com").search), null);
  assert.ok(path.includes("utm_campaign=test"));
});
test("unknown tabs and invalid ticket IDs fail closed", () => {
  assert.equal(readTiquetTab("?tab=__bad__"), "dashboard");
  assert.equal(readTiquetJobId("?job=../../sensitive"), null);
  assert.equal(readTiquetJobId("?job=a%0Ab"), null);
  assert.equal(tiquetNavigationPath("https://tiquet.v79sl.com/?tab=jobs&job=xyz", "dashboard"), "/");
});

test("explicit Hub return uses managed environment-aware route and clean launch defaults", async () => {
  const {readFileSync}=await import("node:fs");
  const source=readFileSync(new URL("../src/components/Sidebar.tsx",import.meta.url),"utf8");
  assert.ok(source.includes('href="/api/platform/start"'));
  assert.equal(readTiquetTab(""),"dashboard");
  assert.equal(readTiquetJobId(""),null);
});
