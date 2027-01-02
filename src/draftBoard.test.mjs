import { test } from "node:test";
import assert from "node:assert/strict";
import { pickOrderAfterChange, rookieDraftBoard, rookieDraftPicks } from "./draftBoard.ts";

const teams = [
  { id: "a", name: "A", maxPF: 1, isPlayoffTeam: false, picks: [
    { season: 2026, round: 1, originalTeamId: "a", ownerTeamId: "a" },
    { season: 2027, round: 1, originalTeamId: "a", ownerTeamId: "a" },
  ] },
  { id: "b", name: "B", maxPF: 2, isPlayoffTeam: false, picks: [
    { season: 2026, round: 1, originalTeamId: "b", ownerTeamId: "a" },
    { season: 2026, round: 2, originalTeamId: "b", ownerTeamId: "b" },
    { season: 2027, round: 1, originalTeamId: "b", ownerTeamId: "b" },
  ] },
];
const league = { season: 2026 };
const draft = { round: 1, currentPickIndex: 0 };

test("board shows three ten-slot rounds and traded pick owners", () => {
  const board = rookieDraftBoard(teams, league, draft);
  assert.deepEqual(board.map((round) => round.length), [10, 10, 10]);
  assert.equal(board[0][1].ownerTeamId, "a");
  assert.equal(board[1][0].ownerTeamId, "b");
  assert.equal(board[0][2].ownerTeamId, undefined);
});

test("awards retain the pick owner independently of the auction winner and current ownership", () => {
  const player = { id: "p", name: "Player" };
  const board = rookieDraftBoard(teams, league, {
    round: 2, currentPickIndex: 0,
    awardedPlayers: [
      { teamId: "b", player, rookiePick: { round: 1, index: 0, ownerTeamId: "b" } },
      { teamId: "a", player: { id: "f", name: "Free Agent" } },
    ],
  });
  assert.equal(board[0][0].ownerTeamId, "b");
  assert.equal(board[0][0].player, player);
  assert.equal(board[0][1].player, undefined);
  assert.equal(board[0][1].completed, true);
});

test("season and draft order changes refresh the board without carrying awards", () => {
  const nextLeague = { season: 2027, sleeperDraftOrder: { a: 1, b: 2 }, sleeperDraftOrderType: "snake" };
  const board = rookieDraftBoard(teams, nextLeague, draft);
  assert.equal(board[0][1].ownerTeamId, "b");
  assert.equal(board[0][0].player, undefined);
  assert.equal(rookieDraftPicks(teams, 2026, 2, nextLeague)[0].originalTeamId, "b");
});

test("current round uses its saved nomination order", () => {
  const board = rookieDraftBoard(teams, league, { round: 1, currentPickIndex: 0, pickOrder: ["b", "a"] });
  assert.equal(board[0][0].ownerTeamId, "b");
});

test("moving an unused pick updates the saved turn order", () => {
  const moved = teams.map((team) => team.id !== "b" ? team : {
    ...team, picks: team.picks.map((pick) => ({ ...pick, ownerTeamId: "b" })),
  });
  const open = { round: 1, currentPickIndex: 0, pickOrder: ["a", "a"] };
  assert.deepEqual(pickOrderAfterChange(teams, moved, league, open), ["a", "b"]);
  assert.deepEqual(pickOrderAfterChange(teams, moved, league, { ...open, currentPickIndex: 1 }), ["a", "b"]);
  assert.equal(pickOrderAfterChange(teams, moved, league, { round: 1 }), null);
});

test("used and on-the-block picks cannot be moved", () => {
  const moved = teams.map((team) => team.id !== "b" ? team : {
    ...team, picks: team.picks.map((pick) => ({ ...pick, ownerTeamId: "b" })),
  });
  const open = { round: 1, currentPickIndex: 1, pickOrder: ["a", "a"] };
  for (const change of [{ currentPickIndex: 2 }, { auction: { kind: "rookie" } }, { round: 2 }, { rookieComplete: true }]) {
    assert.throws(() => pickOrderAfterChange(teams, moved, league, { ...open, ...change }), /already been used/);
  }
});

test("board retains picks beyond ten teams", () => {
  const manyTeams = Array.from({ length: 11 }, (_, index) => ({
    id: String(index), maxPF: index, isPlayoffTeam: false,
    picks: [{ season: 2026, round: 1, originalTeamId: String(index), ownerTeamId: String(index) }],
  }));
  const board = rookieDraftBoard(manyTeams, league, draft);
  assert.deepEqual(board.map((round) => round.length), [11, 11, 11]);
  assert.equal(board[0][10].ownerTeamId, "10");
});
