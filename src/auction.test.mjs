import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceRookiePick, auctionAward, canCompleteFreeAgentDraft, closeAuction } from "./auction.ts";

const player = { id: "p", name: "Player", rookie: true };
const nomination = {
  kind: "rookie", status: "bidding", player, bids: [],
  topBid: { teamId: "a", amount: 0, email: "a@example.test", at: 1 },
  rookiePickOwnerId: "a",
};
const league = { season: 2026 };
const teams = [
  { id: "a", maxPF: 1, isPlayoffTeam: false, picks: [
    { season: 2026, round: 2, originalTeamId: "a", ownerTeamId: "b" },
  ] },
  { id: "b", maxPF: 2, isPlayoffTeam: false, picks: [
    { season: 2026, round: 2, originalTeamId: "b", ownerTeamId: "b" },
  ] },
];

test("unopposed nominee wins at $1 for one year", () => {
  const closed = closeAuction(nomination, 5, 1000);
  assert.equal(closed.matchingTeamId, "");
  assert.deepEqual(auctionAward(closed, 1000), { teamId: "a", salary: 1, years: 1 });
});

test("unopposed free agent respects another team's matching rights", () => {
  const closed = closeAuction({ ...nomination, kind: "freeAgent", rookiePickOwnerId: undefined, matchTeamId: "b" }, 5, 1000);
  assert.equal(closed.matchingTeamId, "b");
  assert.throws(() => auctionAward(closed, 1001), /matching window/);
  assert.deepEqual(auctionAward(closed, 301000), { teamId: "a", salary: 1, years: 1 });
});

test("bids wait for matching and award the appropriate contract", () => {
  const bid = { teamId: "b", amount: 10, years: 3, email: "b@example.test", at: 2 };
  const closed = closeAuction({ ...nomination, bids: [bid], topBid: bid }, 5, 1000);
  assert.throws(() => auctionAward(closed, 1001), /matching window/);
  assert.deepEqual(auctionAward({ ...closed, matchDecision: "matched", matchOffer: 9, matchYears: 3 }, 1001), { teamId: "a", salary: 9, years: 3 });
  assert.deepEqual(auctionAward({ ...closed, matchDecision: "declined" }, 1001), { teamId: "b", salary: 10, years: 3 });
  assert.deepEqual(auctionAward(closed, 301000), { teamId: "b", salary: 10, years: 3 });
  assert.throws(() => auctionAward({ ...closed, matchDecision: "matched" }, 1001), /contract is incomplete/);
});

test("awarding picks advances turns, rounds and completes round three", () => {
  assert.deepEqual(advanceRookiePick({ round: 1, pickOrder: ["a", "b"], currentPickIndex: 0 }, teams, league), { currentPickIndex: 1 });
  assert.deepEqual(advanceRookiePick({ round: 1, pickOrder: ["a", "b"], currentPickIndex: 1 }, teams, league), { round: 2, pickOrder: ["b", "b"], currentPickIndex: 0 });
  assert.deepEqual(advanceRookiePick({ round: 3, pickOrder: ["a"], currentPickIndex: 0 }, teams, league), { currentPickIndex: 1, rookieComplete: true, rookieOpen: false, freeAgentOpen: false });
});

test("free-agent draft can complete only after rookie completion with both drafts and auctions closed", () => {
  const ready = { rookieComplete: true, rookieOpen: false, freeAgentOpen: false, auction: null };
  assert.equal(canCompleteFreeAgentDraft(ready), true);
  assert.equal(canCompleteFreeAgentDraft({ ...ready, rookieComplete: false }), false);
  assert.equal(canCompleteFreeAgentDraft({ ...ready, rookieOpen: true }), false);
  assert.equal(canCompleteFreeAgentDraft({ ...ready, freeAgentOpen: true }), false);
  assert.equal(canCompleteFreeAgentDraft({ ...ready, auction: nomination }), false);
  assert.equal(canCompleteFreeAgentDraft({ ...ready, freeAgentComplete: true }), false);
});
