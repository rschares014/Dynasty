import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldRemoveTrade, tradeAssetsAvailable, tradeAvailable, tradeCapProjection, tradePlayerDetails } from "./tradeDetails.ts";

const pick = { season: 2027, round: 1, originalTeamId: "a", ownerTeamId: "a" };
const otherPick = { season: 2027, round: 2, originalTeamId: "a", ownerTeamId: "a" };
const player = (id, salary, end) => ({ id, name: id, position: "QB", salary, yearsRemaining: end - 2026 + 1, contractEndSeason: end, status: "active" });
const a = { id: "a", players: [player("one", 20, 2027)], deadContracts: [{ salary: 5, endSeason: 2027 }], picks: [otherPick, pick] };
const b = { id: "b", players: [player("two", 10, 2026)], deadContracts: [], picks: [] };
const trade = { status: "pending", givePlayerIds: ["one"], receivePlayerIds: ["two"], givePickIndexes: [0], receivePickIndexes: [], givePicks: [pick], receivePicks: [], createdAt: 10, season: 2026 };

test("validates pick identities across reordering and rejects unavailable or legacy picks", () => {
  assert.equal(tradeAvailable(trade, a, b), true);
  assert.equal(tradeAvailable({ ...trade, givePicks: undefined }, a, b), false);
  assert.equal(tradeAvailable({ ...trade, givePicks: [{ ...pick, ownerTeamId: "b" }] }, a, b), false);
  assert.equal(tradeAssetsAvailable(a, ["missing"], [], []), false);
  assert.equal(tradeAssetsAvailable({ ...a, players: [{ ...a.players[0], status: "cut" }] }, ["one"], [], []), false);
});

test("projects both teams' cap over future seasons including dead contracts", () => {
  const result = tradeCapProjection({ season: 2026, salaryCap: 100 }, a, b, ["one"], ["two"]);
  assert.deepEqual(result[0], { season: 2026, fromBefore: 75, toBefore: 90, fromSpace: 85, toSpace: 80, fromChange: 10, toChange: -10 });
  assert.deepEqual(result[1], { season: 2027, fromBefore: 75, toBefore: 100, fromSpace: 95, toSpace: 80, fromChange: 20, toChange: -20 });
});

test("projects negative remaining cap for either team after a trade", () => {
  const receiverOverCap = tradeCapProjection({ season: 2026, salaryCap: 15 }, a, b, ["one"], []);
  assert.equal(receiverOverCap[0].toSpace, -15);
  const proposerOverCap = tradeCapProjection({ season: 2026, salaryCap: 15 }, a, b, [], ["two"]);
  assert.equal(proposerOverCap[0].fromSpace, -20);
});

test("snapshot retains the offered player contract independently of roster changes", () => {
  const snapshot = tradePlayerDetails(a.players);
  assert.equal(snapshot[0].name, "one");
  assert.equal(snapshot[0].salary, 20);
  assert.equal("status" in snapshot[0], false);
});

test("season cleanup retains accepted and newer offers, including legacy offers created after cutoff", () => {
  assert.equal(shouldRemoveTrade(trade, 2026, 20), true);
  assert.equal(shouldRemoveTrade({ ...trade, status: "completed" }, 2026, 20), true);
  assert.equal(shouldRemoveTrade({ ...trade, status: "accepted" }, 2026, 20), false);
  assert.equal(shouldRemoveTrade({ ...trade, season: 2027 }, 2026, 20), false);
  assert.equal(shouldRemoveTrade({ ...trade, season: undefined }, 2026, 20), true);
  assert.equal(shouldRemoveTrade({ ...trade, season: undefined, createdAt: 30 }, 2026, 20), false);
});
