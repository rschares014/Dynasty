import { test } from "node:test";
import assert from "node:assert/strict";
import { canSyncCurrentDraft, currentSleeperDraft, sleeperCurrentPicks } from "./sleeperDraft.ts";
import { rookieDraftBoard } from "./draftBoard.ts";

const draft = { draft_id: "draft", season: "2026", type: "snake", settings: { rounds: 3 }, slot_to_roster_id: { 1: 2, 2: 1 } };
const rosters = new Map([[1, "a"], [2, "b"]]);
const users = new Map([["user-a", "a"], ["user-b", "b"]]);

test("imports slots and traded picks for all three rounds into the draft board", () => {
  const { order, picks, orderType } = sleeperCurrentPicks(draft, rosters, users, [{ round: 1, roster_id: 2, owner_id: 1 }], 2026);
  const teams = ["a", "b"].map((id) => ({ id, picks: picks.get(id), maxPF: 0, isPlayoffTeam: false }));
  const board = rookieDraftBoard(teams, { season: 2026, sleeperDraftOrder: order, sleeperDraftOrderType: orderType }, { round: 1 });
  assert.deepEqual(board[0].slice(0, 2).map((pick) => pick.ownerTeamId), ["a", "a"]);
  assert.deepEqual(board[1].slice(0, 2).map((pick) => pick.ownerTeamId), ["a", "b"]);
  assert.equal(picks.get("a").filter((pick) => pick.originalTeamId === "b").length, 1);
});

test("uses user draft_order when slot to roster mapping is unavailable", () => {
  const result = sleeperCurrentPicks({ ...draft, slot_to_roster_id: null, draft_order: { "user-a": 2, "user-b": 1 } }, rosters, users, [], 2026);
  assert.deepEqual(result.order, { a: 2, b: 1 });
});

test("rejects incomplete or ambiguous draft mappings instead of guessing", () => {
  assert.throws(() => currentSleeperDraft([draft, draft], 2026), /found 2/);
  assert.throws(() => currentSleeperDraft([], 2026), /found 0/);
  assert.throws(() => currentSleeperDraft([{ ...draft, settings: { rounds: 2 } }], 2026), /three rounds/);
  assert.throws(() => sleeperCurrentPicks({ ...draft, slot_to_roster_id: { 1: 1 } }, rosters, users, [], 2026), /every team/);
  assert.throws(() => sleeperCurrentPicks({ ...draft, slot_to_roster_id: { 1: 1, 2: 1 } }, rosters, users, [], 2026), /uniquely/);
  assert.throws(() => sleeperCurrentPicks(draft, rosters, users, [{ round: 1, roster_id: 2, owner_id: 3 }], 2026), /traded picks/);
});

test("does not replace a draft after it starts or during an auction", () => {
  const initial = { round: 1, currentPickIndex: 0, auction: null };
  assert.equal(canSyncCurrentDraft(initial), true);
  for (const change of [{ currentPickIndex: 1 }, { round: 2 }, { rookieComplete: true }, { auction: {} }, { awardedPlayers: [{ rookiePick: {} }] }]) {
    assert.equal(canSyncCurrentDraft({ ...initial, ...change }), false);
  }
});
