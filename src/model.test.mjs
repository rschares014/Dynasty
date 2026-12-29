import { test } from "node:test";
import assert from "node:assert/strict";
import { capLeaderboard } from "./model.ts";

test("leaderboard ranks each season using player contracts and dead money", () => {
  const teams = [
    { name: "Alpha", players: [{ status: "active", salary: 60, contractEndSeason: 2026 }], deadContracts: [] },
    { name: "Beta", players: [{ status: "IR", salary: 30, contractEndSeason: 2027 }, { status: "cut", salary: 50, contractEndSeason: 2028 }], deadContracts: [{ salary: 10, endSeason: 2027 }] },
  ];
  assert.deepEqual(capLeaderboard(teams, 2026, 100).map(({ team, used, space }) => [team.name, used, space]), [["Beta", 40, 60], ["Alpha", 60, 40]]);
  assert.deepEqual(capLeaderboard(teams, 2027, 100).map(({ team, used, space }) => [team.name, used, space]), [["Alpha", 0, 100], ["Beta", 40, 60]]);
  assert.deepEqual(capLeaderboard(teams, 2028, 100).map(({ used }) => used), [0, 0]);
});
