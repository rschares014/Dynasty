import { test } from "node:test";
import assert from "node:assert/strict";
import { contractPlayers } from "./contracts.ts";

const teams = [
  { id: "a", name: "Ravens", players: [
    { id: "lamar", name: "Lamar Jackson", position: "QB", nflTeam: "BAL", status: "active", contractEndSeason: 2028, yearsRemaining: 3, salary: 50 },
    { id: "wr", name: "Wide Receiver", position: "WR", nflTeam: "NY", status: "IR", contractEndSeason: 2026, yearsRemaining: 1, salary: 12 },
    { id: "cut", name: "Cut Player", position: "QB", nflTeam: "", status: "cut", contractEndSeason: 2027, yearsRemaining: 2, salary: 4 },
  ] },
  { id: "b", name: "Stars", players: [
    { id: "db", name: "Defensive Back", position: "DB", nflTeam: "SF", status: "Taxi", contractEndSeason: 2027, yearsRemaining: 2, salary: 8 },
    { id: "expired", name: "Expired", position: "RB", nflTeam: "", status: "active", contractEndSeason: 2025, yearsRemaining: 0, salary: 2 },
  ] },
];
const get = (options = {}) => contractPlayers(teams, options.season ?? 2026, options.query ?? "", options.position ?? "All", options.targetsOnly ?? false, options.targets ?? {}, options.sort ?? "position");

test("lists current contracts across rosters in position order, including IR and Taxi", () => {
  assert.deepEqual(get().map(({ player }) => player.id), ["lamar", "wr", "db"]);
  assert.equal(get({ query: "lamar jackson" })[0].team.name, "Ravens");
  assert.deepEqual(get({ query: "stars" }).map(({ player }) => player.id), ["db"]);
  assert.deepEqual(get({ season: 2027 }).map(({ player }) => player.id), ["lamar", "db"]);
});

test("filters and sorts contracts and marked targets", () => {
  assert.deepEqual(get({ position: "DB" }).map(({ player }) => player.id), ["db"]);
  assert.deepEqual(get({ targetsOnly: true, targets: { db: true, lamar: true } }).map(({ player }) => player.id), ["lamar", "db"]);
  assert.deepEqual(get({ sort: "name" }).map(({ player }) => player.id), ["db", "lamar", "wr"]);
  assert.deepEqual(get({ sort: "salary" }).map(({ player }) => player.id), ["lamar", "wr", "db"]);
  assert.deepEqual(get({ sort: "years" }).map(({ player }) => player.id), ["lamar", "db", "wr"]);
});
